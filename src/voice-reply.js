// Voice-note replies (2026-12-14, Zaib): when a customer ASKS the
// bot to explain / guide in voice, the reply goes as a generated
// WhatsApp voice note in a real human-sounding voice instead of
// text. ONLY when the customer asks for voice — the default reply
// stays text, exactly as before. The owner can switch the whole
// feature off in Settings (business.voiceRepliesEnabled, default
// ON); undefined means ON so old businesses need no data rewrite.
//
// Pipeline: detect the request deterministically (no AI call) ->
// strip URLs out of the spoken text (a URL is never read aloud; the
// links follow as a short text message) -> pick the voice from the
// REPLY's language -> Roman Urdu is converted to Urdu script with
// ONE small Gemini call so the Urdu voice pronounces every word
// correctly (Urdu-script and English replies need no conversion) ->
// msedge-tts (free, no key) makes an MP3 -> ffmpeg-static converts
// it to OGG/Opus, the format WhatsApp voice notes use.
//
// FALLBACK (critical): deliverVoiceOrText() runs the caller's
// existing text path on ANY failure — conversion is best-effort
// (original text is spoken), but a TTS / ffmpeg / voice-send failure
// means the customer gets the normal text reply, never silence and
// never a crash. Once the audio itself has gone out there is no
// fallback (that would double-send the reply); only the link
// follow-up may fail quietly after that point.
//
// Testability: the TTS, ffmpeg and Gemini steps are injectable —
// pass { ttsFn, ffmpegFn, geminiCall } in opts, or setVoiceDeps()
// for a whole-process override. Tests must never hit the network
// (edge-tts cannot connect from the dev VM's egress proxy; it works
// on Railway).
'use strict';

const { spawn } = require('child_process');

const VOICES = {
  ur: 'ur-PK-AsadNeural',
  en: 'en-US-AriaNeural',
};
const TTS_TIMEOUT_MS = 30000;
const FFMPEG_TIMEOUT_MS = 30000;
const CONVERSION_TIMEOUT_MS = 15000;

const URDU_SCRIPT_RE = /[\u0600-\u06FF]/;

