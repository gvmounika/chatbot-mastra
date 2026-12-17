/** Web page microphone endpoints (/speech/*), with Sarvam faked so no key or network is needed. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeSpokenReply, replyLanguage, speechRoutes, toSpeech } from '../src/speech.js';

describe('speech text helpers (same rules as voice/speech_text.py)', () => {
  it.each(['haan ji', 'Haan jee.', 'हाँ जी', 'అవును', 'ok', 'theek hai'])('"%s" confirms while awaiting', (t) => {
    expect(normalizeSpokenReply(t, true)).toBe('yes');
  });
  it.each(['nahi', 'haan nahi', 'नहीं', 'వద్దు', 'cancel it'])('"%s" cancels while awaiting', (t) => {
    expect(normalizeSpokenReply(t, true)).toBe('no');
  });
  it('leaves text alone when nothing is waiting, or for a long sentence', () => {
    expect(normalizeSpokenReply('haan ji', false)).toBe('haan ji');
    expect(normalizeSpokenReply('ok and also add 10 curd tomorrow', true)).toBe('ok and also add 10 curd tomorrow');
  });
  it.each([['Your order is placed.', 'en-IN'], ['आपका ऑर्डर हो गया।', 'hi-IN'], ['మీ ఆర్డర్ పూర్తయింది.', 'te-IN'],
    ['உங்கள் ஆர்டர் தயார்.', 'ta-IN'], ['ನಿಮ್ಮ ಆರ್ಡರ್ ಸಿದ್ಧವಾಗಿದೆ.', 'kn-IN'], ['আপনার অর্ডার তৈরি।', 'bn-IN']])(
    'speaks "%s" with the %s voice', (reply, voice) => { expect(replyLanguage(reply)).toBe(voice); });
  it('turns a chat reply into speakable sentences', () => {
    const reply = 'Order summary:\n- 20 x Toned Milk 1L = Rs 1080.00\n- 10 x Curd = Rs 450.50\nDelivery 2026-12-05\nReply YES to confirm or NO to cancel.';
    expect(toSpeech(reply)).toBe(
      'Order summary. 20 Toned Milk 1L, 1080 rupees. 10 Curd, 450 rupees 50 paise. Delivery 05/12/2026. Shall I place it? Please say yes or no.');
  });
});

describe('/speech routes', () => {
  const app = speechRoutes();
  const calls: { url: string; init: RequestInit }[] = [];
  const KEYS = ['SARVAM_API_KEY', 'DEEPGRAM_API_KEY', 'ELEVENLABS_API_KEY'];

  /** Fake Sarvam, Deepgram and ElevenLabs: records each request and answers like the real APIs. */
  function fakeServices() {
    for (const k of KEYS) vi.stubEnv(k, `test-${k.split('_')[0]!.toLowerCase()}`);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('api.deepgram.com/v1/speak')) return new Response(Buffer.from('ID3aura'));
      if (url.includes('api.elevenlabs.io/v1/speech-to-text')) {
        return new Response(JSON.stringify({ text: 'மீ order தயார்', language_code: 'tam' }));
      }
      if (url.includes('api.deepgram.com')) {
        const alt = { transcript: 'बीस packet toned milk भेजना', languages: ['hi'] };
        return new Response(JSON.stringify({ results: { channels: [{ alternatives: [alt] }] } }));
      }
      if (url.includes('api.elevenlabs.io')) return new Response(Buffer.from('ID3eleven'));
      const body = url.endsWith('/speech-to-text')
        ? { transcript: 'Haan jee.', language_code: 'hi-IN' }
        : { audios: [Buffer.from('ID3sarvam').toString('base64')] };
      return new Response(JSON.stringify(body));
    }));
  }
  const speak = (body: object) => app.request('/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });

  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); calls.length = 0; });

  it('lists only the providers whose keys are set', async () => {
    for (const k of KEYS) vi.stubEnv(k, '');
    expect(await (await app.request('/status')).json()).toEqual({ enabled: false, stt: [], tts: [] });
    vi.stubEnv('SARVAM_API_KEY', 'x');
    vi.stubEnv('ELEVENLABS_API_KEY', 'x');
    expect(await (await app.request('/status')).json()).toEqual({ enabled: true, stt: ['sarvam', 'elevenlabs'], tts: ['sarvam', 'elevenlabs'] });
  });

  it('maps a spoken "haan ji" to yes only while an order is awaiting (Sarvam)', async () => {
    fakeServices();
    const post = (q: string) => app.request(`/transcribe${q}`, { method: 'POST', body: new Uint8Array([1, 2, 3]) });
    expect(await (await post('?awaiting=true')).json())
      .toEqual({ heard: 'Haan jee.', message: 'yes', language: 'hi-IN', provider: 'sarvam' });
    expect((await (await post('')).json()).message).toBe('Haan jee.');
    const form = calls[0]!.init.body as FormData;
    expect(form.get('language_code')).toBe('unknown');
    expect((calls[0]!.init.headers as Record<string, string>)['api-subscription-key']).toBe('test-sarvam');
  });

  it('transcribes with Deepgram nova-3 multilingual', async () => {
    fakeServices();
    const res = await app.request('/transcribe?provider=deepgram', { method: 'POST', headers: { 'Content-Type': 'audio/wav' },
      body: new Uint8Array([1, 2, 3]) });
    expect(await res.json()).toEqual({ heard: 'बीस packet toned milk भेजना', message: 'बीस packet toned milk भेजना',
      language: 'hi', provider: 'deepgram' });
    expect(calls[0]!.url).toContain('model=nova-3&language=multi');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Token test-deepgram');
  });

  it('does not pass a noise transcript ("A.") to the agent', async () => {
    vi.stubEnv('SARVAM_API_KEY', 'test-key');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ transcript: 'A.', language_code: 'mni-IN' }))));
    const res = await app.request('/transcribe', { method: 'POST', body: new Uint8Array([1]) });
    expect((await res.json()).message).toBe('');
  });

  it('rejects empty audio without calling a speech service', async () => {
    fakeServices();
    expect((await app.request('/transcribe', { method: 'POST' })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('reads a cleaned reply aloud as MP3 (Sarvam)', async () => {
    fakeServices();
    const res = await speak({ text: 'Total = Rs 54.00' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('ID3sarvam');
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ text: 'Total, 54 rupees.', target_language_code: 'en-IN' });
  });

  it.each([
    ['Your order is placed.', 'eleven_flash_v2_5', 'en'],
    ['आपका ऑर्डर हो गया।', 'eleven_flash_v2_5', 'hi'],
    ['மீ ஆர்டர் தயார்.', 'eleven_flash_v2_5', 'ta'],
    ['మీ ఆర్డర్ పూర్తయింది.', 'eleven_v3', 'te'], // Flash has no Telugu
  ])('ElevenLabs speaks "%s" with %s', async (text, model, lang) => {
    fakeServices();
    const res = await speak({ text, provider: 'elevenlabs' });
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('ID3eleven');
    expect((calls[0]!.init.headers as Record<string, string>)['xi-api-key']).toBe('test-elevenlabs');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ text, model_id: model, language_code: lang });
  });

  it('transcribes with ElevenLabs Scribe', async () => {
    fakeServices();
    const res = await app.request('/transcribe?provider=elevenlabs', { method: 'POST', body: new Uint8Array([1, 2, 3]) });
    expect(await res.json()).toEqual({ heard: 'மீ order தயார்', message: 'மீ order தயார்', language: 'tam', provider: 'elevenlabs' });
    expect((calls[0]!.init.body as FormData).get('model_id')).toBe('scribe_v1');
    expect((calls[0]!.init.headers as Record<string, string>)['xi-api-key']).toBe('test-elevenlabs');
  });

  it('speaks with the Deepgram Aura English voice', async () => {
    fakeServices();
    const res = await speak({ text: 'Your order is placed.', provider: 'deepgram' });
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('ID3aura');
    expect(calls[0]!.url).toContain('model=aura-2-thalia-en&encoding=mp3');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ text: 'Your order is placed.' });
  });

  it("passes the provider's reason to the page", async () => {
    vi.stubEnv('ELEVENLABS_API_KEY', 'k');
    const msg = 'The API key you used is missing the permission speech_to_text to execute this operation.';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: { message: msg } }), { status: 401 })));
    const res = await app.request('/transcribe?provider=elevenlabs', { method: 'POST', body: new Uint8Array([1]) });
    expect(res.status).toBe(502);
    expect((await res.json()).detail).toContain('speech_to_text');
  });

  it('gives a clear error for an unknown provider or a missing key', async () => {
    vi.stubEnv('SARVAM_API_KEY', '');
    expect((await speak({ text: 'hi', provider: 'acme' })).status).toBe(400);
    const res = await speak({ text: 'hi' });
    expect(res.status).toBe(503);
    expect((await res.json()).detail).toContain('SARVAM_API_KEY');
  });
});
