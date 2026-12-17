/**
 * One chat turn: find a pending approval -> resolve YES/NO -> run the agent -> reply.
 *
 * Conversation history lives in Mastra Memory (one thread per tenant + channel + retailer) and
 * runs waiting for approval live in Mastra storage, so a turn survives a server restart.
 */
import { RequestContext } from '@mastra/core/request-context';
import type { Agent } from '@mastra/core/agent';
import type { Memory } from '@mastra/memory';
import { z } from 'zod';
import { formatRupees, toPaise } from './ofbiz/money.js';
import type { OfbizClient } from './ofbiz/client.js';
import type { ChatContext, PlaceOrderInput } from './mastra/tools.js';

import { NO_WORDS, YES_WORDS, confirmPrompt, orderHeader, replyWord, scriptLanguage, totalLabel } from './confirm-text.js';

export { NO_WORDS, YES_WORDS };

export const chatRequestSchema = z.object({
  // In production tenant_id / retailer_id come from the verified caller (WhatsApp phone lookup,
  // JWT), not from the request body. They are in the body here to keep the sample simple.
  tenant_id: z.string().min(1).max(40),
  retailer_id: z.string().min(1).max(40),
  channel: z.enum(['web', 'whatsapp', 'voice']).default('web'),
  message: z.string().min(1).max(2000),
});
export type ChatRequest = z.infer<typeof chatRequestSchema>;

export interface PendingApproval {
  tool_call_id: string;
  tool_name: string;
  args: unknown;
  summary: string;
}

export interface ChatResponse {
  reply: string;
  awaiting_confirmation: boolean;
  pending: PendingApproval[];
  usage: { input_tokens: number; output_tokens: number; requests: number };
}

export function threadId(tenantId: string, channel: string, retailerId: string): string {
  return `tenant:${tenantId}:channel:${channel}:user:${retailerId}`;
}

export function resourceId(tenantId: string, retailerId: string): string {
  return `tenant:${tenantId}:retailer:${retailerId}`;
}

interface Usage { inputTokens?: number; outputTokens?: number }
interface RunResult {
  text: string;
  finishReason?: string;
  runId?: string;
  suspendPayload?: any;
  usage?: Usage;
  steps?: unknown[];
}

export interface ChatServiceOptions {
  agent: Agent;
  memory: Memory;
  ofbiz: OfbizClient;
  maxSteps: number;
  pendingTtlHours: number;
  log?: (msg: string) => void;
}

export class ChatService {
  /** Users often send several messages quickly; process one turn per thread at a time. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: ChatServiceOptions) {}

  handle(req: ChatRequest): Promise<ChatResponse> {
    const key = threadId(req.tenant_id, req.channel, req.retailer_id);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.turn(key, req));
    this.queues.set(key, next);
    void next.finally(() => { if (this.queues.get(key) === next) this.queues.delete(key); }).catch(() => undefined);
    return next;
  }

  /** Delete the conversation: its memory thread and anything waiting for approval. */
  async reset(tenantId: string, channel: string, retailerId: string): Promise<void> {
    const thread = threadId(tenantId, channel, retailerId);
    const resource = resourceId(tenantId, retailerId);
    const ctx = this.context(tenantId, retailerId);
    for (const run of await this.suspendedRuns(thread, resource)) {
      for (const call of run.toolCalls) {
        await this.opts.agent.declineToolCallGenerate({
          runId: run.runId, toolCallId: call.toolCallId, reason: 'Conversation was reset.',
          memory: { thread, resource }, requestContext: ctx, maxSteps: 1,
        }).catch(() => undefined);
      }
    }
    await this.opts.memory.deleteThread(thread).catch(() => undefined);
  }

  private context(tenantId: string, retailerId: string) {
    const ctx = new RequestContext<ChatContext>();
    ctx.set('tenantId', tenantId);
    ctx.set('retailerId', retailerId);
    return ctx;
  }

  private async suspendedRuns(thread: string, resource: string) {
    const { runs } = await this.opts.agent.listSuspendedRuns({ threadId: thread, resourceId: resource });
    const oldest = Date.now() - this.opts.pendingTtlHours * 3600_000;
    return runs
      .filter((r) => new Date(r.suspendedAt).getTime() >= oldest)
      .map((r) => ({ runId: r.runId, toolCalls: r.toolCalls.filter((c) => c.requiresApproval && c.toolCallId) }))
      .filter((r) => r.toolCalls.length > 0);
  }