// Whole-process dependency overrides (tests / future wiring). Each
// may be null to restore the real implementation.
const depOverrides = { ttsFn: null, ffmpegFn: null, geminiCall: null };
function setVoiceDeps(deps) {
  const d = deps || {};
  if ('ttsFn' in d) depOverrides.ttsFn = d.ttsFn || null;
  if ('ffmpegFn' in d) depOverrides.ffmpegFn = d.ffmpegFn || null;
  if ('geminiCall' in d) depOverrides.geminiCall = d.geminiCall || null;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// --- 1. Did the customer ask for voice? ---------------------------
// Deterministic keyword/phrase matching, NO Gemini call. The
// patterns are request-shaped on purpose: bare "voice" inside
// unrelated talk ("your voice is nice", "I speak English",
// "speaking of which") must NOT trigger a voice note. A message
// that is JUST "voice" / "awaaz" / "وائس" is a request in context
// and does trigger.
const VOICE_REQUEST_PATTERNS = [
  // English
  /\bvoice (message|note|reply|response|msg)\b/,
  /\baudio (message|note|reply|response|msg)\b/,
  /\bsend( me| us)?( a| an| the)? (voice|audio|recording)\b/,
  /\b(speak|talk) to me\b/,
  /\bcan you (speak|talk)\b/,
  /\bplease speak\b/,
  /\bspeak please\b/,
  /\b(in|by|via|through) (a )?(voice|audio)\b/,
  /\breply (with|by|in)( a)? (voice|audio)\b/,
  /\banswer (with|by|in)( a)? (voice|audio)\b/,
  /\b(explain|guide|tell|say)( it| this| that)? (by|through) (speaking|voice|audio)\b/,
  /\buse your voice\b/,
  /\b(voice|audio) please\b/,
  // Roman Urdu
  /\bvoice (mein|main|men|me)\b/,
  /\bvoice bhej\w*\b/,
  /\bvoice kar\w*\b/,
  /\baudio (mein|main|men|me)\b/,
  /\baudio bhej\w*\b/,
  /\b(awaaz|awaz|aawaz) (mein|main|men|me|se)\b/,
  /\b(awaaz|awaz|aawaz) bhej\w*\b/,
  /\b(awaaz|awaz|aawaz) suna\w*\b/,
  /\brecording (bhej\w*|kar\w*|mein|main)\b/,
  /\bbol ?(kar|ke|kay|k)\b/, // bol kar / bolke / bol k / bol ke
  /\bbol (dein|do|dena)\b/,
  /\b(bolo|bolein|bolen)\b/,
];

// "don't send voice", "no voice please", "voice nahi chahiye" — an
// explicit refusal of voice wins over any positive pattern above.
const VOICE_NEGATION_PATTERNS = [
  /\b(do not|don t|dont|never)\b.{0,24}\b(voice|audio|awaaz|awaz)\b/,
  /\bno (voice|audio)\b/,
  /\bnot (a )?(voice|audio)\b/,
  /\b(voice|audio|awaaz|awaz) (nahi|nahin|mat)\b/,
];

// Urdu script (matched on the original text, not the normalised
// Latin form).
const URDU_VOICE_PATTERNS = [
  /وائس\s*(بھیج|میں|کر|نوٹ|میسج|میسیج|سے)/,
  /آواز\s*(میں|بھیج|سے|سناؤ|سنا)/,
  /بول\s*(کر|کے|دیں|دو)/,
  /(وائس|آواز)[^۔؟!]{0,30}(سمجھا|سمجھائیں|بتائیں|بتا)/,
  /(سمجھا|سمجھائیں|بتائیں|بتا)[^۔؟!]{0,30}(وائس|آواز)/,
];

// voice/audio/awaaz near a guide verb ("samjha dein voice",
// "voice mein guide kar dein", "batao voice se") — either order,
// within a few words.
const VOICE_WORDS = new Set(['voice', 'audio', 'awaaz', 'awaz', 'aawaz']);
const GUIDE_VERB_PREFIXES = ['samjha', 'bata', 'explain', 'guide'];
function voiceNearGuideVerb(words) {
  for (let i = 0; i < words.length; i++) {
    if (!VOICE_WORDS.has(words[i])) continue;
    for (let j = Math.max(0, i - 4); j <= Math.min(words.length - 1, i + 4); j++) {
      if (j === i) continue;
      if (GUIDE_VERB_PREFIXES.some((p) => words[j].startsWith(p))) return true;
    }
  }
  return false;
}

function isVoiceRequest(text) {
  const raw = String(text || '');
  if (!raw.trim()) return false;
  // Urdu script first — the Latin normalisation below would strip it.
  const trimmed = raw.trim();
  if (trimmed === 'وائس' || trimmed === 'آواز') return true;
  if (URDU_VOICE_PATTERNS.some((re) => re.test(raw))) return true;
  // Normalise: lowercase, every non-alphanumeric run becomes one
  // space, padded so word-boundary patterns behave at the edges.
  // "don't" -> " don t ", "voice-note!" -> " voice note ".
  const norm = ' ' + raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  const words = norm.trim() ? norm.trim().split(' ') : [];
  if (words.length === 1 && VOICE_WORDS.has(words[0])) return true;
  if (VOICE_NEGATION_PATTERNS.some((re) => re.test(norm))) return false;
  if (VOICE_REQUEST_PATTERNS.some((re) => re.test(norm))) return true;
  return voiceNearGuideVerb(words);
}

// --- 2. Spoken text: URLs out, links kept for a follow-up text ---
// A URL must never be read aloud. Markdown links keep their label;
// bare http(s):// and www. links are lifted out whole. Leftover
// punctuation/whitespace from the removal is cleaned so the voice
// does not stumble over "Order here: ." — sentence punctuation that
// carries prosody is kept.
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'()[\]{}]+/gi;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

function prepareSpokenText(replyText) {
  const links = [];
  const addLink = (url) => {
    const clean = String(url || '').replace(/[.,!?;:'"]+$/, '');
    if (clean && !links.includes(clean)) links.push(clean);
    return clean;
  };
  let spoken = String(replyText || '');
  spoken = spoken.replace(MARKDOWN_LINK_RE, (_m, label, url) => { addLink(url); return label; });
  spoken = spoken.replace(URL_RE, (url) => { addLink(url); return ' '; });
  spoken = spoken
    .replace(/[*#`~]/g, '') // markdown emphasis / headings are not spoken
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ' ') // emoji
    .replace(/\(\s*\)/g, ' ') // empty parens left by a removed link
    .replace(/\s+([.,!?;:])/g, '$1') // "here :" -> "here:"
    .replace(/([:;])\s*([.!?])/g, '$2') // "here:." -> "here."
    .replace(/([.!?])\s*([.!?])+/g, '$1') // ".." -> "."
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[:;,]+$/, '') // dangling "Order here:" at the end
    .trim();
  return { spoken, links };
}

// --- 3. Reply language -> voice ----------------------------------
// 'ur' when Urdu script is present, or Roman-Urdu markers dominate
// the reply; otherwise 'en'. The voice follows the REPLY's language
// (what will actually be spoken), not the customer's.
const ROMAN_URDU_MARKERS = new Set([
  'hai', 'hain', 'mein', 'aap', 'ap', 'kar', 'dein', 'dena', 'kya',
  'nahi', 'nahin', 'ho', 'hoga', 'hogi', 'ga', 'gi', 'ge', 'hun',
  'tha', 'thi', 'ko', 'ki', 'ka', 'ke', 'se', 'par', 'aur', 'bhi',
  'ye', 'yeh', 'woh', 'wo', 'mujhe', 'mera', 'meri', 'hamara',
  'chahiye', 'batao', 'bataein', 'samjha', 'theek', 'bilkul',
  'zaroor', 'ji', 'han', 'haan', 'wala', 'wali', 'liye', 'karna',
  'karo', 'karke', 'sakte', 'sakta', 'sakti', 'deta', 'deti',
  'raha', 'rahi', 'gaya', 'gayi', 'acha', 'accha', 'shukriya',
  'kitne', 'kitna', 'kitni', 'kahan', 'kidhar', 'kab', 'bhejo',
  'bhej', 'dekh', 'dikhao', 'sunao', 'walaikum', 'assalam', 'salam',
  'karwa', 'banwa', 'milega', 'milegi', 'hota', 'hoti', 'lagta',
]);

function detectReplyLanguage(text) {
  const t = String(text || '');
  if (URDU_SCRIPT_RE.test(t)) return 'ur';
  const words = t.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  if (!words.length) return 'en';
  const hits = words.filter((w) => ROMAN_URDU_MARKERS.has(w)).length;
  if (hits >= 2 && hits >= words.length * 0.12) return 'ur';
  // Very short Roman-Urdu replies ("Ji theek hai", "Price hai") —
  // one strong marker in a handful of words is enough.
  if (hits >= 1 && words.length <= 4) return 'ur';
  return 'en';
}

function voiceForLanguage(lang) {
  return VOICES[lang] || VOICES.en;
}

// --- 4. Roman Urdu -> Urdu script (one small Gemini call) --------
// The Urdu voice pronounces Urdu script correctly; Roman Urdu fed
// to it comes out mangled. Conversion is best-effort: any failure
// or timeout speaks the ORIGINAL text — it never blocks the reply.
// Reuses the Brain's Gemini path (src/ai.js generateContentFast);
// no new API key path. opts.geminiCall(prompt) -> string is the
// injectable seam for tests.
async function defaultGeminiCall(prompt) {
  const ai = require('./ai');
  const result = await ai.generateContentFast([{ text: prompt }]);
  return result && result.response && typeof result.response.text === 'function'
    ? result.response.text()
    : '';
}

async function convertRomanUrduToUrduScript(text, opts) {
  const o = opts || {};
  const original = String(text || '');
  if (!original.trim() || URDU_SCRIPT_RE.test(original)) return original;
  const geminiCall = o.geminiCall || depOverrides.geminiCall || defaultGeminiCall;
  const prompt = [
    'Convert the following Roman Urdu (Urdu written in English letters, possibly mixed with some English words, brand names and numbers) into proper Urdu script (Nastaliq), exactly as a native speaker would write it, so a text-to-speech voice pronounces every word correctly.',
    'Rules: keep the meaning and tone exactly the same; do not add, remove or explain anything; write prices/amounts naturally in Urdu (e.g. Rs 10,000 becomes 10,000 روپے); keep proper names and brand names in their common Urdu spelling; output ONLY the converted Urdu text, nothing else.',
    '',
    original,
  ].join('\n');
  try {
    const out = await withTimeout(
      Promise.resolve().then(() => geminiCall(prompt)),
      o.conversionTimeoutMs || CONVERSION_TIMEOUT_MS,
      'Roman Urdu conversion'
    );
    const converted = String(out || '').trim().replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/, '').trim();
    // Sanity: real Urdu script, non-empty, not wildly longer than
    // the source (a runaway explanation must never be spoken).
    if (!converted || !URDU_SCRIPT_RE.test(converted)) throw new Error('conversion returned no Urdu script');
    if (converted.length > original.length * 3 + 200) throw new Error('conversion returned suspiciously long text');
    return converted;
  } catch (e) {
    console.error('[voice-reply] Roman Urdu conversion failed, speaking original text:', (e && e.message) || e);
    return original;
  }
}

// --- 5. TTS + ffmpeg ----------------------------------------------
// Default TTS: msedge-tts (free, no key). Lazy-required so merely
// loading this module never pulls the package in (tests mock it).
async function defaultTtsMp3(spokenText, voice, timeoutMs) {
  const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
  const tts = new MsEdgeTTS();
  const collect = (async () => {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = await tts.toStream(spokenText);
    const chunks = [];
    await new Promise((resolve, reject) => {
      audioStream.on('data', (chunk) => chunks.push(chunk));
      audioStream.on('end', resolve);
      audioStream.on('error', reject);
    });
    return Buffer.concat(chunks);
  })();
  try {
    return await withTimeout(collect, timeoutMs || TTS_TIMEOUT_MS, 'Voice TTS');
  } finally {
    try { if (typeof tts.close === 'function') tts.close(); } catch (_) {}
  }
}

// Default conversion: MP3 -> OGG/Opus (WhatsApp voice-note format)
// via the ffmpeg-static binary, stdin -> stdout, no temp files.
function defaultConvertMp3ToOgg(mp3Buffer, timeoutMs) {
  return new Promise((resolve, reject) => {
    let ffmpegPath;
    try {
      ffmpegPath = require('ffmpeg-static');
    } catch (e) {
      reject(new Error('ffmpeg-static is not available: ' + ((e && e.message) || e)));
      return;
    }
    if (!ffmpegPath) { reject(new Error('ffmpeg-static binary path is empty')); return; }
    const proc = spawn(ffmpegPath, [
      '-v', 'error',
      '-i', 'pipe:0',
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-c:a', 'libopus',
      '-b:a', '32k',
      '-f', 'ogg',
      'pipe:1',
    ]);
    const out = [];
    let errText = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill('SIGKILL'); } catch (_) {}
      reject(new Error('ffmpeg conversion timed out after ' + (timeoutMs || FFMPEG_TIMEOUT_MS) + 'ms'));
    }, timeoutMs || FFMPEG_TIMEOUT_MS);
    proc.stdout.on('data', (chunk) => out.push(chunk));
    proc.stderr.on('data', (chunk) => { errText += chunk; });
    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('ffmpeg failed to start: ' + ((e && e.message) || e)));
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error('ffmpeg exited with code ' + code + (errText ? ': ' + errText.trim().slice(0, 300) : '')));
        return;
      }
      resolve(Buffer.concat(out));
    });
    proc.stdin.on('error', () => {}); // EPIPE surfaces via close code
    proc.stdin.end(mp3Buffer);
  });
}

