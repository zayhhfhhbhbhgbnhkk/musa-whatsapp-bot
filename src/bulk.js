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
  if (sf === 'all' || sf === 'auto') {
    // 'all' is the legacy round-robin value; 'auto' (2026-12-12)
    // rotates the same way for new campaigns. Same candidates.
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
async function sendBulkMessageInner(sock, jid, media, buffer, messageText) {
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

// --- LID send fallback for bulk campaigns (2026-12-11, Worker A) ---
// Cold phone-number sends 400 because the recipient is LID-migrated:
// Baileys' assertSessions fetches E2E keys for the PN and the server
// answers <error code="400" text="bad-request"/>; sending to @lid
// avoids the PN key fetch entirely (relayMessage uses
// isLid = server === 'lid'). So a bulk send:
//   1. goes straight to a KNOWN LID (business.lidToPhone) — no doomed
//      PN attempt;
//   2. on a bad-request failure, resolves the LID read-only via
//      sock.onWhatsApp(pnJid) (Baileys USync contact+LID protocols,
//      returns [{ jid, exists, lid }]) and retries ONCE via lid@lid on
//      the SAME socket — no reconnect, no new socket;
//   3. learns the LID into business.lidToPhone (persisted) so the next
//      send goes straight to the LID.
// A LID that cannot be resolved (or a LID retry that also 400s) fails
// with a PLAIN-LANGUAGE reason — the raw Baileys error stays in the
// server log line only, never in the UI string — and the number stays
// retryable (its status is 'failed', nothing consumes it).
// The two helpers below MIRROR src/whatsapp.js (isBadRequestError,
// alternateJidFor) so this module stays light and testable with fake
// sockets; server.js passes whatsapp's real helpers in opts, so
// production uses the single canonical implementations.
function isBadRequestError(e) {
  if (!e) return false;
  const code = (e.output && e.output.statusCode) || e.statusCode || e.data;
  if (code === 400) return true;
  return /bad-request/i.test(String((e && e.message) || ''));
}

function alternateJidFor(business, targetJid) {
  if (!targetJid) return null;
  const lidToPhone = (business && business.lidToPhone) || {};
  if (targetJid.endsWith('@lid')) {
    const phone = lidToPhone[targetJid.split('@')[0]];
    return phone ? phone + '@s.whatsapp.net' : null;
  }
  if (targetJid.endsWith('@s.whatsapp.net')) {
    const pn = targetJid.split('@')[0];
    for (const [lidUser, phone] of Object.entries(lidToPhone)) {
      if (String(phone) === pn) return lidUser + '@lid';
    }
  }
  return null;
}

// Plain-language failure for the campaign UI. A bad-request means
// WhatsApp refused this number (LID-migrated, no session) — the raw
// "bad-request" / Boom text means nothing to the owner and must never
// reach the UI. Any other error keeps its own message.
const LID_REFUSED_PLAIN_REASON = 'WhatsApp refused this number (no chat session — try again later)';

function plainBulkFailureReason(e) {
  if (e && e.plainReason) return String(e.plainReason);
  if (isBadRequestError(e)) return LID_REFUSED_PLAIN_REASON;
  return String((e && e.message) || e || 'Send failed');
}

function tagPlainReason(e) {
  if (e && typeof e === 'object' && !e.plainReason) e.plainReason = LID_REFUSED_PLAIN_REASON;
  return e;
}

// Resolve a PN's LID read-only via the socket's USync lookup. Returns
// the LID digits string, or null when the socket has no onWhatsApp
// (fake sockets in tests may lack it), the lookup throws, or the
// server returns no LID for this number. Never throws.
async function resolveLidViaOnWhatsApp(sock, pnJid) {
  if (!sock || typeof sock.onWhatsApp !== 'function') return null;
  let results;
  try {
    results = await sock.onWhatsApp(pnJid);
  } catch (e) {
    console.error('Bulk LID lookup via onWhatsApp failed for', pnJid, ':', (e && e.message) || e);
    return null;
  }
  const list = Array.isArray(results) ? results : (results && typeof results === 'object' ? [results] : []);
  for (const entry of list) {
    const lidRaw = entry && (entry.lid || entry.LID);
    if (!lidRaw) continue;
    const digits = String(lidRaw).replace(/\D/g, '');
    if (digits) return digits;
  }
  return null;
}

// Record a learned LID on the business record and persist it.
// opts.onLidLearned (server.js) saves via store; without it, a
// store-backed business (business.id set) is saved directly here so a
// direct caller cannot silently lose the mapping. Never throws.
async function learnLid(business, lidDigits, phoneDigits, onLidLearned) {
  if (!business || typeof business !== 'object' || !lidDigits || !phoneDigits) return;
  business.lidToPhone = business.lidToPhone || {};
  business.lidToPhone[lidDigits] = phoneDigits;
  if (typeof onLidLearned === 'function') {
    try { await onLidLearned(lidDigits, phoneDigits); } catch (e) {
      console.error('Bulk LID learn callback failed for', lidDigits, ':', (e && e.message) || e);
    }
    return;
  }
  if (business.id) {
    try { require('./store').saveBusiness(business); } catch (e) {
      console.error('Bulk LID learn: could not save business', (e && e.message) || e);
    }
  }
}

// Send ONE bulk message with the LID fallback (see the block above).
// opts (all optional): { business, onLidLearned, isBadRequestError,
// alternateJidFor }. Without opts.business there is no known-LID
// shortcut and no persistence, but a bad-request still resolves the
// LID via onWhatsApp and retries once via @lid.
// Returns { jid, viaLid, lid }: the JID actually sent to, whether it
// was a LID address, and the LID digits (or null).
async function sendBulkMessage(sock, jid, media, buffer, messageText, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const business = options.business || null;
  const isBadRequest = options.isBadRequestError || isBadRequestError;
  const altJidFor = options.alternateJidFor || alternateJidFor;
  const msg = String(messageText || '');
  const isPn = typeof jid === 'string' && jid.endsWith('@s.whatsapp.net');
  // 1. Known LID: send there first — the PN attempt is doomed, so it
  // is never made. A failure here does NOT fall back to the PN.
  if (isPn && business) {
    const alt = altJidFor(business, jid);
    if (alt) {
      try {
        await sendBulkMessageInner(sock, alt, media, buffer, msg);
        return { jid: alt, viaLid: true, lid: alt.split('@')[0] };
      } catch (e) {
        console.error('Bulk send to known LID', alt, 'failed:', (e && e.message) || e);
        if (isBadRequest(e)) tagPlainReason(e);
        throw e;
      }
    }
  }
  // 2. Normal send to the requested JID.
  try {
    await sendBulkMessageInner(sock, jid, media, buffer, msg);
    return { jid, viaLid: false, lid: null };
  } catch (e) {
    if (!isPn || !isBadRequest(e)) throw e;
    // 3. Bad-request on a cold PN: resolve the LID read-only and retry
    // ONCE via @lid on the SAME socket. The raw error is logged here
    // (and only here) — the thrown error carries the plain reason.
    console.error('Bulk send bad-request on', jid, '— resolving LID via onWhatsApp:', (e && e.message) || e);
    const lid = await resolveLidViaOnWhatsApp(sock, jid);
    if (!lid) {
      console.error('Bulk send: no LID for', jid, '— number stays failed and retryable');
      throw tagPlainReason(e);
    }
    const phoneDigits = jid.split('@')[0].replace(/\D/g, '');
    const lidJid = lid + '@lid';
    // The mapping itself is factual (the server returned it), so learn
    // it before the retry — even if the retry also fails, the next
    // send goes straight to the LID instead of repeating the doomed PN.
    await learnLid(business, lid, phoneDigits, options.onLidLearned);
    try {
      await sendBulkMessageInner(sock, lidJid, media, buffer, msg);
    } catch (e2) {
      console.error('Bulk send retry via LID', lidJid, 'failed:', (e2 && e2.message) || e2);
      throw tagPlainReason(e2);
    }
    console.log('Bulk send to', jid, 'went out via LID', lidJid);
    return { jid: lidJid, viaLid: true, lid };
  }
}

// Bulk safety (2026-12-12, Worker A): jitter the resolved gap so
// sends never land on a perfectly regular beat — ±20% around the
// base, rounded, never below 5 seconds. The floor is the same 5s
// minimum as the gap itself; a raw base below 5 (tests / a stored
// value) still paces at 5s.
function jitterGapSeconds(baseSeconds) {
  const base = Number(baseSeconds);
  if (!Number.isFinite(base) || base <= 0) return 5;
  return Math.max(5, Math.round(base * (0.8 + Math.random() * 0.4)));
}

module.exports = { parseNumbers, normalizeNumber, waLink, MAX_NUMBERS, sendBulkMessage, parseGap, senderCandidates, jitterGapSeconds, GAP_MIN_SECONDS, GAP_MAX_SECONDS, isBadRequestError, alternateJidFor, plainBulkFailureReason, resolveLidViaOnWhatsApp, LID_REFUSED_PLAIN_REASON };