  private async turn(thread: string, req: ChatRequest): Promise<ChatResponse> {
    const { agent, maxSteps } = this.opts;
    const resource = resourceId(req.tenant_id, req.retailer_id);
    const common = {
      memory: { thread, resource },
      requestContext: this.context(req.tenant_id, req.retailer_id),
      maxSteps, // stops runaway tool loops
    };
    const results: RunResult[] = [];

    try {
      let prompt: string | null = req.message;
      const pending = await this.suspendedRuns(thread, resource);
      if (pending.length) {
        const word = replyWord(req.message);
        const approve = YES_WORDS.has(word);
        const reason = NO_WORDS.has(word)
          ? 'The user cancelled. Do not place it.'
          : "Not confirmed; see the user's new message."; // user changed their mind mid-confirmation
        for (const run of pending) {
          for (const c of run.toolCalls) {
            const args = { ...common, runId: run.runId, toolCallId: c.toolCallId };
            results.push(approve
              ? await agent.approveToolCallGenerate(args)
              : await agent.declineToolCallGenerate({ ...args, reason }));
          }
        }
        if (approve || NO_WORDS.has(word)) prompt = null;
      }
      if (prompt !== null) results.push(await agent.generate(prompt, common));
    } catch (err) {
      this.opts.log?.(`agent run failed for ${thread}: ${(err as Error).stack ?? err}`);
      return {
        reply: `Sorry, I am having trouble right now (${(err as Error).name}). Please try again.`,
        awaiting_confirmation: false, pending: [], usage: { input_tokens: 0, output_tokens: 0, requests: 0 },
      };
    }

    const last = results[results.length - 1]!;
    // The confirmation is written in the language of the message that asked for the order.
    const language = scriptLanguage(req.message);
    const pending: PendingApproval[] = [];
    if (last.finishReason === 'suspended' && last.suspendPayload?.toolCallId) {
      const p = last.suspendPayload;
      pending.push({
        tool_call_id: p.toolCallId,
        tool_name: p.toolName,
        args: p.args,
        summary: p.toolName === 'place_order'
          ? await this.orderSummary(p.args as PlaceOrderInput, req, language)
          : `Please confirm ${p.toolName}: ${JSON.stringify(p.args)}`,
      });
    }
    const reply = pending.length
      ? pending.map((p) => p.summary).join('\n\n') + '\n\n' + confirmPrompt(language)
      : last.text;

    const usage = {
      input_tokens: results.reduce((n, r) => n + (r.usage?.inputTokens ?? 0), 0),
      output_tokens: results.reduce((n, r) => n + (r.usage?.outputTokens ?? 0), 0),
      requests: results.reduce((n, r) => n + Math.max(1, r.steps?.length ?? 0), 0),
    };
    this.opts.log?.(`turn ${thread} tokens in=${usage.input_tokens} out=${usage.output_tokens} requests=${usage.requests}`);
    return { reply, awaiting_confirmation: pending.length > 0, pending, usage };
  }

  /** Build the confirmation text from OFBiz prices, not from the model, so totals are exact. */
  private async orderSummary(args: PlaceOrderInput, req: ChatRequest, language = 'en'): Promise<string> {
    let catalogue = new Map<string, { name: string; unit_price: string }>();
    try {
      const products = await this.opts.ofbiz.listProducts(req.tenant_id, req.retailer_id);
      catalogue = new Map(products.map((p) => [p.product_id, p]));
    } catch { /* show the lines without prices */ }
    let total = 0n;
    const lines = (args.items ?? []).map((item) => {
      const product = catalogue.get(item.product_id);
      const name = product?.name ?? item.product_id;
      try {
        const amount = toPaise(product!.unit_price) * BigInt(item.quantity);
        total += amount;
        return `- ${item.quantity} x ${name} = Rs ${formatRupees(amount)}`;
      } catch {
        return `- ${item.quantity} x ${name}`;
      }
    });
    const totalLine = total ? `\n${totalLabel(language)}: Rs ${formatRupees(total)}` : '';
    return `${orderHeader(language, String(args.delivery_date))}\n${lines.join('\n')}${totalLine}`;
  }
}
