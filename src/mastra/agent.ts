/** The Mastra agent (instructions + tools + memory) and the Mastra instance that hosts it. */
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core';
import { ConsoleLogger } from '@mastra/core/logger';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { longDate } from '../dates.js';
import type { OfbizClient } from '../ofbiz/client.js';
import { demoModel } from './demo-model.js';
import { buildTools } from './tools.js';

export const AGENT_ID = 'dailyOrders';

export const INSTRUCTIONS = `You are the Daily Orders assistant for retailers of a dairy company.
You help with: product prices, placing orders, recent order status and outstanding balance.

Rules:
- Use tools for every fact. Never invent products, prices, balances or order numbers.
- Before place_order, call list_products and map the user's words to exact product_ids.
  If a product is ambiguous (e.g. which pack size), ask a short question instead of guessing.
- "kal" / "tomorrow" means tomorrow's date; if no date is given, assume tomorrow.
- place_order needs the user's confirmation; the system asks for it, so just call the tool.
- If a tool returns an error, explain it simply and suggest what the user can do.
- Always reply in the same language and script as the user's latest message, typed or spoken:
  Telugu, Hindi, English, Tamil, Kannada, Malayalam, Marathi, Bengali, Gujarati, Punjabi, Odia,
  or a mix such as Hinglish. If the user switches language, switch with them. Keep product
  names, quantities and amounts as they are. Keep replies short: this is a chat on a phone.
  Use INR (Rs) for money.
- Politely decline anything unrelated to the retailer's orders and account.`;

/** "demo" -> offline keyword model; anything else is a Mastra model-router id such as
 *  "anthropic/claude-sonnet-5-5", "openai/<model>" or "openrouter/<vendor>/<model>". */
export function resolveModel(name: string | object): any {
  return name === 'demo' ? demoModel() : name;
}

export interface BuildOptions {
  /** Model id string, or a model object (tests pass a scripted one). */
  model: string | object;
  ofbiz: OfbizClient;
  storageUrl: string;
  maxHistoryMessages: number;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
}

export function buildMastra(opts: BuildOptions) {
  const memory = new Memory({ options: { lastMessages: opts.maxHistoryMessages } });
  const agent = new Agent({
    id: AGENT_ID,
    name: 'Daily Orders assistant',
    model: resolveModel(opts.model),
    // A function so every turn gets today's date and the caller's retailer id.
    instructions: ({ requestContext }) =>
      `${INSTRUCTIONS}\n\nToday is ${longDate(new Date())}. ` +
      `You are serving retailer ${String(requestContext.get('retailerId'))}.`,
    tools: buildTools(opts.ofbiz),
    memory,
  });
  const mastra = new Mastra({
    agents: { [AGENT_ID]: agent },
    // Holds conversation threads (memory) and suspended runs waiting for approval.
    storage: new LibSQLStore({ id: 'chatbot', url: opts.storageUrl }),
    logger: new ConsoleLogger({ name: 'chatbot', level: opts.logLevel ?? 'info' }),
  });
  return { mastra, agent: mastra.getAgent(AGENT_ID), memory };
}
