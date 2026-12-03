/**
 * An offline stand-in for an LLM (CHATBOT_MODEL=demo).
 *
 * It implements the AI SDK LanguageModelV2 interface that Mastra calls, and uses simple keyword
 * rules to pick tools, so you can try the whole flow (API, tools, memory, approval) with no API
 * key. Swap in a real model for real understanding.
 */
import { randomUUID } from 'node:crypto';
import { addDays, today } from '../dates.js';

export const HELP = [
  'Hi! I can help with:',
  '- prices: "show products"',
  '- orders: "20 toned milk 1 litre and 10 curd tomorrow"',
  '- status: "my orders"',
  '- balance: "what is my balance"',
].join('\n');

/** keyword -> product_id (checked in order, first match wins) */
const PRODUCT_WORDS: [string[], string][] = [
  [['ghee'], 'GHEE1L'],
  [['curd', 'dahi', 'perugu'], 'CURD500'],
  [['full cream', 'fcm'], 'FCM500'],
  [['toned 1', '1 l', '1l', 'litre', 'liter'], 'TM1L'],
  [['toned', 'milk', 'doodh', 'paalu'], 'TM500'],
];

type Part =
  | { type: 'text'; text: string }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: string };

interface Reply {
  content: Part[];
  finishReason: 'stop' | 'tool-calls';
}

const has = (text: string, words: string[]) => words.some((w) => text.includes(w));
const text = (s: string): Reply => ({ content: [{ type: 'text', text: s }], finishReason: 'stop' });
const call = (toolName: string, args: object): Reply => ({
  content: [{ type: 'tool-call', toolCallId: `call_${randomUUID()}`, toolName, input: JSON.stringify(args) }],
  finishReason: 'tool-calls',
});

export function parseItems(message: string): { product_id: string; quantity: number }[] {
  const items: { product_id: string; quantity: number }[] = [];
  for (const chunk of message.split(/,| and | aur |\+/)) {
    const qty = /\b(\d{1,4})\b/.exec(chunk);
    if (!qty) continue;
    const rest = chunk.slice(0, qty.index) + chunk.slice(qty.index + qty[0].length);
    const match = PRODUCT_WORDS.find(([words]) => has(rest, words));
    if (match) items.push({ product_id: match[1], quantity: Number(qty[1]) });
  }
  return items;
}

function respond(prompt: any[]): Reply {
  const last = prompt[prompt.length - 1];
  if (last?.role === 'tool') {
    const result = [...last.content].reverse().find((p: any) => p.type === 'tool-result');
    return text(describe(result?.toolName, result?.output));
  }
  const userText = (last?.content ?? [])
    .filter((p: any) => p.type === 'text')
    .map((p: any) => p.text)
    .join(' ')
    .toLowerCase();

  if (has(userText, ['price', 'product', 'rate', 'list'])) return call('list_products', {});
  if (has(userText, ['balance', 'due', 'outstanding', 'owe'])) return call('get_outstanding_balance', {});
  const items = parseItems(userText);
  if (items.length) {
    const when = userText.includes('today') ? today() : addDays(today(), 1);
    return call('place_order', { items, delivery_date: when });
  }
  if (has(userText, ['my order', 'status', 'last order', 'orders'])) return call('get_recent_orders', {});
  if (has(userText, ['who am i', 'profile', 'my shop'])) return call('get_retailer_profile', {});
  return text(HELP);
}

function describe(toolName: string | undefined, output: any): string {
  // Declined approvals come back as text; failed validation / thrown errors as error-*.
  if (output?.type === 'text' && toolName === 'place_order') {
    return 'Okay, I have not placed the order. What would you like instead?';
  }
  if (output?.type === 'error-text' || output?.type === 'error-json') {
    return toolName === 'place_order'
      ? 'Sorry, I could not understand that order. Try: "20 toned milk 1 litre tomorrow".'
      : `Sorry, that did not work: ${JSON.stringify(output.value)}`;
  }
  const data = output?.value;
  if (data && typeof data === 'object' && !Array.isArray(data) && 'error' in data) {
    const msg = typeof data.error === 'string' ? data.error : String(data.message ?? 'invalid request');
    if (toolName === 'place_order' && /validation/i.test(msg)) {
      return 'Sorry, I could not understand that order. Try: "20 toned milk 1 litre tomorrow".';
    }
    return `Sorry, that did not work: ${msg}`;
  }
  switch (toolName) {
    case 'list_products':
      return "Today's products:\n" + data.map((p: any) => `- ${p.name ?? p.product_id}: Rs ${p.unit_price ?? '?'}`).join('\n');
    case 'get_outstanding_balance':
      return `Your outstanding balance is Rs ${data.net_amount_due}.`;
    case 'get_recent_orders':
      return data.length
        ? 'Your recent orders:\n' + data.map((o: any) => `- ${o.order_id} on ${o.date}: Rs ${o.total} (${o.status})`).join('\n')
        : 'No orders this month.';
    case 'place_order':
      return `Order ${data.order_id} is placed for ${data.delivery_date}. Total Rs ${data.total}. Thank you!`;
    case 'get_retailer_profile':
      return `You are ${data.name ?? data.retailer_id}.`;
    default:
      return JSON.stringify(data);
  }
}

function usage(prompt: unknown, reply: Reply) {
  // Rough "tokens" (4 characters each) so the UI shows something meaningful.
  const inputTokens = Math.ceil(JSON.stringify(prompt).length / 4);
  const outputTokens = Math.ceil(JSON.stringify(reply.content).length / 4);
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

export function demoModel() {
  return {
    specificationVersion: 'v2' as const,
    provider: 'demo',
    modelId: 'demo',
    supportedUrls: {},
    async doGenerate(options: { prompt: any[] }) {
      const reply = respond(options.prompt);
      return { ...reply, usage: usage(options.prompt, reply), warnings: [] };
    },
    async doStream(options: { prompt: any[] }) {
      const reply = respond(options.prompt);
      const parts: any[] = [{ type: 'stream-start', warnings: [] }];
      for (const p of reply.content) {
        if (p.type === 'text') {
          parts.push({ type: 'text-start', id: 't0' }, { type: 'text-delta', id: 't0', delta: p.text },
            { type: 'text-end', id: 't0' });
        } else {
          parts.push(p);
        }
      }
      parts.push({ type: 'finish', finishReason: reply.finishReason, usage: usage(options.prompt, reply) });
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  };
}