// Spoken text + language -> OGG/Opus buffer. Throws on any failure;
// the caller (deliverVoiceOrText) falls back to text.
async function synthesizeVoiceNote(spokenText, lang, opts) {
  const o = opts || {};
  const text = String(spokenText || '').trim();
  if (!text) throw new Error('nothing to speak (empty spoken text)');
  const voice = voiceForLanguage(lang);
  const ttsFn = o.ttsFn || depOverrides.ttsFn || defaultTtsMp3;
  const ffmpegFn = o.ffmpegFn || o.convertFn || depOverrides.ffmpegFn || defaultConvertMp3ToOgg;
  const timeoutMs = o.timeoutMs || TTS_TIMEOUT_MS;
  const mp3 = await withTimeout(
    Promise.resolve().then(() => ttsFn(text, voice, timeoutMs)),
    timeoutMs,
    'Voice TTS'
  );
  if (!mp3 || !mp3.length) throw new Error('Voice TTS returned no audio');
  const ogg = await withTimeout(
    Promise.resolve().then(() => ffmpegFn(mp3, o.ffmpegTimeoutMs || FFMPEG_TIMEOUT_MS)),
    o.ffmpegTimeoutMs || FFMPEG_TIMEOUT_MS,
    'ffmpeg conversion'
  );
  if (!ogg || !ogg.length) throw new Error('ffmpeg conversion returned no audio');
  return ogg;
}

