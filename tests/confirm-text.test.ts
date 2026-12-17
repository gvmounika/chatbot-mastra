/** The order confirmation follows the language of the message that asked for the order. */
import { describe, expect, it } from 'vitest';
import { ChatService, type ChatRequest } from '../src/chat-service.js';
import { NO_WORDS, YES_WORDS, confirmPrompt, orderHeader, replyWord, scriptLanguage } from '../src/confirm-text.js';
import { buildMastra } from '../src/mastra/agent.js';
import { MockOfbizClient } from '../src/ofbiz/client.js';
import { normalizeSpokenReply, replyLanguage } from '../src/speech.js';

function makeService() {
  const ofbiz = new MockOfbizClient();
  const { agent, memory } = buildMastra({
    model: 'demo', ofbiz, storageUrl: ':memory:', maxHistoryMessages: 30, logLevel: 'error',
  });
  return { service: new ChatService({ agent, memory, ofbiz, maxSteps: 8, pendingTtlHours: 24 }), ofbiz };
}
const req = (message: string): ChatRequest => ({ tenant_id: 'demo', retailer_id: 'R1001', channel: 'web', message });

describe('confirmation language', () => {
  it('detects the language from the script', () => {
    expect(scriptLanguage('20 milk tomorrow')).toBe('en');
    expect(scriptLanguage('kal 20 doodh bhejo')).toBe('en'); // romanised Hindi stays English
    expect(scriptLanguage('రేపు 20 పాలు')).toBe('te');
    expect(scriptLanguage('நாளை 20 பால்')).toBe('ta');
    expect(scriptLanguage('कल 20 दूध')).toBe('hi');
    expect(scriptLanguage('ನಾಳೆ 20 ಹಾಲು')).toBe('kn');
    expect(replyLanguage('நாளை')).toBe('ta-IN');
    expect(replyLanguage('hello')).toBe('en-IN');
  });

  it('has a prompt and header per language, English for unknown', () => {
    expect(confirmPrompt('en')).toBe('Reply YES to confirm or NO to cancel.');
    expect(confirmPrompt('te')).toContain('అవును (YES)');
    expect(confirmPrompt('ta')).toContain('ஆம் (YES)');
    expect(orderHeader('hi', '2026-12-05').startsWith('2026-12-05')).toBe(true);
    expect(confirmPrompt('xx')).toBe(confirmPrompt('en'));
  });

  it('accepts native yes/no words, typed or spoken', () => {
    for (const w of ['అవును', 'ஆம்!', 'हाँ।', 'ಹೌದು', 'Yes.']) expect(YES_WORDS.has(replyWord(w))).toBe(true);
    for (const w of ['వద్దు', 'வேண்டாம்', 'नहीं', 'ಬೇಡ', 'No!']) expect(NO_WORDS.has(replyWord(w))).toBe(true);
    expect(normalizeSpokenReply('ஆம்', true)).toBe('yes');
    expect(normalizeSpokenReply('ಬೇಡ', true)).toBe('no');
  });

  it('Telugu order gets a Telugu confirmation and a Telugu yes places it', async () => {
    const { service, ofbiz } = makeService();
    let resp = await service.handle(req('20 toned milk 1 litre and 10 curd tomorrow కావాలి'));
    expect(resp.awaiting_confirmation).toBe(true);
    expect(resp.reply).toContain('మొత్తం: Rs 1430.00');
    expect(resp.reply.endsWith(confirmPrompt('te'))).toBe(true);
    resp = await service.handle(req('అవును'));
    expect(ofbiz.orders.size).toBe(1);
  });

  it('Tamil no cancels the order', async () => {
    const { service, ofbiz } = makeService();
    const resp = await service.handle(req('5 ghee வேண்டும்'));
    expect(resp.reply.endsWith(confirmPrompt('ta'))).toBe(true);
    await service.handle(req('வேண்டாம்'));
    expect(ofbiz.orders.size).toBe(0);
  });

  it('English order keeps the English confirmation', async () => {
    const { service } = makeService();
    const resp = await service.handle(req('5 ghee'));
    expect(resp.reply).toContain('Please confirm your order for');
    expect(resp.reply.endsWith('Reply YES to confirm or NO to cancel.')).toBe(true);
  });
});
