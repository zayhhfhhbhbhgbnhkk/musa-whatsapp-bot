// Bulk Messages — number parsing + wa.me links + bulk sends.
// The same rules run on the server (here) and in the browser preview
// (public/bulk.js, duplicated small on purpose) — the server always
// re-validates, so a tampered preview can never sneak a bad number in.
// No ads, no premium, no admin: just the user's own numbers + message.
// NO number cap (Zaib, 2026-11-21): a campaign can carry UNLIMITED
// numbers. The safety is the pacing (8–15s between sends), the consent
// checkbox and the ban-risk warning — not a count limit.
'use strict';

const MAX_NUMBERS = Infinity;

// Normalize ONE raw token to a +92... number, or null when it is not one.
// Accepts: 03XXXXXXXXX (11 digits), +92XXXXXXXXXX, 92XXXXXXXXXX.
// Anything else (short numbers, letters, wrong country) is invalid.
function normalizeNumber(raw) {
  if (raw === undefined || raw === null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  // Strip the separators people paste: spaces, dashes, brackets, dots.
  s = s.replace(/[\s\-().]/g, '');
  if (/^03\d{9}$/.test(s)) return '+92' + s.slice(1);
  if (/^\+92\d{10}$/.test(s)) return s;
  if (/^92\d{10}$/.test(s)) return '+' + s;
  return null;
}

// Split a pasted blob (commas, newlines, semicolons, spaces) into
// { valid: [{ phone }], duplicates: n, invalid: [raw strings] }.
// Dedup is by normalized phone, keeping first-seen order.
function parseNumbers(rawText) {
  const tokens = String(rawText || '').split(/[,;\n]+/);
  const seen = new Set();
  const valid = [];
  const invalid = [];
  let duplicates = 0;
  for (const token of tokens) {
    const t = token.trim();
    if (!t) continue;
    const phone = normalizeNumber(t);
    if (!phone) { invalid.push(t); continue; }
    if (seen.has(phone)) { duplicates++; continue; }
    seen.add(phone);
    valid.push({ phone });
  }
  return { valid, duplicates, invalid };
}

// Prefilled chat link for a draft number: opens the chat on the owner's
// phone with the message already typed, so they press send when ready.
function waLink(phone, message) {
  const digits = String(phone || '').replace(/\D/g, '');
  return 'https://wa.me/' + digits + '?text=' + encodeURIComponent(String(message || ''));
}

// --- Campaign sender + gap (2026-12-10, Zaib) ---
// A campaign can send from the primary number, from ALL linked numbers
// (round-robin), or from one specific linked number — and the gap
// between sends is selectable in seconds or minutes, so WhatsApp does
// not ban the number. gapSeconds is canonical; gapUnit is stored only
// for display. Bounds: 5s (faster is a ban risk) to 3600s (1 hour).
const GAP_MIN_SECONDS = 5;
const GAP_MAX_SECONDS = 3600;

// Parse a gap value + unit into canonical seconds. An empty value
// means "no custom gap" -> { seconds: null } (the runner keeps the
// 8–15s random pacing). Anything unparseable or out of bounds is
// { error } — never a silent clamp, so the wizard can show the reason.
function parseGap(value, unit) {
  if (value === undefined || value === null || String(value).trim() === '') return { seconds: null };
  const n = Number(String(value).trim());
  if (!Number.isFinite(n) || n <= 0) return { error: 'Gap must be a number of seconds or minutes' };
  const seconds = Math.round(n * (unit === 'minutes' ? 60 : 1));
  if (seconds < GAP_MIN_SECONDS || seconds > GAP_MAX_SECONDS) {
    return { error: 'Gap must be between 5 seconds and 60 minutes' };
  }
  return { seconds };
}

function digitsOf(v) { return String(v || '').replace(/\D/g, ''); }

// Ordered sender candidates for a campaign's sendFrom value, from the
// business's stored accounts[] (accounts[0] is the primary).
//   'primary' (or missing) -> [primary]
//   'all'                 -> every STORED-linked phone, in accounts[] order
//   '<digits>'            -> [that phone] when it is one of the accounts, else []
// Deduplicated. Live-ness is NOT checked here — the runner intersects
// this list with liveSenderPhones(), so a dead socket is never picked.
function senderCandidates(accounts, sendFrom) {
  const list = Array.isArray(accounts) ? accounts : [];
  const phones = list.filter((a) => a && a.phone).map((a) => digitsOf(a.phone)).filter(Boolean);
  const sf = sendFrom === undefined || sendFrom === null ? 'primary' : String(sendFrom).trim();
  if (sf === 'primary') return phones.length ? [phones[0]] : [];
  if (sf === 'all') {
    return [...new Set(list.filter((a) => a && a.linked === true && a.phone).map((a) => digitsOf(a.phone)).filter(Boolean))];
  }
  const d = digitsOf(sf);
  if (!d) return [];
  return phones.includes(d) ? [d] : [];
}

// Send ONE bulk message through a Baileys socket (2026-11-21, Zaib:
// a campaign may carry a picture, video or voice note, with the text).
// Image/video go WITH the message as their caption; audio has no
// caption on WhatsApp, so the voice note goes first and the text
// follows as its own message. A missing file falls back to text only —
// the message still goes out. `sock` is the Baileys socket (or a fake
// with sendMessage in tests).
async function sendBulkMessage(sock, jid, media, buffer, messageText) {
  const msg = String(messageText || '');
  if (!media || !buffer) { await sock.sendMessage(jid, { text: msg }); return; }
  if (media.kind === 'image') { await sock.sendMessage(jid, { image: buffer, caption: msg }); return; }
  if (media.kind === 'video') { await sock.sendMessage(jid, { video: buffer, caption: msg }); return; }
  if (media.kind === 'audio') {
    await sock.sendMessage(jid, { audio: buffer, ptt: true });
    await sock.sendMessage(jid, { text: msg });
    return;
  }
  await sock.sendMessage(jid, { text: msg });
}

module.exports = { parseNumbers, normalizeNumber, waLink, MAX_NUMBERS, sendBulkMessage, parseGap, senderCandidates, GAP_MIN_SECONDS, GAP_MAX_SECONDS };