// Full build: reply text -> { ogg, links, spoken, lang, voice }.
// Throws when there is nothing speakable or synthesis fails.
async function buildVoiceNote(replyText, opts) {
  const { spoken, links } = prepareSpokenText(replyText);
  if (!spoken) throw new Error('nothing to speak after removing links');
  const lang = detectReplyLanguage(spoken);
  let toSpeak = spoken;
  if (lang === 'ur' && !URDU_SCRIPT_RE.test(spoken)) {
    toSpeak = await convertRomanUrduToUrduScript(spoken, opts);
  }
  const ogg = await synthesizeVoiceNote(toSpeak, lang, opts);
  return { ogg, links, spoken: toSpeak, lang, voice: voiceForLanguage(lang) };
}

// --- 6. Deliver: voice when asked, text otherwise / on failure ---
// opts: {
//   sock, jid, customerText, replyText, business,
//   delayMs        human delay before the audio goes out (the
//                  generation time counts toward it),
//   sendMedia      optional async fn, run after the voice note is
//                  built and before the audio (media the Brain
//                  picked still goes out, with its caption),
//   sendTextFallback  async fn running the EXISTING text path,
//   voiceOpts      passed to buildVoiceNote (mock seams for tests),
//   buildFn        optional override of buildVoiceNote,
//   sleepFn, logger  test seams,
// }
// Returns { sent, fallback, voice, msgId?, links?, lang?, error? }.
async function deliverVoiceOrText(opts) {
  const o = opts || {};
  const logger = o.logger || console;
  const wanted = isVoiceRequest(o.customerText)
    && (!o.business || o.business.voiceRepliesEnabled !== false);
  if (!wanted) {
    await o.sendTextFallback();
    return { sent: false, fallback: true, voice: false };
  }
  const startedAt = Date.now();
  const presence = async (state) => {
    try { await o.sock.sendPresenceUpdate(state, o.jid); } catch (_) {}
  };
  try {
    // The customer sees "recording audio…" while the note is made.
    await presence('recording');
    const built = o.buildFn
      ? await o.buildFn(o.replyText)
      : await buildVoiceNote(o.replyText, o.voiceOpts);
    if (typeof o.sendMedia === 'function') await o.sendMedia();
    // Human delay, minus the time generation already took.
    const delayMs = typeof o.delayMs === 'number' ? o.delayMs : 0;
    const wait = delayMs - (Date.now() - startedAt);
    if (wait > 0) await (o.sleepFn || sleep)(wait);
    await presence('recording');
    const sent = await o.sock.sendMessage(o.jid, {
      audio: built.ogg,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true,
    });
    // The audio is out — from here there is NO text fallback (it
    // would double-send the reply). Links follow as a short text
    // message; if that fails it is logged, never fatal.
    if (built.links && built.links.length) {
      try {
        await o.sock.sendMessage(o.jid, { text: built.links.join('\n') });
      } catch (e) {
        logger.error('[voice-reply] link follow-up text failed (voice note already sent):', (e && e.message) || e);
      }
    }
    await presence('paused');
    return {
      sent: true,
      fallback: false,
      voice: true,
      msgId: (sent && sent.key && sent.key.id) || null,
      links: built.links || [],
      lang: built.lang,
    };
  } catch (e) {
    logger.error('[voice-reply] voice reply failed, falling back to text:', (e && e.message) || e);
    await presence('paused');
    await o.sendTextFallback();
    return { sent: false, fallback: true, voice: true, error: e };
  }
}

module.exports = {
  VOICES,
  TTS_TIMEOUT_MS,
  FFMPEG_TIMEOUT_MS,
  isVoiceRequest,
  prepareSpokenText,
  detectReplyLanguage,
  voiceForLanguage,
  convertRomanUrduToUrduScript,
  synthesizeVoiceNote,
  buildVoiceNote,
  deliverVoiceOrText,
  defaultTtsMp3,
  defaultConvertMp3ToOgg,
  setVoiceDeps,
};
