/** Runs fully offline: demo model + mock OFBiz + in-memory LibSQL. No API key needed. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ChatService, type ChatRequest } from '../src/chat-service.js';
import { addDays, today } from '../src/dates.js';
import { buildMastra } from '../src/mastra/agent.js';
import { parseItems } from '../src/mastra/demo-model.js';
import { MockOfbizClient } from '../src/ofbiz/client.js';
import { formatRupees, toPaise } from '../src/ofbiz/money.js';
import { createApp } from '../src/server.js';

function makeService(opts: { model?: any; storageUrl?: string; ofbiz?: MockOfbizClient } = {}) {
  const ofbiz = opts.ofbiz ?? new MockOfbizClient();
  const { agent, memory } = buildMastra({
    model: opts.model ?? 'demo', ofbiz, storageUrl: opts.storageUrl ?? ':memory:', maxHistoryMessages: 30, logLevel: 'error',
  });
  const service = new ChatService({ agent, memory, ofbiz, maxSteps: 8, pendingTtlHours: 24 });
  return { service, ofbiz };
}

const req = (message: string, retailer = 'R1001'): ChatRequest =>
  ({ tenant_id: 'demo', retailer_id: retailer, channel: 'web', message });

describe('chat service', () => {
  it('lists products from OFBiz', async () => {
    const { service } = makeService();
    const resp = await service.handle(req('show products'));
    expect(resp.reply).toContain('Toned Milk 1 L: Rs 54.00');
    expect(resp.awaiting_confirmation).toBe(false);
  });

  it('waits for confirmation, then places the order once', async () => {
    const { service, ofbiz } = makeService();

    let resp = await service.handle(req('20 toned milk 1 litre and 10 curd tomorrow'));
    expect(resp.awaiting_confirmation).toBe(true);
    expect(resp.reply).toContain('Total: Rs 1430.00'); // 20 x 54 + 10 x 35, from OFBiz prices
    expect(ofbiz.orders.size).toBe(0); // nothing written yet

    resp = await service.handle(req('yes'));
    expect(resp.reply).toContain('Order SO-1042 is placed');
    expect(ofbiz.orders.size).toBe(1);

    resp = await service.handle(req('yes')); // a second "yes" must not create another order
    expect(ofbiz.orders.size).toBe(1);
    expect(resp.awaiting_confirmation).toBe(false);
  });

  it('cancel does not place the order', async () => {
    const { service, ofbiz } = makeService();
    await service.handle(req('5 ghee'));
    const resp = await service.handle(req('no'));
    expect(ofbiz.orders.size).toBe(0);
    expect(resp.reply).toContain('not placed');
  });

  it('a new message during confirmation drops the pending order', async () => {
    const { service, ofbiz } = makeService();
    await service.handle(req('5 ghee'));
    const resp = await service.handle(req('what is my balance'));
    expect(resp.reply).toContain('12450.00');
    expect(resp.awaiting_confirmation).toBe(false);
    expect(ofbiz.orders.size).toBe(0);
  });

  it("another retailer's data is not reachable", async () => {
    const { service } = makeService();
    const resp = await service.handle(req('show products', 'R9999'));
    expect(resp.reply).toContain('not found');
  });

  it('rejects a past delivery date before asking for confirmation', async () => {
    // A scripted "LLM": first asks for yesterday, gets a validation error back, then fixes the date.
    const yesterday = addDays(today(), -1);
    const tomorrow = addDays(today(), 1);
    let calls = 0;
    const scripted = {
      specificationVersion: 'v2', provider: 'test', modelId: 'scripted', supportedUrls: {},
      async doGenerate() {
        calls += 1;
        const input = JSON.stringify({ items: [{ product_id: 'TM500', quantity: 2 }], delivery_date: calls === 1 ? yesterday : tomorrow });
        return {
          content: [{ type: 'tool-call', toolCallId: `c${calls}`, toolName: 'place_order', input }],
          finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [],
        };
      },
      async doStream() { throw new Error('not used'); },
    };
    const { service } = makeService({ model: scripted });
    const resp = await service.handle(req('2 milk'));
    expect(resp.awaiting_confirmation).toBe(true);
    expect((resp.pending[0]!.args as any).delivery_date).toBe(tomorrow);
    expect(calls).toBe(2);
  });

  it('remembers context: reset clears the conversation and the pending order', async () => {
    const { service, ofbiz } = makeService();
    await service.handle(req('5 ghee'));
    await service.reset('demo', 'web', 'R1001');
    const resp = await service.handle(req('yes')); // nothing pending any more
    expect(resp.awaiting_confirmation).toBe(false);
    expect(ofbiz.orders.size).toBe(0);
  });

  describe('with a file database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chatbot-mastra-'));
    // Windows keeps the SQLite file locked while the client is open, so cleanup is best-effort.
    afterAll(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

    it('a pending order survives a server restart', async () => {
      const storageUrl = `file:${join(dir, 'chat.db').replaceAll('\\', '/')}`;
      const ofbiz = new MockOfbizClient();
      await makeService({ storageUrl, ofbiz }).service.handle(req('3 curd tomorrow'));
      const resp = await makeService({ storageUrl, ofbiz }).service.handle(req('yes')); // "new process"
      expect(resp.reply).toContain('is placed');
      expect(ofbiz.orders.size).toBe(1);
    });
  });
});

describe('helpers', () => {
  it('parses quantities and products from free text', () => {
    expect(parseItems('20 toned milk 1 litre and 10 curd')).toEqual([
      { product_id: 'TM1L', quantity: 20 }, { product_id: 'CURD500', quantity: 10 },
    ]);
  });

  it('does money in paise, not floats', () => {
    expect(formatRupees(toPaise('0.10') + toPaise('0.20'))).toBe('0.30');
    expect(formatRupees(toPaise('54') * 20n)).toBe('1080.00');
    expect(() => toPaise('12abc')).toThrow();
  });
});

describe('HTTP API', () => {
  it('serves /health and /chat, and validates input', async () => {
    const app = createApp(makeService().service);
    expect(await (await app.request('/health')).json()).toEqual({ status: 'ok' });
    const ok = await app.request('/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id: 'demo', retailer_id: 'R1001', message: 'my orders' }),
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()).reply).toContain('SO-1031');
    const bad = await app.request('/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant_id: 'demo', retailer_id: 'R1001', message: '' }),
    });
    expect(bad.status).toBe(422);
  });
});
