/**
 * Microphone input and spoken replies for the web chat page, with a choice of speech provider.
 *
 *   GET  /speech/status                                   { enabled, stt: [...], tts: [...] }
 *   POST /speech/transcribe?provider=sarvam|deepgram|elevenlabs   body: WAV -> { heard, message, language, provider }
 *   POST /speech/speak  { text, provider: 'sarvam' | 'elevenlabs' | 'deepgram' }  -> MP3 of the reply
 *
 * A provider is offered only when its key is in .env, so the page lists what can actually be tested:
 *   listen (STT): sarvam (SARVAM_API_KEY), deepgram (DEEPGRAM_API_KEY, no Telugu),
 *                 elevenlabs Scribe (ELEVENLABS_API_KEY; the key needs the speech_to_text permission)
 *   speak  (TTS): sarvam (SARVAM_API_KEY), elevenlabs (ELEVENLABS_API_KEY),
 *                 deepgram Aura (DEEPGRAM_API_KEY; English voices only, Hindi is read with an English accent)
 *
 * The page records, gets the text back, then sends it through the normal POST /chat, so a spoken
 * message goes through the same agent, tools and YES/NO confirmation as a typed one.
 * The text helpers mirror voice/speech_text.py.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { scriptLanguage } from './confirm-text.js';

const MAX_AUDIO_BYTES = 5 * 1024 * 1024; // the page stops recording at 10 s (~320 KB)
const MAX_SPEAK_CHARS = 1500;

// ---------- text helpers (same rules as voice/speech_text.py) ----------

const SPOKEN_YES = new Set([
  'yes', 'yeah', 'yep', 'y', 'ok', 'okay', 'sure', 'confirm', 'confirmed', 'done', 'correct',
  'haan', 'han', 'ha', 'haa', 'haanji', 'ji', 'jee', 'theek', 'thik', 'bilkul', 'karo', 'kar', 'bhejo', 'chalega',
  'avunu', 'sari', 'sare', 'cheyandi', 'pampandi', 'aam', 'houdu',
  'हाँ', 'हां', 'हा', 'जी', 'ठीक', 'बिल्कुल', 'करो', 'भेजो',
  'అవును', 'సరే', 'సరి', 'ఓకే', 'పంపండి',
  'ஆம்', 'சரி', 'ಹೌದು', 'ಸರಿ', 'അതെ', 'ശരി', 'হ্যাঁ', 'হ্যা', 'ঠিক', 'હા', 'ਹਾਂ', 'ਹਾਂਜੀ', 'ହଁ',
]);
const SPOKEN_NO = new Set([
  'no', 'nope', 'cancel', 'stop', 'dont', "don't", 'wait',
  'nahi', 'nahin', 'mat', 'ruko', 'rehne', 'vaddu', 'ledu', 'aagu', 'aapandi', 'venda', 'illai', 'beda',
  'नहीं', 'नही', 'मत', 'रुको', 'रहने',
  'వద్దు', 'లేదు', 'ఆపండి',
  'வேண்டாம்', 'இல்லை', 'ಬೇಡ', 'ಇಲ್ಲ', 'വേണ്ട', 'ഇല്ല', 'না', 'ના', 'ਨਹੀਂ', 'ਨਹੀ', 'ନା', 'ନାହିଁ',
]);
const MAX_CONFIRM_WORDS = 4;

/** Drop punctuation and symbols only; Indic vowel signs are combining marks and must stay. */
function words(text: string): string[] {
  return text.toLowerCase().replace(/(?!')[\p{P}\p{S}]/gu, ' ').split(/\s+/).filter(Boolean);
}

/** "yes"/"no" for a short spoken confirmation while an order is waiting, otherwise the text unchanged. */
export function normalizeSpokenReply(text: string, awaitingConfirmation: boolean): string {
  if (!awaitingConfirmation) return text;
  const w = words(text);
  if (!w.length || w.length > MAX_CONFIRM_WORDS) return text;
  if (w.some((x) => SPOKEN_NO.has(x))) return 'no'; // cancel wins when in doubt
  if (w.some((x) => SPOKEN_YES.has(x))) return 'yes';
  return text;
}

/** Turn a chat reply into plain sentences for text-to-speech. */
export function toSpeech(reply: string): string {
  let text = reply.replace('Reply YES to confirm or NO to cancel.', 'Shall I place it? Please say yes or no.');
  text = text.replace(/[*_`#>]+/g, '');                                   // markdown
  text = text.replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '');                  // list markers
  text = text.replace(/Rs\.?\s*(\d+)(?:\.(\d{2}))?/g, (_m, whole: string, paise?: string) =>
    !paise || paise === '00' ? `${whole} rupees` : `${whole} rupees ${Number(paise)} paise`);
  text = text.replace(/(\d+)\s*x\s+/gi, '$1 ');                           // 20 x Milk -> 20 Milk
  text = text.replace(/\s*=\s*/g, ', ');
  text = text.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, '$3/$2/$1');        // ISO date -> 04/12/2026
  const lines = text.split(/\r?\n/).map((l) => l.trim().replace(/:+$/, '').replace(/\.+$/, '')).filter(Boolean);
  // One sentence per line; "?", "!" and the Hindi full stop "।" already end one.
  const ends = /[?!.।]$/;
  text = lines.reduce((out, l) => (out ? out + (ends.test(out) ? ' ' : '. ') + l : l), '');
  text = text.replace(/\s{2,}/g, ' ').trim();
  return text && !ends.test(text) ? `${text}.` : text;
}

/** Voice for the reply, from the script it is written in (te-IN, ta-IN, hi-IN...); Latin -> en-IN. */
export function replyLanguage(text: string): string {
  return `${scriptLanguage(text)}-IN`;
}

// ---------- routes ----------

const env = (name: string, fallback = '') => (process.env[name] ?? '').trim() || fallback;
const STT_KEYS = { sarvam: 'SARVAM_API_KEY', deepgram: 'DEEPGRAM_API_KEY', elevenlabs: 'ELEVENLABS_API_KEY' } as const;
const TTS_KEYS = { sarvam: 'SARVAM_API_KEY', elevenlabs: 'ELEVENLABS_API_KEY', deepgram: 'DEEPGRAM_API_KEY' } as const;
const ELEVEN_VOICE = 'hpp4J3VqNfWAUOO0d1Us'; // stock voice, same default as the voice prototypes
const speakSchema = z.object({ text: z.string().min(1).max(4000), provider: z.string().default('sarvam') });

class SpeechError extends Error {
  constructor(message: string, readonly status: 400 | 502 | 503) { super(message); }
}

const available = (keys: Record<string, string>) => Object.keys(keys).filter((p) => env(keys[p]!));

function keyFor(provider: string, keys: Record<string, string>): string {
  const name = keys[provider];
  if (!name) throw new SpeechError(`Unknown provider '${provider}'; choose one of ${Object.keys(keys).join(', ')}`, 400);
  const key = env(name);
  if (!key) throw new SpeechError(`${provider} needs ${name} in .env`, 503);
  return key;
}

async function checked(res: Response, what: string): Promise<Response> {
  if (!res.ok) {
    const body = await res.text();
    console.error(`[speech] ${what} ${res.status}: ${body.slice(0, 500)}`);
    throw new SpeechError(`${what} failed (${res.status})${reason(body)}`, 502);
  }
  return res;
}

/** The provider's own one-line reason (e.g. a key without permission), when it gives one. */
function reason(body: string): string {
  try {
    const j = JSON.parse(body) as { detail?: string | { message?: string }; err_msg?: string; message?: string };
    const d = typeof j.detail === 'object' ? j.detail?.message : j.detail ?? j.err_msg ?? j.message;
    return d ? `: ${String(d).slice(0, 200)}` : '';
  } catch { return ''; }
}

type Heard = { heard: string; language: string | null };

const stt: Record<string, (key: string, audio: ArrayBuffer, mime: string) => Promise<Heard>> = {
  async sarvam(key, audio, mime) {
    const form = new FormData();
    form.append('file', new Blob([audio], { type: mime }), 'speech.wav');
    form.append('model', env('VOICE_STT_MODEL', 'saaras:v4'));
    form.append('language_code', 'unknown'); // auto-detect Hindi / Telugu / English per recording
    // codemix keeps Hindi/Telugu words in their own script and English words in English, so the agent
    // can tell which language was spoken and answer in it (translit would romanise everything).
    form.append('mode', env('VOICE_WEB_STT_MODE', 'codemix'));
    const res = await checked(await fetch('https://api.sarvam.ai/speech-to-text', {
      method: 'POST', headers: { 'api-subscription-key': key }, body: form, signal: AbortSignal.timeout(30_000) }), 'Sarvam STT');
    const body = (await res.json()) as { transcript?: string; language_code?: string | null };
    return { heard: body.transcript ?? '', language: body.language_code ?? null };
  },
  async deepgram(key, audio, mime) {
    // nova-3 "multi" = multilingual mode for Hindi-English code-switching. No Telugu.
    const url = 'https://api.deepgram.com/v1/listen?model=nova-3&language=multi&smart_format=true';
    const res = await checked(await fetch(url, {
      method: 'POST', headers: { Authorization: `Token ${key}`, 'Content-Type': mime }, body: audio,
      signal: AbortSignal.timeout(30_000) }), 'Deepgram STT');
    const body = (await res.json()) as { results: { channels: { alternatives: { transcript?: string; languages?: string[] }[] }[] } };
    const alt = body.results.channels[0]?.alternatives[0];
    return { heard: alt?.transcript ?? '', language: alt?.languages?.[0] ?? null };
  },
  async elevenlabs(key, audio, mime) {
    // Scribe auto-detects the language (Hindi, Telugu, Tamil and more).
    const form = new FormData();
    form.append('model_id', env('ELEVENLABS_STT_MODEL', 'scribe_v1'));
    form.append('file', new Blob([audio], { type: mime }), 'speech.wav');
    const res = await checked(await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST', headers: { 'xi-api-key': key }, body: form, signal: AbortSignal.timeout(60_000) }), 'ElevenLabs Scribe');
    const body = (await res.json()) as { text?: string; language_code?: string | null };
    return { heard: body.text ?? '', language: body.language_code ?? null };
  },
};

const tts: Record<string, (key: string, text: string, language: string) => Promise<Buffer<ArrayBuffer>>> = {
  async sarvam(key, text, language) {
    const res = await checked(await fetch('https://api.sarvam.ai/text-to-speech', {
      method: 'POST',
      headers: { 'api-subscription-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text, target_language_code: language,
        model: env('VOICE_TTS_MODEL', 'bulbul:v3'), speaker: env('VOICE_TTS_VOICE', 'shubh'),
        speech_sample_rate: 22050, output_audio_codec: 'mp3',
      }),
      signal: AbortSignal.timeout(30_000),
    }), 'Sarvam TTS');
    const audios = ((await res.json()) as { audios?: string[] }).audios ?? [];
    if (!audios.length) throw new SpeechError('Speech service returned no audio', 502);
    return Buffer.concat(audios.map((a) => Buffer.from(a, 'base64')));
  },
  async elevenlabs(key, text, language) {
    // Flash v2.5 is fastest and speaks Hindi, English and Tamil; other Indian languages need eleven_v3 (slower).
    const lang = language.split('-')[0]!;
    const model = ['hi', 'en', 'ta'].includes(lang) ? env('ELEVENLABS_MODEL', 'eleven_flash_v2_5') : 'eleven_v3';
    const voice = env('ELEVENLABS_VOICE_ID', ELEVEN_VOICE);
    const res = await checked(await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, model_id: model, language_code: lang }),
      signal: AbortSignal.timeout(60_000),
    }), 'ElevenLabs TTS');
    return Buffer.from(await res.arrayBuffer());
  },
  async deepgram(key, text) {
    // Aura has no Hindi or Telugu voices: every reply uses the English voice (demo only).
    const model = env('DEEPGRAM_TTS_MODEL', 'aura-2-thalia-en');
    const res = await checked(await fetch(`https://api.deepgram.com/v1/speak?model=${model}&encoding=mp3`, {
      method: 'POST',
      headers: { Authorization: `Token ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(60_000),
    }), 'Deepgram Aura');
    return Buffer.from(await res.arrayBuffer());
  },
};

export function speechRoutes() {
  const app = new Hono();

  app.onError((err, c) => (err instanceof SpeechError ? c.json({ detail: err.message }, err.status) : c.json({ detail: 'Speech failed' }, 500)));

  app.get('/status', (c) => {
    const listen = available(STT_KEYS), speak = available(TTS_KEYS);
    return c.json({ enabled: listen.length > 0, stt: listen, tts: speak });
  });

  app.post('/transcribe', async (c) => {
    const provider = c.req.query('provider') ?? 'sarvam';
    const key = keyFor(provider, STT_KEYS);
    const audio = await c.req.arrayBuffer();
    if (!audio.byteLength) return c.json({ detail: 'No audio received' }, 400);
    if (audio.byteLength > MAX_AUDIO_BYTES) return c.json({ detail: 'Recording too long' }, 413);

    const { heard: raw, language } = await stt[provider]!(key, audio, c.req.header('content-type') ?? 'audio/wav');
    const heard = raw.trim();
    // Silence or noise comes back as a stray letter ("A.") in a random language: don't send that to the agent.
    const letters = heard.match(/\p{L}/gu)?.length ?? 0;
    const message = letters >= 2 ? normalizeSpokenReply(heard, c.req.query('awaiting') === 'true') : '';
    console.log(`[speech] ${provider} heard=${JSON.stringify(heard)} -> message=${JSON.stringify(message)} language=${language}`);
    return c.json({ heard, message, language, provider });
  });

  app.post('/speak', async (c) => {
    const parsed = speakSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ detail: parsed.error.issues }, 422);
    const { provider } = parsed.data;
    const key = keyFor(provider, TTS_KEYS);
    const text = toSpeech(parsed.data.text).slice(0, MAX_SPEAK_CHARS);
    const audio = await tts[provider]!(key, text, replyLanguage(text));
    return c.body(audio, 200, { 'Content-Type': 'audio/mpeg' });
  });

  return app;
}
