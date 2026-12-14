// WhatsApp pairing-code linking with Baileys (@whiskeysockets/baileys).
// This is the WhatsApp Web style flow Zaib asked for: the business user
// generates a pairing code on the dashboard, enters it on their phone
// (WhatsApp > Linked Devices > Link a device > Link with phone number),
// and their own WhatsApp — NOT Zaib's number — links to the platform.
// NOTE: this is the unofficial WhatsApp Web protocol. It is the only way
// to do pairing-code linking; the official Meta Cloud API has no pairing
// code. WhatsApp can log such sessions out or ban numbers that spam, so
// the bot only replies to incoming customers, never mass-messages.
// MULTI-ACCOUNT (2026-11-26, Zaib): one business can link MULTIPLE
// WhatsApp numbers. Each linked number is its own socket + its own auth
// dir + its own status. Sessions are keyed by businessId + ':' + phone
// (see sessionKey); the business record holds business.accounts[]
// [{ phone, linked, linkedAt }] with accounts[0] the primary, mirrored
// by business.phone / business.linked / business.linkedAt for backward
// compatibility. The Brain (prompt, brainSummary, learnedQA) is per
// business and SHARED by every linked number — reply generation never
// takes a phone, only the business.
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const pino = require('pino');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers, downloadMediaMessage } = require('@whiskeysockets/baileys');
const { HttpsProxyAgent } = require('https-proxy-agent');

// Some hosts (sandboxes, corporate networks) route all egress through an
// HTTP CONNECT proxy named by the standard *_proxy env vars. Baileys'
// WebSocket ignores those vars, so pass an explicit agent when one is set.
// On a normal host no proxy var exists and the socket connects directly.
const PROXY_URL = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY || '';
const proxyAgent = PROXY_URL ? new HttpsProxyAgent(PROXY_URL) : undefined;
const store = require('./store');
const ai = require('./ai');
const leads = require('./leads');
const activity = require('./activity');
const stats = require('./stats');
const conversations = require('./conversations');
const channels = require('./channels');
const voiceReply = require('./voice-reply');

const sessions = new Map(); // sessionKey(businessId, phone) -> { businessId, phone, sock, status, connected, pairingCode, pairingExpiresAt }
const histories = new Map(); // businessId:phone:customerJid -> [{role, text}]
const lastReplyByChat = new Map(); // businessId:phone:customerJid -> last reply text sent
const reconnectTimers = new Map(); // sessionKey -> timeout handle
const reconnectAttempts = new Map(); // sessionKey -> consecutive attempts
// In-flight pairing attempts: sessionKey(businessId, phone) -> { phone, startedAt }.
// A second request while one is running is refused WITHOUT contacting
// WhatsApp — without this, a double-tap (or a board + direct call at the
// same time) starts two sockets and sends TWO registrations for one user
// action, which is exactly how a fresh number gets rate-limited on its
// very first try. Keyed per NUMBER: pairing a second number while one
// is in flight for another number is a different attempt, not a double
// tap, and is allowed.
const pairingInFlight = new Map();

// --- QR code linking (2026-12-13, Zaib: Connect must offer BOTH QR
// code AND pairing code) ---
// Baileys emits a `qr` string in connection.update when a socket starts
// without a pairing code. The latest QR per business is held here, in
// memory only — QR strings are short-lived (Baileys re-emits a fresh
// one when the old one expires) so nothing is persisted to disk.
// Keyed by businessId (the GET /qr endpoint carries no phone).
// Cleared the moment the socket connects (open) or dies (close), and
// whenever a new socket starts, so a stale QR can never be shown.
const qrStore = new Map(); // businessId -> { qr, phone, updatedAt }
const QR_MAX_AGE_MS = 90 * 1000; // a QR Baileys has not refreshed in 90s is dead
function setQr(businessId, phone, qr) {
  if (!qr) return;
  qrStore.set(String(businessId), { qr: String(qr), phone: String(phone || '').replace(/\D/g, ''), updatedAt: new Date().toISOString() });
}
function clearQr(businessId) {
  qrStore.delete(String(businessId));
}
function getQr(businessId) {
  const entry = qrStore.get(String(businessId));
  if (!entry) return null;
  if (Date.now() - Date.parse(entry.updatedAt) > QR_MAX_AGE_MS) {
    qrStore.delete(String(businessId));
    return null;
  }
  return entry;
}

function clearReconnect(businessId, phone) {
  const key = sessionKey(businessId, resolveAccountPhone(businessId, phone));
  const t = reconnectTimers.get(key);
  if (t) { clearTimeout(t); reconnectTimers.delete(key); }
}

// After a successful pair, WhatsApp closes the socket with 515
// (restartRequired) and expects the companion to reconnect with the now
// REGISTERED creds to finish logging in. The previous version never
// reconnected, so a code the phone accepted could never become a linked
// session. Reconnect whenever a registered identity's socket drops for a
// non-logout reason — FOREVER, with backoff (2026-11-22, Zaib: the
// socket died silently at ~16:10 PKT, sends failed 428 "Connection
// Closed" while the board still said linked, and the old hard cap of 5
// attempts meant the bot could stay dead forever with no retry at all).
function reconnectDelayMs(attempts) {
  // 2s, 4s, 8s, 16s, then 30s forever.
  return Math.min(30000, 2000 * Math.pow(2, Math.min(Math.max(attempts - 1, 0), 4)));
}

function scheduleReconnect(businessId, phone) {
  const clean = resolveAccountPhone(businessId, phone);
  const key = sessionKey(businessId, clean);
  // Never reconnect while a pairing attempt is in flight for this
  // number: the pairing socket is the only socket that may exist, and
  // a reconnect started from a stale close event would create a second
  // socket competing with it (second registration attempt).
  if (pairingInFlight.has(key)) return;
  if (reconnectTimers.has(key)) return;
  const attempts = (reconnectAttempts.get(key) || 0) + 1;
  reconnectAttempts.set(key, attempts);
  const delayMs = reconnectDelayMs(attempts);
  console.error(`WhatsApp socket down for ${businessId} (${phone}) — reconnecting in ${delayMs / 1000}s (attempt ${attempts})`);
  const timer = setTimeout(() => {
    reconnectTimers.delete(key);
    startSocket(businessId, clean).catch((e) => console.error('reconnect failed', e));
  }, delayMs);
  reconnectTimers.set(key, timer);
}

// The socket died WITHOUT a connection.update 'close' event (2026-11-22:
// sends failed 428 while session.connected stayed true, so no close
// handler ever ran and no reconnect was ever scheduled). Mark it dead
// and start a FRESH reconnect cycle (attempts reset, so the first retry
// comes in 2s, not after a stale backoff).
function markSocketDead(businessId, phone) {
  const clean = resolveAccountPhone(businessId, phone);
  const key = sessionKey(businessId, clean);
  const session = sessions.get(key);
  if (session) {
    session.connected = false;
    sessions.set(key, session);
  }
  reconnectAttempts.delete(key);
  scheduleReconnect(businessId, clean);
  // The close event may never fire for a silently dead socket (see
  // checkSocketLiveness) — record the death here so the activity page
  // shows WHY the number stopped answering.
  activity.recordActivity(businessId, { type: 'disconnect', detail: 'socket silently dead (ws not open)', phone: clean || null });
}

// Is this send error a DEAD socket (reconnect) or a live socket that
// rejected one send (retry in place, never reconnect)? Only a dead
// socket may trigger markSocketDead/scheduleReconnect — a reconnect
// on a live socket creates a SECOND live socket for the same number
// and WhatsApp closes them with 440 (connection replaced) in turn
// (live incident 2026-12-10 12:20:55 PKT: a "bad-request" send
// failure was treated as a dead socket and the number flapped
// every 2–3s for 9 minutes). Dead = Boom 428 (DisconnectReason.
// connectionClosed) or a message saying the connection closed /
// terminated / was lost. Everything else — bad-request (400), rate
// limits, an invalid jid, a timeout — is a per-send failure on a
// live socket and must never schedule a reconnect.
// A "bad-request" send failure (2026-12-11 08:07:35 PKT, Gondal):
// Baileys throws Boom('bad-request', {data: 400}) when WhatsApp's
// server answers a session fetch with <error code="400"
// text="bad-request"/> (assertNodeErrorFree in
// parseAndInjectE2ESessions). It is a per-send, per-address failure,
// NOT a dead socket — retrying the same address is futile, and it
// must never schedule a reconnect (see isConnectionDeadError).
function isBadRequestError(e) {
  if (!e) return false;
  const code = (e.output && e.output.statusCode) || e.statusCode || e.data;
  if (code === 400) return true;
  return /bad-request/i.test(String((e && e.message) || ''));
}

// A Baileys send/retry error: the server answered a session fetch
// with 400 bad-request (see isBadRequestError), or the socket died
// mid-send (428 / Connection Closed). These surface as UNHANDLED
// rejections from Baileys' own fire-and-forget retry path
// (messages-recv sendRetryRequest -> requestPlaceholderResend ->
// relayMessage -> assertSessions) — live incident 2026-12-10
// 22:01:25 PKT killed the whole process that way. They must never
// crash the bot again (see the unhandledRejection guard in
// server.js); anything else still fails loud.
function isBaileysSendRetryError(e) {
  if (!e) return false;
  if (isBadRequestError(e)) return true;
  return isConnectionDeadError(e);
}

function isConnectionDeadError(e) {
  if (!e) return false;
  const code = (e.output && e.output.statusCode) || e.statusCode;
  if (code === 428 || code === DisconnectReason.connectionClosed) return true;
  const msg = String((e && e.message) || '');
  return /connection (closed|terminated|lost)/i.test(msg);
}

// Wait until the socket is live again (a reconnect's 'open'), or the
// timeout runs out. Used to retry a customer reply after a dead socket.
async function waitForLiveSocket(businessId, phone, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 25000);
  while (Date.now() < deadline) {
    if (isLiveLinked(businessId, phone)) return true;
    await sleep(500);
  }
  return isLiveLinked(businessId, phone);
}

// Silent-death watchdog (2026-11-22, Zaib): the ONLY thing that used
// to notice a dead socket was a connection.update 'close' event — and
// on 2026-11-22 the socket died without one ever firing, so the board
// kept saying linked while every reply failed. Every 20s, check every
// session that claims to be live: if its WebSocket is not open, the
// socket is dead — mark it and reconnect. One interval for the whole
// process; sessions that are gone (disconnected) are simply skipped.
let socketWatchdog = null;
function checkSocketLiveness() {
  for (const [key, session] of sessions) {
    if (!session || !session.sock || session.connected !== true) continue;
    let open = false;
    try { open = session.sock.ws && session.sock.ws.isOpen === true; } catch (_) { open = false; }
    if (!open) {
      console.error(`WhatsApp socket for ${key} is silently dead (ws not open while connected=true) — reconnecting`);
      markSocketDead(session.businessId, session.phone);
    }
  }
}
function startSocketWatchdog() {
  if (socketWatchdog) return;
  socketWatchdog = setInterval(checkSocketLiveness, 20000);
  if (socketWatchdog.unref) socketWatchdog.unref();
}

// --- Bad MAC session reset (2026-11-22) ---
// A customer's Signal session can wedge — every message from them then
// fails with "Bad MAC" and Baileys retries forever (47 failures every
// ~5s, 23:11 PKT 2026-11-22, still running; same storm twice before:
// 22:22-22:28 and 22:45-22:51). It happens when the bot's identity
// changes under a customer (re-link to a brand-new number): the phone
// keeps encrypting to the old session and our side keeps failing the
// MAC check. The deadlock breaks only when OUR stored session for that
// sender is deleted — the sender's next retry then establishes a fresh
// session (standard Signal recovery) instead of re-using the wedged one.
// The hook is sock.signalRepository.decryptMessage (the choke point for
// every 1:1 decrypt; verified in the installed lib): on a Bad MAC error
// we delete the sender's session (once per sender per 5 min) and rethrow
// so Baileys' normal retry flow continues. The CIPHERTEXT stub never
// reaches handleIncoming (it returns early on !msg.message, line ~844),
// so the reset CANNOT live there — it must live on the decrypt path.
// Session files are `session-<user>.<device>.json` in the auth dir and
// keys.set with a null value DELETES the file (verified in
// use-multi-file-auth-state.js: `value ? writeData : removeData`).
const SESSION_RESET_MIN_GAP_MS = 5 * 60 * 1000;
const lastSessionReset = new Map(); // sender user digits -> timestamp ms

function sessionIdForJid(jid) {
  const m = String(jid || '').match(/^(\d+)(?::(\d+))?@/);
  if (!m) return null;
  return m[1] + '.' + (m[2] || '0');
}

async function resetBrokenSession(businessId, sock, jid) {
  try {
    if (!sock || !sock.authState || !sock.authState.keys) return false;
    const sessionId = sessionIdForJid(jid);
    if (!sessionId) return false;
    const user = sessionId.split('.')[0];
    const now = Date.now();
    if (now - (lastSessionReset.get(user) || 0) < SESSION_RESET_MIN_GAP_MS) return false;
    lastSessionReset.set(user, now);
    await sock.authState.keys.set({ session: { [sessionId]: null } });
    console.log('Reset broken Signal session for', user, '(Bad MAC) — sender will re-key on next retry');
    activity.recordActivity(businessId, { type: 'session-reset', user });
    return true;
  } catch (e) {
    console.error('Failed to reset broken Signal session for', String(jid || ''), e && e.message);
    return false;
  }
}

function wrapDecryptForSessionReset(businessId, sock) {
  if (!sock || !sock.signalRepository || typeof sock.signalRepository.decryptMessage !== 'function') return;
  if (sock.signalRepository.__sessionResetWrapped) return;
  const origDecrypt = sock.signalRepository.decryptMessage.bind(sock.signalRepository);
  sock.signalRepository.decryptMessage = async (opts) => {
    try {
      return await origDecrypt(opts);
    } catch (err) {
      // A broken session must trigger the reset. NOTE (2026-12-06, root
      // cause of the 00:18–00:26 PKT storm): libsignal's
      // SessionCipher.decryptWithSessions SWALLOWS the per-session Bad MAC
      // error (it only console.errors it) and rethrows a GENERIC
      // SessionError("No matching sessions found for message") — verified
      // in installed node_modules/libsignal/src/session_cipher.js. The old
      // /bad mac/i-only match NEVER saw that message, so the reset never
      // fired (zero "Reset broken Signal session" lines in Railway logs
      // 00:29 PKT 6 Dec) and the storm ran forever. Match the generic
      // error too: it only occurs when sessions exist but none can
      // decrypt, i.e. the stored session is stale/broken — exactly the
      // reset case. ("No sessions available" is a different error and is
      // NOT matched: nothing to delete, the sender pre-keys on retry.)
      const msg = (err && err.message) || '';
      if (/bad mac/i.test(msg) || /no matching sessions found/i.test(msg)) {
        // Fire-and-forget: the decrypt already failed; the reset only
        // unblocks the sender's NEXT retry, so never hold up this throw.
        const sessionId = sessionIdForJid(opts && opts.jid);
        activity.recordActivity(businessId, { type: 'badmac', user: sessionId ? sessionId.split('.')[0] : '' });
        resetBrokenSession(businessId, sock, opts && opts.jid);
      }
      throw err;
    }
  };
  sock.signalRepository.__sessionResetWrapped = true;
}

// --- Multi-account model (2026-11-26) ---
// Session key format: businessId + ':' + phone digits, e.g.
// 'musa-social-store:923106865269'. Every map in this file
// (sessions, reconnectTimers, reconnectAttempts, pairingInFlight) is
// keyed by it, so two numbers on one business never share a socket,
// a timer, a backoff counter, or an in-flight guard.
function sessionKey(businessId, phone) {
  return String(businessId) + ':' + String(phone || '').replace(/\D/g, '');
}

// Normalize the accounts list on a business record, in place.
// Legacy single-number businesses have no accounts[] — one entry is
// built from business.phone / business.linked / business.linkedAt, so
// the old behaviour (business.phone is the primary) keeps working.
// Returns the array. Callers that mutate the business save it, as
// they already do after any other change.
function ensureAccounts(business) {
  if (!business || typeof business !== 'object') return [];
  if (!Array.isArray(business.accounts)) business.accounts = [];
  // Legacy / claim-only records have a stored phone but no accounts
  // yet: one entry is built from business.phone / business.linked /
  // business.linkedAt, so the old behaviour (business.phone is the
  // primary) keeps working. A business with no stored phone has no
  // accounts at all.
  if (business.accounts.length === 0 && business.phone) {
    business.accounts.push({
      phone: String(business.phone).replace(/\D/g, ''),
      linked: business.linked === true,
      linkedAt: business.linkedAt || null,
    });
  }
  const seen = new Set();
  business.accounts = business.accounts
    .filter((a) => a && a.phone)
    .map((a) => {
      return { ...a, phone: String(a.phone).replace(/\D/g, ''), linked: a.linked === true, linkedAt: a.linkedAt || null };
    })
    .filter((a) => { if (!a.phone || seen.has(a.phone)) return false; seen.add(a.phone); return true; });
  return business.accounts;
}

// The GLOBAL do-not-reply list (2026-12-11, Zaib — supersedes the
// per-account lists): one shared list for the whole business, stored
// on business.doNotReply. Returns the canonical digit strings as a
// Set, normalizing defensively (local 03... -> 92...) so an entry
// stored by any older path still matches.
function globalDoNotReply(business) {
  const toDigits = (v) => {
    let d = String(v || '').replace(/\D/g, '');
    if (d.length === 11 && d.startsWith('03')) d = '92' + d.slice(1);
    else if (d.length === 10 && d.startsWith('3')) d = '92' + d;
    return d;
  };
  return new Set((Array.isArray(business && business.doNotReply) ? business.doNotReply : []).map(toDigits).filter(Boolean));
}

function accountFor(business, phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (!clean) return null;
  return ensureAccounts(business).find((a) => a.phone === clean) || null;
}

// The primary (first) account's phone — what business.phone mirrors.
// Falls back to business.phone itself for a record that has no
// accounts at all (e.g. a brand-new business that never paired).
function primaryPhone(business) {
  const accounts = ensureAccounts(business);
  if (accounts.length) return accounts[0].phone;
  return business && business.phone ? String(business.phone).replace(/\D/g, '') : '';
}

// Add an account entry for a phone, or return the existing one.
// The FIRST account becomes the primary: business.phone is set to it
// (and only then). A second account NEVER overwrites business.phone.
function ensureAccount(business, phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (!clean) return null;
  const accounts = ensureAccounts(business);
  let entry = accounts.find((a) => a.phone === clean);
  if (!entry) {
    entry = { phone: clean, linked: false, linkedAt: null };
    accounts.push(entry);
    if (accounts.length === 1 && !business.phone) business.phone = clean;
  }
  return entry;
}

// business.phone / business.linked / business.linkedAt always mirror
// accounts[0]. A business with no accounts keeps its stored values.
function syncPrimaryLinkFields(business) {
  const accounts = ensureAccounts(business);
  if (!accounts.length) return;
  const p = accounts[0];
  if (p.phone) business.phone = p.phone;
  business.linked = p.linked === true;
  business.linkedAt = p.linked === true ? (p.linkedAt || business.linkedAt || null) : null;
}

// Mark one account linked / unlinked (in memory only — the caller
// saves the business). The legacy single-number fields mirror the
// PRIMARY account only, so old clients reading business.phone /
// business.linked keep seeing the primary number's state.
function setAccountLinked(business, phone, linked) {
  const clean = String(phone || '').replace(/\D/g, '');
  const entry = accountFor(business, clean) || (linked ? ensureAccount(business, clean) : null);
  if (entry) {
    entry.linked = linked === true;
    entry.linkedAt = linked === true ? new Date().toISOString() : null;
  }
  syncPrimaryLinkFields(business);
  return entry;
}

// Resolve which phone a call without an explicit phone means: the
// primary account's number. Reads without creating (listBusinesses
// never mints a record, unlike getBusiness), so a lookup for an
// unknown business stays a miss instead of creating an empty one.
function resolveAccountPhone(businessId, phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (clean) return clean;
  try {
    const b = store.listBusinesses().find((x) => x && x.id === businessId);
    return b ? primaryPhone(b) : '';
  } catch (_) { return ''; }
}

// One auth dir per ACCOUNT: data/auth/<businessId>/<phone>/ .
// The old layout was one dir per business, data/auth/<businessId>/ —
// resolveAuthDir() migrates it (see below) when the phone is the
// primary, so an existing identity keeps working; a second account
// never touches the first account's dir.
function authDir(businessId, phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (clean) return path.join(store.DATA_DIR, 'auth', String(businessId), clean);
  return path.join(store.DATA_DIR, 'auth', String(businessId));
}

// The dir a socket for (businessId, phone) must actually use. Migrates
// a legacy flat auth dir into the per-account dir when it belongs to
// the primary phone — moving the FILES (renaming the dir into its own
// subdirectory would fail). Never throws; on any failure it falls
// back to the per-account dir so the socket can still start.
function resolveAuthDir(businessId, phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  const dir = authDir(businessId, clean);
  try {
    if (!clean) return dir;
    if (fs.existsSync(path.join(dir, 'creds.json'))) return dir;
    const legacy = authDir(businessId);
    if (!fs.existsSync(path.join(legacy, 'creds.json'))) return dir;
    let isPrimary = false;
    try { isPrimary = primaryPhone(store.getBusiness(businessId)) === clean; } catch (_) {}
    if (!isPrimary) return dir;
    fs.mkdirSync(dir, { recursive: true });
    for (const entry of fs.readdirSync(legacy)) {
      const from = path.join(legacy, entry);
      // Only top-level FILES move — a subdirectory here is another
      // account's per-account dir (the flat dir is their parent) and
      // must stay exactly where it is.
      let isFile = false;
      try { isFile = fs.statSync(from).isFile(); } catch (_) {}
      if (!isFile) continue;
      const to = path.join(dir, entry);
      if (fs.existsSync(to)) continue;
      fs.renameSync(from, to);
    }
    try { fs.rmdirSync(legacy); } catch (_) {}
    console.log('Migrated legacy WhatsApp auth dir for', businessId, 'to per-account dir', clean);
    return dir;
  } catch (_) {
    return dir;
  }
}

// Wipe ONLY one account's auth dir. A primary account may also still
// have the legacy flat dir — wipe ONLY its top-level files, never the
// dir itself: the flat dir is the PARENT of the per-account dirs, so a
// recursive wipe of it would destroy every other account's auth too.
// Another account's dir is never touched.
function wipeAccountAuthDir(businessId, phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  try { fs.rmSync(authDir(businessId, clean), { recursive: true, force: true }); } catch (_) {}
  if (clean) {
    try {
      if (primaryPhone(store.getBusiness(businessId)) === clean) {
        const legacy = authDir(businessId);
        try {
          for (const entry of fs.readdirSync(legacy)) {
            const p = path.join(legacy, entry);
            try { if (fs.statSync(p).isFile()) fs.unlinkSync(p); } catch (_) {}
          }
          try { fs.rmdirSync(legacy); } catch (_) {} // only if now empty
        } catch (_) {}
      }
    } catch (_) {}
  }
}

// Record a logout on the business record (2026-11-26): WHEN and WHY a
// link died, plus which number and a re-link hint for the admin. The
// admin overview surfaces it per business. Never throws — this path
// runs inside the connection close handler and must never break it.
// The loggedOut WIPE itself is unchanged (see attachHandlers): a
// revoked identity is dead and wiping it is correct; this only
// RECORDS the death. Verified case: 26 Nov 13:47, code 408 then 401 —
// WhatsApp revoked the session; only a fresh pairing code revives it.
function recordLogout(business, phone, code, reason) {
  try {
    if (!business || typeof business !== 'object') return null;
    const entry = {
      at: new Date().toISOString(),
      code: typeof code === 'number' ? code : null,
      reason: reason || 'loggedOut',
      phone: String(phone || '').replace(/\D/g, '') || (business.phone ? String(business.phone).replace(/\D/g, '') : ''),
      hint: 'WhatsApp revoked this session — only a fresh pairing code can link this number again. Open the Connect page, tap "Get pairing code" and enter the new code on the phone within 60 seconds.',
    };
    business.lastLogout = entry;
    return entry;
  } catch (_) {
    return null;
  }
}

// Live per-account status for the board / admin overview: one entry
// per STORED-LINKED account only (2026-12-10, Part 2 permanent
// remove). A stored-unlinked account — e.g. mid-pairing, or a number
// that was disconnected — never shows here, so a removed or
// never-linked number cannot linger in the list. Each listed entry
// still carries its OWN live truth via isLiveLinked: a stored-linked
// account whose socket is dead still shows, with whatsappStatus
// 'disconnected', because the server auto-reconnects it. A mid-pairing
// account's code still shows via the top-level pairingCode fields on
// /status, which this filter does not touch.
function accountStatus(business, phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  const entry = accountFor(business, clean);
  const session = getSession(business && business.id, clean);
  const linked = isLiveLinked(business && business.id, clean);
  const liveStatus = linked ? 'linked' : (session.status === 'linked' ? 'disconnected' : (session.status || 'not-linked'));
  return {
    phone: clean,
    linked,
    whatsappStatus: liveStatus,
    linkedAt: (entry && entry.linkedAt) || null,
    pairingCode: session.pairingCode || null,
    pairingExpiresAt: session.pairingExpiresAt || null,
  };
}

function accountsStatus(business) {
  // Stored-linked accounts only (see accountStatus above): a
  // stored-unlinked account never appears in /status or the admin
  // overview, and a permanently removed account is gone from
  // accounts[] entirely, so it can never show again.
  return ensureAccounts(business).filter((a) => a.linked === true).map((a) => accountStatus(business, a.phone));
}

// Accounts worth restoring on boot: flagged linked AND holding
// registered creds in their own auth dir. Unregistered / unlinked
// accounts are skipped (nothing to reconnect with).
function restorableAccounts(business) {
  if (!business || !business.id) return [];
  return ensureAccounts(business).filter((a) => a && a.phone && a.linked === true && isRegistered(business.id, a.phone));
}

function isRegistered(businessId, phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(authDir(businessId, clean), 'creds.json'), 'utf8'));
    if (creds.registered === true) return true;
  } catch (_) {}
  // Legacy flat layout (primary account, not yet migrated): the creds
  // live directly under data/auth/<businessId>/ .
  if (clean) {
    try {
      if (primaryPhone(store.getBusiness(businessId)) === clean) {
        const creds = JSON.parse(fs.readFileSync(path.join(authDir(businessId), 'creds.json'), 'utf8'));
        return creds.registered === true;
      }
    } catch (_) {}
  }
  return false;
}

// --- Pairing round 3 (2026-11-20): never show a code WhatsApp rejected ---
// Baileys' requestPairingCode() is fire-and-forget: it generates the code
// locally, sends the link_code_companion_reg registration IQ with a plain
// sendNode, and returns the code WITHOUT waiting for WhatsApp's answer
// (verified in the installed lib/Socket/socket.js). WhatsApp's answer
// arrives as a bare <iq> frame on the socket. With trace logging the live
// answers seen for this business's number were:
//   - type='result' WITH a link_code_pairing_ref  -> code registered, the
//     phone can link with it;
//   - type='error' code='400' (round 1, custom browser tuple) and
//     type='error' code='429' text='rate-overlimit' (round 3) -> the code
//     was NEVER registered, yet Baileys still returned it and the board
//     displayed it, so the phone answered "Couldn't link device".
// The 429 is WhatsApp's pairing rate limit: it builds up when codes are
// requested again and again in a short time (the user retried many times
// BECAUSE earlier codes were dead, and each retry — including test
// requests — made the limit worse). Two defences, both below:
//   1. VERDICT: watch the socket's raw frames (sock.ws emits 'frame' for
//      every decoded node — see Baileys' onMessageReceived) and only hand
//      the code to the board when WhatsApp's result IQ carrying a
//      link_code_pairing_ref has actually arrived. A rejection or an
//      unconfirmed code is torn down and reported honestly, never shown.
//   2. ATTEMPT GUARD: persisted on the business record — a 60-second
//      minimum gap between code requests (a new request cancels the
//      previous code anyway, so a faster retry can only burn attempts),
//      and after a 429 an escalating lockout (1h, 4h, 16h, max 24h)
//      during which the server refuses to contact WhatsApp at all, so
//      neither the board nor repeated taps can extend the limit.
function pairingVerdictFromFrame(frame) {
  if (!frame || frame.tag !== 'iq' || !Array.isArray(frame.content)) return null;
  const type = frame.attrs && frame.attrs.type;
  if (type === 'result') {
    for (const child of frame.content) {
      if (child && child.tag === 'link_code_companion_reg' && Array.isArray(child.content)) {
        if (child.content.some((c) => c && c.tag === 'link_code_pairing_ref')) {
          return { state: 'registered' };
        }
      }
    }
    return null;
  }
  if (type === 'error') {
    const errNode = frame.content.find((c) => c && c.tag === 'error');
    if (!errNode) return null;
    return {
      state: 'rejected',
      code: String((errNode.attrs && errNode.attrs.code) || ''),
      text: String((errNode.attrs && errNode.attrs.text) || ''),
    };
  }
  return null;
}

function watchPairingVerdict(sock, timeoutMs) {
  return new Promise((resolve) => {
    if (!sock.ws || typeof sock.ws.on !== 'function') {
      resolve({ state: 'unwatched' });
      return;
    }
    const timer = setTimeout(() => { cleanup(); resolve({ state: 'timeout' }); }, timeoutMs);
    const onFrame = (frame) => {
      const verdict = pairingVerdictFromFrame(frame);
      if (verdict) { cleanup(); resolve(verdict); }
    };
    const cleanup = () => {
      clearTimeout(timer);
      try { sock.ws.off('frame', onFrame); } catch (_) {}
    };
    sock.ws.on('frame', onFrame);
  });
}

// --- Pairing state is PER PHONE, not per business (round 4, 2026-11-20) ---
// The old code kept one pairingBlockedUntil / pairingRateLimitStrikes /
// lastPairingAttemptAt on the business record. That meant a rate limit
// earned by number A blocked a completely fresh number B on the same
// business, and switching numbers carried A's lockout with it — the exact
// "this problem on any number" Zaib reported. WhatsApp's limit is per
// phone number, so the guard must be too: business.pairingLimits[phone]
// = { blockedUntil, strikes, lastAttemptAt }. The old flat fields are
// kept in sync as a mirror of the CURRENT phone's state for backward
// compatibility with anything that read them.
function pairingState(business, phone) {
  business.pairingLimits = business.pairingLimits && typeof business.pairingLimits === 'object' ? business.pairingLimits : {};
  if (business.phone && !business.pairingLimits[business.phone]
    && (business.pairingBlockedUntil || business.lastPairingAttemptAt || business.pairingRateLimitStrikes)) {
    business.pairingLimits[business.phone] = {
      blockedUntil: business.pairingBlockedUntil || null,
      strikes: business.pairingRateLimitStrikes || 0,
      lastAttemptAt: business.lastPairingAttemptAt || null,
    };
  }
  if (!business.pairingLimits[phone]) {
    business.pairingLimits[phone] = { blockedUntil: null, strikes: 0, lastAttemptAt: null };
  }
  return business.pairingLimits[phone];
}

function syncLegacyPairingFields(business, phone) {
  const s = pairingState(business, phone);
  business.pairingBlockedUntil = s.blockedUntil;
  business.pairingRateLimitStrikes = s.strikes;
  business.lastPairingAttemptAt = s.lastAttemptAt;
}

function pairingBlockedError(business, phone) {
  const until = pairingState(business, phone).blockedUntil ? Date.parse(pairingState(business, phone).blockedUntil) : 0;
  if (!until || until <= Date.now()) return null;
  const mins = Math.ceil((until - Date.now()) / 60000);
  const wait = mins >= 120 ? `about ${Math.round(mins / 60)} more hours` : `about ${mins} more minutes`;
  const err = new Error(
    `WhatsApp has temporarily limited pairing for this number because too many codes were requested in a short time. ` +
    `No new code can work until the limit lifts — please wait ${wait} without requesting any code, then request ONE code and enter it on your phone within 60 seconds. ` +
    `Requesting codes again and again only makes WhatsApp extend the limit.`,
  );
  err.status = 429;
  err.code = 'PAIRING_RATE_LIMITED';
  return err;
}

function pairingGapError(business, phone) {
  const last = pairingState(business, phone).lastAttemptAt;
  if (!last) return null;
  const gapMs = Date.now() - Date.parse(last);
  if (!(gapMs >= 0) || gapMs >= 60000) return null;
  const waitS = Math.ceil((60000 - gapMs) / 1000);
  const err = new Error(
    `A pairing code was requested less than a minute ago. Asking again right away cancels the previous code and makes WhatsApp limit this number. ` +
    `Please wait ${waitS} seconds, then request one code and enter it within 60 seconds.`,
  );
  err.status = 429;
  err.code = 'PAIRING_TOO_SOON';
  return err;
}

// End the previous socket for THIS number before a new session entry
// replaces it (2026-12-10, live incident 12:20:55 PKT): startSocket
// used to only REPLACE the sessions entry and never end the old
// socket, so a reconnect left TWO live sockets for one number —
// WhatsApp closed them with 440 (connection replaced) in turn, the
// close handler reconnected, and the number flapped every 2–3s for
// 9 minutes until a restart cleared it. The pairing path already
// ends a stale socket this way (its connection.update listeners are
// removed first so its close event cannot schedule a reconnect or
// clear the new attempt's state); startSocket now uses this same
// shared helper. Returns true when a previous socket was ended.
// Only this number's socket is ever touched.
function endPreviousSocket(businessId, phone) {
  const key = sessionKey(businessId, resolveAccountPhone(businessId, phone));
  const previous = sessions.get(key);
  if (!previous || !previous.sock) return false;
  try { previous.sock.ev.removeAllListeners('connection.update'); } catch (_) {}
  try { previous.sock.end(undefined); } catch (_) {}
  sessions.delete(key);
  return true;
}

async function startSocket(businessId, phone) {
  // A new socket invalidates any QR the previous socket emitted.
  clearQr(businessId);
  const clean = String(phone || '').replace(/\D/g, '');
  const { state, saveCreds } = await useMultiFileAuthState(resolveAuthDir(businessId, clean));
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    // The companion identity MUST be a standard Baileys browser preset.
    // Verified live 2026-11-20 with trace logging: with the custom tuple
    // ['Musa Bot Platform', 'Chrome', '1.0'], WhatsApp's server answered
    // the link_code_companion_reg registration with
    // <error code='400' text='bad-request'/> — it never registered the
    // code, yet Baileys still returned one (its requestPairingCode uses a
    // fire-and-forget sendNode and never checks the result), so the board
    // showed codes the phone then rejected with "Couldn't link device"
    // (user-hit codes JB4Y-87S2 and GE87-8EZJ). With Browsers.ubuntu(
    // 'Chrome') the identical flow returns type='result' WITH a
    // link_code_pairing_ref — the code is genuinely registered.
    browser: Browsers.ubuntu('Chrome'),
    ...(proxyAgent ? { agent: proxyAgent } : {}),
  });
  sock.ev.on('creds.update', saveCreds);
  wrapDecryptForSessionReset(businessId, sock);
  const key = sessionKey(businessId, clean);
  const prev = sessions.get(key);
  // End the previous socket for THIS number BEFORE the new session
  // entry replaces it (2026-12-10, live incident 12:20:55 PKT — see
  // endPreviousSocket). The old code only replaced the entry, so a
  // reconnect left two live sockets for one number and WhatsApp
  // 440'd them in turn. `prev` was captured above, so its stored
  // status/code survive the replacement.
  endPreviousSocket(businessId, clean);
  sessions.set(key, {
    businessId,
    phone: clean,
    sock,
    status: prev && prev.status === 'linked' ? 'linked' : 'connecting',
    // `connected` is the ONLY live truth: it is set ONLY by a real
    // connection 'open' event and cleared on every 'close'. session.status
    // alone cannot prove the socket is alive — after a dead socket it
    // keeps saying 'linked' until a reconnect replaces the session, and
    // business.linked survives server restarts entirely. See isLiveLinked.
    connected: false,
    pairingCode: prev ? prev.pairingCode : null,
    pairingExpiresAt: prev ? prev.pairingExpiresAt : null,
  });
  attachHandlers(businessId, clean, sock);
  startSocketWatchdog();
  return sock;
}

function getSession(businessId, phone) {
  const key = sessionKey(businessId, resolveAccountPhone(businessId, phone));
  const s = sessions.get(key);
  if (!s) return { sock: null, status: 'not-linked', connected: false, pairingCode: null, pairingExpiresAt: null, phone: resolveAccountPhone(businessId, phone) };
  // An expired code is a dead code: clear it so status can never report a
  // code the phone would reject for the wrong reason.
  if (s.status !== 'linked' && s.pairingExpiresAt && Date.parse(s.pairingExpiresAt) <= Date.now()) {
    s.pairingCode = null;
    s.pairingExpiresAt = null;
    if (s.status === 'waiting-pairing') s.status = 'not-linked';
  }
  return s;
}

async function requestPairingCode(businessId, phoneNumber) {
  // phoneNumber: digits only, e.g. 923106865269 — the BUSINESS's own number.
  // REAL code only: this calls Baileys sock.requestPairingCode(). If that
  // call fails, the error is thrown and the server shows NO code at all.
  const clean = String(phoneNumber || '').replace(/\D/g, '');
  if (!clean || clean.length < 10 || clean.length > 15) throw new Error('phone number must be 10-15 digits');
  const business = store.getBusiness(businessId);
  // Refuse ONLY on a LIVE link. The stored flag survives restarts and a
  // failed disconnect, so it can say "linked" while no session exists —
  // refusing on it made re-linking impossible (Zaib hit this 2026-11-21:
  // NOT LINKED on screen, yet "already linked" on every Get pairing
  // code tap, for a new number AND the old one). A stale flag is cleared
  // here and the code is generated normally. (isLiveLinked is a hoisted
  // function declaration, defined further down this file.)
  if (isLiveLinked(businessId, clean)) {
    const err = new Error('WhatsApp number ' + clean + ' is already linked for this business. Disconnect that number first to link a different number.');
    err.status = 409;
    throw err;
  }
  // A stale flag for THIS number is cleared here and the code is
  // generated normally (same reasoning as before, per number now).
  // Another number's flag is never touched — pairing a second number
  // while the first is linked must work.
  const existingAccount = accountFor(business, clean);
  if (existingAccount && existingAccount.linked === true) {
    setAccountLinked(business, clean, false);
    store.saveBusiness(business);
  }
  // Attempt guard: refuse BEFORE contacting WhatsApp when THIS number is
  // inside a rate-limit lockout or a code was just requested for THIS
  // number. These refusals cost nothing with WhatsApp — that is their
  // point. A different number is NOT blocked by this number's lockout.
  const blockedErr = pairingBlockedError(business, clean);
  if (blockedErr) throw blockedErr;
  const gapErr = pairingGapError(business, clean);
  if (gapErr) throw gapErr;
  // In-flight guard: one pairing attempt at a time per business. A second
  // request (double-tap, board + direct call) while one is running is
  // refused without contacting WhatsApp — otherwise two sockets send two
  // registrations for one user action and a fresh number is rate-limited
  // on its first try. The guard is cleared in the finally below, on every
  // exit path, so it can never stick.
  if (pairingInFlight.has(sessionKey(businessId, clean))) {
    const err = new Error('A pairing code is already being requested — please wait for it to appear instead of requesting another one. Requesting again cancels the code and makes WhatsApp limit this number.');
    err.status = 409;
    err.code = 'PAIRING_IN_PROGRESS';
    throw err;
  }
  pairingInFlight.set(sessionKey(businessId, clean), { phone: clean, startedAt: Date.now() });
  try {
  // Register THIS number as an account of the business. The first
  // account becomes the primary (business.phone); a second number
  // NEVER overwrites the primary — the old code replaced
  // business.phone here, which is exactly how the stored phone ended
  // up differing from the last connected number (verified 26 Nov:
  // stored 923438220191, last connected 923247353408). The old
  // number's lockout stays recorded under the OLD number only.
  ensureAccount(business, clean);
  syncLegacyPairingFields(business, clean);
  store.saveBusiness(business);

  // End any stale socket for THIS number from an earlier attempt so it
  // cannot fight this one (shared helper — same pattern startSocket
  // uses: its connection.update listeners are removed first so its
  // close event cannot schedule a reconnect or clear the new
  // attempt's state). Another number's socket is never touched.
  clearReconnect(businessId, clean);
  reconnectAttempts.delete(sessionKey(businessId, clean));
  endPreviousSocket(businessId, clean);

  // Start EVERY pairing attempt from a clean identity for THIS number
  // only — wipe ONLY this number's auth dir, never another account's
  // (see wipeAccountAuthDir). The business is guaranteed not-linked
  // for this number here (checked above), so any stored auth state
  // for it is leftover from an earlier attempt and holds nothing
  // worth keeping:
  // - an UNREGISTERED leftover makes WhatsApp kill every new connection
  //   with 428 "Connection Terminated" before any code is issued
  //   (verified live: fresh identity returns a code in ~1.2s, stale
  //   identity dies in <1s);
  // - a REGISTERED-but-not-linked leftover is worse: its pairing reached
  //   companion_finish on a phone, then the session was logged out
  //   (user-hit 2026-11-20: creds.json registered:true, me=923247353408,
  //   status logged-out). Reusing it makes WhatsApp answer the login
  //   with CB:failure 401, which Baileys surfaces as a Boom
  //   "Connection Failure" — the exact red error the board showed under
  //   the phone field — and no code can ever be issued from it again.
  // The previous version only wiped UNREGISTERED leftovers, which is
  // why the failure became permanent. Wipe unconditionally — this
  // number's dir only.
  wipeAccountAuthDir(businessId, clean);

  const sock = await startSocket(businessId, clean);

  // IMPORTANT: requestPairingCode must only be called once the socket has
  // signalled it is ready (first connection.update carrying a QR, or an
  // open connection). Called immediately, Baileys throws "Connection
  // Closed" because the WebSocket handshake has not finished — verified
  // live: immediate call failed in 0.5s, the same call after the QR event
  // returned a real code from WhatsApp in ~1.2s.
  const outcome = await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('WhatsApp did not get ready in time — please try again.'));
      }
    }, 30000);
    const onUpdate = async (update) => {
      if (settled) return;
      if (update.qr || update.connection === 'open') {
        settled = true;
        clearTimeout(timer);
        sock.ev.off('connection.update', onUpdate);
        try {
          // Attach the verdict watcher BEFORE the registration IQ goes
          // out — WhatsApp's answer can arrive ~100ms after the send.
          const verdictPromise = watchPairingVerdict(sock, 8000);
          // Record the attempt BEFORE the registration is sent, so the
          // 60-second gap guard covers the whole in-flight window (the
          // old code only recorded it after the verdict, leaving the
          // window open for a duplicate request).
          pairingState(business, clean).lastAttemptAt = new Date().toISOString();
          syncLegacyPairingFields(business, clean);
          store.saveBusiness(business);
          const issued = await sock.requestPairingCode(clean);
          const verdict = await verdictPromise;
          resolve({ code: issued, verdict });
        } catch (e) {
          reject(e);
        }
      } else if (update.connection === 'close') {
        settled = true;
        clearTimeout(timer);
        sock.ev.off('connection.update', onUpdate);
        const err = update.lastDisconnect && update.lastDisconnect.error;
        const statusCode = err && err.output ? err.output.statusCode : undefined;
        if (statusCode === DisconnectReason.loggedOut) {
          reject(new Error('WhatsApp rejected the saved login session (logged out). The saved session has been cleared — tap "Get pairing code" again for a fresh code.'));
        } else {
          reject(new Error((err && err.message) || 'Connection closed'));
        }
      }
    };
    sock.ev.on('connection.update', onUpdate);
  });
  const { code, verdict } = outcome;
  if (!code) throw new Error('Baileys did not return a pairing code');

  // The attempt reached WhatsApp, whatever the verdict — the 60-second
  // gap was already recorded before the send above. A code is only ever
  // returned to the board when WhatsApp CONFIRMED the registration.
  if (verdict.state !== 'registered') {
    // Tear the attempt down completely — socket ended with its listeners
    // removed, session dropped, auth wiped — so no dead code or identity
    // survives for the board (or a later attempt) to trip over. Only
    // this number's state is torn down.
    clearReconnect(businessId, clean);
    try { sock.ev.removeAllListeners('connection.update'); } catch (_) {}
    try { sock.end(undefined); } catch (_) {}
    sessions.delete(sessionKey(businessId, clean));
    clearQr(businessId);
    wipeAccountAuthDir(businessId, clean);
    if (verdict.state === 'rejected' && (verdict.code === '429' || /rate|overlimit/i.test(verdict.text))) {
      // Lockout is recorded for THIS phone only — a different number is
      // unaffected and can still link first time.
      const state = pairingState(business, clean);
      state.strikes = (state.strikes || 0) + 1;
      const blockMinutes = Math.min(60 * Math.pow(4, state.strikes - 1), 24 * 60);
      state.blockedUntil = new Date(Date.now() + blockMinutes * 60000).toISOString();
      syncLegacyPairingFields(business, clean);
      store.saveBusiness(business);
      throw pairingBlockedError(business, clean);
    }
    syncLegacyPairingFields(business, clean);
    store.saveBusiness(business);
    if (verdict.state === 'rejected') {
      throw new Error(
        `WhatsApp rejected this pairing registration (error ${verdict.code || '?'}${verdict.text ? ` ${verdict.text}` : ''}), so the code was never registered and has NOT been shown. ` +
        `Wait a minute, then request one code and enter it within 60 seconds.`,
      );
    }
    throw new Error(
      'WhatsApp did not confirm this pairing code in time, so it has NOT been shown — an unconfirmed code is exactly what fails on the phone with "Couldn\'t link device". ' +
      'Wait a minute, then request one code and enter it within 60 seconds.',
    );
  }
  const state = pairingState(business, clean);
  state.strikes = 0;
  state.blockedUntil = null;
  syncLegacyPairingFields(business, clean);
  store.saveBusiness(business);
  // Baileys returns e.g. "ABCD-EFGH". Show it grouped as the user types it.
  // Pairing codes expire after ~60 seconds — the dashboard counts this down.
  sessions.set(sessionKey(businessId, clean), { businessId, phone: clean, sock, status: 'waiting-pairing', connected: false, pairingCode: code, pairingExpiresAt: new Date(Date.now() + 60000).toISOString() });
  return code;
  } finally {
    pairingInFlight.delete(sessionKey(businessId, clean));
  }
}

// --- QR-code linking (2026-12-13, Zaib) ---
// Same session restore as pairing, minus the code request: start a
// socket for this number WITHOUT calling requestPairingCode(), so
// Baileys emits a `qr` in connection.update (captured by
// attachHandlers into the QR store). Scanning it on the phone links
// the device through the SAME auth dir / session restore as pairing —
// there is no separate auth path. The phone number is still required:
// it keys the per-account auth dir, exactly as in pairing. A stale
// stored-linked flag for THIS number is cleared first, and a stale
// identity is wiped first, for the same reasons as in
// requestPairingCode — an unregistered leftover kills the connection
// with 428 before any QR is ever emitted. Resolves once the first QR
// arrives ({ started: true }) or the socket opens straight away
// ({ linked: true }, registered creds survived). Rejects when the
// socket closes before either happens, or after 30s without a QR.
async function requestQrCode(businessId, phoneNumber) {
  const clean = String(phoneNumber || '').replace(/\D/g, '');
  if (!clean || clean.length < 10 || clean.length > 15) throw new Error('phone number must be 10-15 digits');
  const business = store.getBusiness(businessId);
  if (isLiveLinked(businessId, clean)) {
    const err = new Error('WhatsApp number ' + clean + ' is already linked for this business. Disconnect that number first to link a different number.');
    err.status = 409;
    throw err;
  }
  const existingAccount = accountFor(business, clean);
  if (existingAccount && existingAccount.linked === true) {
    setAccountLinked(business, clean, false);
    store.saveBusiness(business);
  }
  if (pairingInFlight.has(sessionKey(businessId, clean))) {
    const err = new Error('A link is already being started for this number — please wait for it instead of starting another one.');
    err.status = 409;
    err.code = 'PAIRING_IN_PROGRESS';
    throw err;
  }
  pairingInFlight.set(sessionKey(businessId, clean), { phone: clean, startedAt: Date.now() });
  try {
    ensureAccount(business, clean);
    store.saveBusiness(business);
    clearReconnect(businessId, clean);
    reconnectAttempts.delete(sessionKey(businessId, clean));
    endPreviousSocket(businessId, clean);
    clearQr(businessId);
    wipeAccountAuthDir(businessId, clean);
    const sock = await startSocket(businessId, clean);
    const outcome = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('WhatsApp did not show a QR code in time — please try again.'));
        }
      }, 30000);
      const onUpdate = (update) => {
        if (settled) return;
        if (update.qr) {
          settled = true;
          clearTimeout(timer);
          sock.ev.off('connection.update', onUpdate);
          resolve({ qr: update.qr });
        } else if (update.connection === 'open') {
          settled = true;
          clearTimeout(timer);
          sock.ev.off('connection.update', onUpdate);
          resolve({ linked: true });
        } else if (update.connection === 'close') {
          settled = true;
          clearTimeout(timer);
          sock.ev.off('connection.update', onUpdate);
          const err = update.lastDisconnect && update.lastDisconnect.error;
          const statusCode = err && err.output ? err.output.statusCode : undefined;
          if (statusCode === DisconnectReason.loggedOut) {
            reject(new Error('WhatsApp rejected the saved login session (logged out). The saved session has been cleared — tap "Show QR code" again for a fresh QR code.'));
          } else {
            reject(new Error((err && err.message) || 'Connection closed'));
          }
        }
      };
      sock.ev.on('connection.update', onUpdate);
    });
    if (outcome.qr) setQr(businessId, clean, outcome.qr);
    sessions.set(sessionKey(businessId, clean), { businessId, phone: clean, sock, status: outcome.linked ? 'linked' : 'waiting-qr', connected: outcome.linked === true, pairingCode: null, pairingExpiresAt: null });
    return { started: true, linked: outcome.linked === true };
  } finally {
    pairingInFlight.delete(sessionKey(businessId, clean));
  }
}

function attachHandlers(businessId, phone, sock) {
  const clean = String(phone || '').replace(/\D/g, '');
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    // QR capture (2026-12-13): Baileys emits the QR string here when
    // the socket starts without a pairing code. Each new `qr` event
    // replaces the stored one, so an expired QR is never served.
    if (update.qr) setQr(businessId, clean, update.qr);
    const session = getSession(businessId, clean);
    if (connection === 'open') {
      clearQr(businessId);
      console.log('WhatsApp connected for', businessId, clean);
      activity.recordActivity(businessId, { type: 'connect', phone: clean });
      reconnectAttempts.delete(sessionKey(businessId, clean));
      session.status = 'linked';
      session.connected = true;
      session.pairingCode = null;
      session.pairingExpiresAt = null;
      const business = store.getBusiness(businessId);
      setAccountLinked(business, clean, true);
      store.saveBusiness(business);
      sessions.set(sessionKey(businessId, clean), session);
      // Channels (2026-12-12): the bot's own number follows every
      // stored channel when a socket connects, so the channels stay
      // followed across restarts. Fire-and-forget — a follow failure
      // must never break the connect path.
      try {
        const followPromise = channels.followAllChannels(business, sock);
        if (followPromise && followPromise.catch) followPromise.catch((e) => console.error('Channel follow on connect failed:', (e && e.message) || e));
      } catch (e) { console.error('Channel follow on connect failed:', (e && e.message) || e); }
    } else if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      console.error('WhatsApp connection closed for', businessId, clean, 'code', code);
      // The disconnect event ALWAYS fires, including for a logout —
      // the activity page shows WHY the number stopped answering.
      // On a 440 the reason rides on THIS record: a second disconnect
      // record in the same 5s window would be collapsed by the
      // activity feed's flap dedupe (see recordActivity).
      activity.recordActivity(businessId, { type: 'disconnect', code: code === undefined ? null : code, phone: clean, detail: code === DisconnectReason.connectionReplaced ? 'connection replaced (440) — another device/session holds this number, reconnecting slowly' : undefined });
      // The socket is dead from here on, whatever the stored status was.
      session.connected = false;
      // A dead socket's QR is dead too — the endpoint goes back to 404.
      clearQr(businessId);
      if (code === DisconnectReason.loggedOut) {
        // Logged out: this identity is dead. Clear the session AND wipe
        // the stored auth state so the next pairing attempt starts clean
        // instead of failing forever with "Connection Failure" (401).
        // The WIPE is unchanged — a revoked identity is dead and only
        // a fresh pairing code can revive it. What is NEW (2026-11-26)
        // is the RECORD: lastLogout on the business says WHEN and WHY
        // this number's link died, so the admin can see it.
        session.status = 'logged-out';
        session.pairingCode = null;
        session.pairingExpiresAt = null;
        sessions.set(sessionKey(businessId, clean), session);
        const business = store.getBusiness(businessId);
        setAccountLinked(business, clean, false);
        recordLogout(business, clean, code, 'WhatsApp revoked the session (logged out)');
        try { store.saveBusiness(business); } catch (_) {}
        reconnectAttempts.delete(sessionKey(businessId, clean));
        wipeAccountAuthDir(businessId, clean);
        return;
      }
      session.status = session.status === 'linked' ? 'linked' : 'disconnected';
      // A pairing code dies with its socket: if the connection dropped
      // before linking completed, clear the stored code so the board can
      // never keep displaying a code WhatsApp no longer accepts.
      if (session.status !== 'linked') {
        session.pairingCode = null;
        session.pairingExpiresAt = null;
      }
      sessions.set(sessionKey(businessId, clean), session);
      // WhatsApp closes the socket right after a successful pair (515
      // restartRequired) and expects a reconnect with the registered
      // creds to finish logging in; transient drops of a linked session
      // need the same treatment. Only a REGISTERED identity can log in
      // again — an unregistered one has nothing to reconnect with.
      // 440 (connectionReplaced) is different (2026-12-10, live
      // incident 12:20:55 PKT): WhatsApp closed this socket because
      // ANOTHER session took over the number — e.g. a second live
      // socket for the same number. Reconnecting in 2s just gets
      // 440'd again while the other session holds the number, and the
      // attempts reset on every open hides the flap. Back off to the
      // 30s cap (attempts preset to 4, scheduleReconnect counts it to
      // 5); the reason rides on the disconnect record above, so the
      // admin can see another device holds the session.
      if (code === DisconnectReason.connectionReplaced) {
        reconnectAttempts.set(sessionKey(businessId, clean), 4);
      }
      if (isRegistered(businessId, clean)) scheduleReconnect(businessId, clean);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
      try { await handleIncoming(businessId, clean, sock, msg); } catch (e) { console.error('handleIncoming failed', e); }
    }
  });

  // Delivery receipts (2026-11-22, Zaib: the bot logs "Reply sent"
  // but the customer's phone shows nothing — a resolved send only
  // proves the SERVER accepted the stanza. These receipts prove how
  // far it actually got: SERVER_ACK = the server has it, DELIVERY_ACK
  // = it reached one of the customer's devices, READ = they opened
  // it, ERROR = the server says a device could not display it. Both
  // the name and the number are logged so the mapping can never
  // mislead, and the message id matches the "(id ...)" on the
  // "Reply sent to" line for the same message.
  sock.ev.on('messages.update', (updates) => {
    for (const u of updates || []) {
      const st = u && u.update && u.update.status;
      if (typeof st === 'undefined') continue;
      console.log('Delivery receipt:', (u.key && u.key.id) || '?', 'to', (u.key && u.key.remoteJid) || '?', '->', receiptStatusName(st));
      // Advance the matching reply's delivery state and keep the
      // receipt itself on the activity page.
      const msgId = u.key && u.key.id;
      const statusName = receiptStatusName(st);
      if (msgId) activity.updateReplyDelivery(businessId, msgId, statusName);
      activity.recordActivity(businessId, { type: 'receipt', msgId: msgId || null, to: (u.key && u.key.remoteJid) || '', status: statusName });
    }
  });
}

// WhatsApp message status names (proto.WebMessageInfo.Status:
// ERROR=0, PENDING=1, SERVER_ACK=2, DELIVERY_ACK=3, READ=4,
// PLAYED=5). The raw number rides along so a wrong name can never
// mislead the log reader.
function receiptStatusName(status) {
  const names = { 0: 'ERROR', 1: 'PENDING', 2: 'SERVER_ACK', 3: 'DELIVERY_ACK', 4: 'READ', 5: 'PLAYED' };
  return (names[status] || 'UNKNOWN') + '(' + status + ')';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Human-like reply delay (2026-11-20, Brain Chat upgrade) ---
// The bot must NEVER reply instantly like a copy-paste machine —
// WhatsApp flags instant bot replies and can ban the number. A human
// reads the message, thinks, types. So before ANY customer reply:
// show "typing…" (composing presence), wait a human-like 3–8 seconds
// (a bit longer for a longer reply, capped at ~10s), send, then stop
// typing. Applies to text and media replies, 1-to-1 chats only
// (handleIncoming already returns early for groups / broadcasts).
function humanDelayMs(replyText) {
  const base = 3000 + Math.random() * 5000; // 3–8 seconds
  const extra = Math.min(2000, Math.floor(String(replyText || '').length / 100) * 1000);
  return Math.min(10000, Math.round(base + extra));
}

// --- Human typing timing (2026-11-22, Zaib, 21:54 PKT) ---
// Typing must NOT start the instant a message arrives, and it must
// show for at least 15 seconds before the reply goes out. The reply
// may take up to a minute in total — that is fine, it looks human.
// So: the bot "reads" first (READ_PAUSE_MS of silence, no typing),
// then types, and the reply is only sent once typing has shown for
// MIN_TYPING_MS — unless generation itself was slow, in which case
// the typing time is already filled and the reply goes at once
// (never held past MAX_REPLY_WAIT_MS total). This REPLACES the 18:05
// PKT fast-reply behaviour (typing from the first second) — Zaib
// corrected it: instant typing looks like a machine, not a human.
const READ_PAUSE_MS = 5000;
const MIN_TYPING_MS = 15000;
const MAX_REPLY_WAIT_MS = 55000;

// Reply delay (2026-12-10, Zaib): the owner decides how long the
// brain waits after a customer's message arrives before replying.
// 0 = current timing, max 600 seconds = 10 minutes. Non-numbers and
// missing values are ignored (0); out-of-range numbers are clamped.
const MAX_REPLY_DELAY_MS = 600000;
function normalizeReplyDelay(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return Math.min(600, Math.max(0, v));
}
function replyDelayMs(business) {
  return normalizeReplyDelay(business && business.replyDelaySeconds) * 1000;
}

// Start typing only after the read pause: the bot reads the message
// first, then types. Returns { stop, startedAt }.
async function beginTypingAfterReadPause(sock, jid, arrivedAt, readPauseMs) {
  const pause = (readPauseMs === undefined ? READ_PAUSE_MS : readPauseMs);
  const elapsed = Date.now() - arrivedAt;
  if (elapsed < pause) await sleep(pause - elapsed);
  return { stop: startTyping(sock, jid), startedAt: Date.now() };
}

// Wait until typing has shown for at least minTypingMs — but never
// past maxWaitMs total since the message arrived (a slow reply
// already filled the typing time by then). Returns ms waited.
async function waitForMinTyping(typingStartedAt, arrivedAt, minTypingMs, maxWaitMs) {
  const min = (minTypingMs === undefined ? MIN_TYPING_MS : minTypingMs);
  const max = (maxWaitMs === undefined ? MAX_REPLY_WAIT_MS : maxWaitMs);
  const typingMs = Date.now() - typingStartedAt;
  const totalMs = Date.now() - arrivedAt;
  const wait = Math.min(Math.max(0, min - typingMs), Math.max(0, max - totalMs));
  if (wait > 0) await sleep(wait);
  return wait;
}

// Typing WHILE the reply is being written (2026-11-22): the customer
// used to see nothing for up to a minute, then "typing…" briefly,
// then — in their eyes — nothing, because the reply was generated
// FIRST and the typing indicator only went out with the send. The
// 18:05 PKT fix swung too far the other way (typing from the first
// second — Zaib: that looks like a machine). The caller now decides
// when to start it — see beginTypingAfterReadPause: the bot reads
// first, then types for at least 15 seconds. Returns a stop
// function; self-stops after 75s so a leaked timer can never run
// forever. Presence failures are swallowed — a dead socket must never
// break the reply path.
function startTyping(sock, jid, intervalMs) {
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    try {
      const p = sock.sendPresenceUpdate('composing', jid);
      if (p && p.catch) p.catch(() => {});
    } catch (_) {}
  };
  tick();
  const timer = setInterval(tick, intervalMs || 8000);
  if (timer.unref) timer.unref();
  const maxTimer = setTimeout(() => stop(), 75000);
  if (maxTimer.unref) maxTimer.unref();
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    clearTimeout(maxTimer);
  }
  return stop;
}

async function sendHumanLike(sock, jid, replyText, sendFn) {
  const delay = humanDelayMs(replyText);
  try { await sock.sendPresenceUpdate('composing', jid); } catch (_) {}
  await sleep(delay);
  try {
    await sendFn();
  } finally {
    try { await sock.sendPresenceUpdate('paused', jid); } catch (_) {}
  }
  return delay;
}

// --- Confirmed orders: the customer said yes / done / final ---
// The bot then confirms in the team's words (never "I am an
// assistant") and the WHOLE conversation is forwarded to the owner
// as the lead, so nothing is lost: number + what they want + name +
// address + agreed price.
//
// CONFIRM FIX (2026-11-20, Brain improvements): a real confirmation
// once failed to capture a lead at all, because the regex only knew a
// few words ("done", "final", "theek hai"). Customers also confirm
// with "ji", "ok", "zaroor", "bilkul", "kar dein", "book it" — and a
// bare "ok / ji / haan" counts as a confirmation when the chat already
// discussed an order (a price or a want was mentioned). A cold "ok" as
// the very first message is still NOT a confirmation.
const CONFIRMED_RE = /(done|confirm|final|theek hai|banwa do|karwa do|karwa dein|book kar|haan|yes,? (do|book|confirm)|ok done|ji haan|zaroor|bilkul|kar dein|kar de|final kar|order kar|book it|place order|confirm kar|theek hai,? (kar|book|final))/i;
const TEAM_LINE_RE = /team se baat|team will contact|note kar li/i;
const SHORT_AFFIRM_RE = /^(ok|okay|ji|haan|han|yes|sure|theek|done|zaroor|bilkul|kar do|kar dein|book|confirm|final)\b/i;
const TEAM_LINES = {
  'roman-ur': 'OK, aapki sari information maine note kar li hai, main apni team se baat karta hun — isi chat mein hamari team mein se koi aap se rabta kar lega.',
  ur: 'ٹھیک ہے، آپ کی ساری معلومات میں نے نوٹ کر لی ہیں، میں اپنی ٹیم سے بات کرتا ہوں — اسی چیٹ میں ہماری ٹیم میں سے کوئی آپ سے رابطہ کر لے گا۔',
  en: 'OK, I have noted down all your information. I will talk to my team — someone from our team will contact you in this same chat.',
};
function teamLineFor(lang) { return TEAM_LINES[lang] || TEAM_LINES.en; }
function isConfirmedOrder(customerText, replyText, history) {
  // ONLY the customer's own words count as a confirmation. The bot's
  // reply is never evidence — the old code also fired when the reply
  // contained the team line, and the bot says team-ish things in
  // greetings too, so one customer got 7 lead alerts in a day
  // (2026-11-21, Zaib).
  if (CONFIRMED_RE.test(String(customerText || ''))) return true;
  const t = String(customerText || '').trim();
  if (SHORT_AFFIRM_RE.test(t) && t.split(/\s+/).length <= 3) {
    const h = (history || []).map((x) => x.text).join('\n');
    const customerCount = (history || []).filter((x) => x.role === 'customer').length;
    if (h && (/(rs\.?|pkr|₨|price|rate|total|order|book|chahiye|deal)/i.test(h) || customerCount >= 2)) return true;
  }
  return false;
}
// Agreed price: delegated to leads.findAgreedPrice (generic — any
// money amount tied to total/final/price, not a hardcoded list).
function findAgreedPrice(historyText) {
  return leads.findAgreedPrice(historyText);
}

// --- Customer media understanding (2026-11-21, Zaib) ---
// A customer may send a picture or a voice note instead of words.
// Download it, understand it with Gemini, and return the text the
// bot should answer to. Never throws — on any failure it returns a
// short instruction for the AI to ask the customer for details, so
// the customer always gets a human reply, never silence.
async function understandCustomerMedia(msg) {
  const m = msg.message || {};
  const imageMsg = m.imageMessage;
  const videoMsg = m.videoMessage;
  const audioMsg = m.audioMessage;
  try {
    if (imageMsg) {
      const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
      const seen = await ai.describeCustomerImage(buf, imageMsg.mimetype, imageMsg.caption);
      if (seen.ok) {
        return `[Customer sent a photo. What the brain saw in it: ${seen.description}]${imageMsg.caption ? ` Customer wrote with it: "${imageMsg.caption}"` : ''}`;
      }
      return imageMsg.caption
        ? imageMsg.caption
        : '[Customer sent a photo, but the brain could not see it — ask warmly what the photo shows and what they need.]';
    }
    if (videoMsg) {
      const frame = await extractVideoFrameFromMessage(msg);
      if (frame) {
        const seen = await ai.describeCustomerImage(frame, 'image/jpeg', videoMsg.caption);
        if (seen.ok) {
          return `[Customer sent a video. What the brain saw in it: ${seen.description}]${videoMsg.caption ? ` Customer wrote with it: "${videoMsg.caption}"` : ''}`;
        }
      }
      return videoMsg.caption
        ? videoMsg.caption
        : '[Customer sent a video, but the brain could not see it — ask warmly what the video shows and what they need.]';
    }
    if (audioMsg) {
      const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
      const heard = await ai.transcribeAudio(buf, audioMsg.mimetype);
      if (heard.ok && heard.text) return heard.text;
      return '[Customer sent a voice message that could not be heard — politely ask them to type it.]';
    }
  } catch (e) {
    console.error('understandCustomerMedia failed:', e && e.message);
  }
  return null;
}

// One frame from a customer video: download to a temp file, ffmpeg
// extracts the frame at 1s, temp files are removed. Returns a Buffer
// or null (ffmpeg missing/unavailable on the host is an honest null,
// never a fake frame).
async function extractVideoFrameFromMessage(msg) {
  let tmpVideo = null;
  let tmpFrame = null;
  try {
    const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
    tmpVideo = path.join(os.tmpdir(), 'musa-in-' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.mp4');
    tmpFrame = path.join(os.tmpdir(), 'musa-frame-' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.jpg');
    fs.writeFileSync(tmpVideo, buf);
    await new Promise((resolve, reject) => {
      execFile('ffmpeg', ['-y', '-v', 'error', '-i', tmpVideo, '-ss', '1', '-frames:v', '1', '-q:v', '3', tmpFrame], { timeout: 30000 }, (err) => (err ? reject(err) : resolve()));
    });
    return fs.readFileSync(tmpFrame);
  } catch (e) {
    return null;
  } finally {
    try { if (tmpVideo) fs.unlinkSync(tmpVideo); } catch (_) {}
    try { if (tmpFrame) fs.unlinkSync(tmpFrame); } catch (_) {}
  }
}

// Reply routing (2026-11-22, Zaib): a LID is not a phone number.
// The receipts proved it — 14 old replies to 21797730836562@lid sit
// READ on the customer's phone (all marked read at 21:57:04 when he
// opened that chat), yet the chat he watches and sends from shows
// NONE of them. WhatsApp splits the LID chat from the phone-number
// chat, so a reply to the LID lands in a thread the customer never
// looks at. When the real phone number is known for a LID (set by
// the owner, or learned when the customer types their number), the
// reply goes to the phone-number chat instead — the one the customer
// actually watches. The LID itself stays the record of WHO the
// customer is (history, leads, learnedQA all keep it); only the
// destination of the sent message changes.
function replyJidFor(business, fromJid) {
  if (!fromJid || !fromJid.endsWith('@lid')) return fromJid;
  const phone = business && business.lidToPhone && business.lidToPhone[fromJid.split('@')[0]];
  return phone ? phone + '@s.whatsapp.net' : fromJid;
}

// Alternate addressing for a send that failed with bad-request
// (2026-12-11, Gondal): WhatsApp serves some users LID-only — their
// phone number no longer fetches E2E sessions, so the server answers
// 400 bad-request — while the LID address holds a working session
// (and vice versa). When a send to one addressing fails with
// bad-request, the other one is the only remaining route. Returns
// the alternate JID or null when no mapping exists.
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

async function handleIncoming(businessId, phone, sock, msg) {
  if (!msg.message || msg.key.fromMe) return;
  const business = store.getBusiness(businessId);
  // Per-ACCOUNT guard: a message arriving on number B is answered by
  // B's socket only when B itself is linked — another number's link
  // state never gates it. The Brain below is the business's own
  // (prompt / brainSummary / learnedQA), shared by every account.
  const clean = String(phone || '').replace(/\D/g, '') || primaryPhone(business);
  const account = accountFor(business, clean);
  if (!account || !account.linked) return;
  const fromJid = msg.key.remoteJid;
  if (!fromJid || fromJid.endsWith('@g.us')) return; // DMs only, never group messages
  // Inbound visibility (2026-11-22, Zaib: customers message but no
  // reply, and nothing at all appears in the logs — a silent early
  // return and a successful reply were indistinguishable). Log every
  // incoming DM once (sender + text preview, never the full chat) and
  // log again when the reply actually leaves, so the next customer
  // message leaves a complete trail in the Railway logs.
  console.log('Incoming customer message from', fromJid, 'type', Object.keys(msg.message || {}).join(','));
  // DO-NOT-REPLY GATE (global, 2026-12-11, Zaib — supersedes the
  // per-account lists): numbers on the business's ONE shared
  // doNotReply list are never answered by ANY account — no reply, no
  // lead saved, no brain processing, no conversation or activity
  // record. A @s.whatsapp.net sender matches by its own digits; a
  // @lid sender matches by BOTH its mapped phone digits
  // (business.lidToPhone) AND its raw LID digits, so a blocked
  // customer stays blocked whichever identity Baileys delivers.
  {
    const blocked = globalDoNotReply(business);
    const identities = [];
    if (fromJid.endsWith('@s.whatsapp.net')) identities.push(fromJid.split('@')[0].replace(/\D/g, ''));
    if (fromJid.endsWith('@lid')) {
      const lidUser = fromJid.split('@')[0].replace(/\D/g, '');
      identities.push(lidUser);
      const mapped = business.lidToPhone && business.lidToPhone[lidUser];
      if (mapped) identities.push(String(mapped).replace(/\D/g, ''));
    }
    if (identities.some((idn) => idn && blocked.has(idn))) {
      console.log('Skipping reply to do-not-reply', fromJid, 'on', clean);
      return;
    }
  }
  // The customer's WhatsApp name + whether the chat is LID-addressed
  // (2026-11-21, Zaib): a LID is a long numeric ID, not a phone number
  // — the lead must show the real name and never a fake number.
  const displayName = msg.pushName || '';
  const isLid = !!(fromJid && fromJid.endsWith('@lid'));
  // Text first; a picture / video / voice note is understood with
  // Gemini and becomes text the bot can answer to (2026-11-21, Zaib).
  // No typing yet — the bot reads first (see beginTypingAfterReadPause).
  const arrivedAt = Date.now();
  let text = msg.message.conversation
    || msg.message.extendedTextMessage?.text
    || msg.message.imageMessage?.caption
    || msg.message.videoMessage?.caption
    || '';
  // The customer's / owner's OWN words, before Gemini rewords media
  // into a description — the owner confirmation ("done", possibly as
  // an image caption) is matched against this, not the description.
  const rawText = text;
  const hasMedia = !!(msg.message.imageMessage || msg.message.videoMessage || msg.message.audioMessage);
  if (hasMedia) {
    const understood = await understandCustomerMedia(msg);
    if (understood) text = understood;
  }
  if (!text.trim()) { return; } // nothing to answer — typing never started
  // Persisted message store (2026-11-26, Worker B): record EVERY
  // incoming customer message, with the account phone that received
  // it. recordConversation never throws, but the call is wrapped too —
  // a store failure must never break the reply path.
  try { conversations.recordConversation(businessId, fromJid, 'in', text, clean, { name: displayName }); } catch (_) {}
  // Record the incoming message for the private activity page: sender
  // + SHORT preview only, never the full chat text.
  {
    const kind = msg.message.imageMessage ? 'photo' : msg.message.videoMessage ? 'video' : msg.message.audioMessage ? 'voice' : 'text';
    const lidUser = isLid ? fromJid.split('@')[0] : null;
    activity.recordActivity(businessId, {
      type: 'incoming',
      from: fromJid,
      name: displayName,
      phone: isLid ? (business.lidToPhone && business.lidToPhone[lidUser]) || null : fromJid.split('@')[0],
      kind,
      preview: activity.activityPreview(text),
    });
  }
  // Lifetime counter for the admin dashboard (saved on disk — survives
  // restarts). Only messages with text reach here (empty ones returned
  // above), so this counts real incoming messages, nothing else.
  stats.inc('incoming');
  // Learn the customer's real number when they type it (2026-11-22):
  // from then on, replies to this LID go to the phone-number chat
  // instead (see replyJidFor). The typed number is the customer's own
  // — the lead flow already treats it that way.
  if (isLid && !(business.lidToPhone && business.lidToPhone[fromJid.split('@')[0]])) {
    const typed = leads.extractPhoneNumber(text);
    if (typed) {
      business.lidToPhone = business.lidToPhone || {};
      business.lidToPhone[fromJid.split('@')[0]] = typed;
      try { store.saveBusiness(business); } catch (e) {}
      console.log('Learned phone number for LID', fromJid.split('@')[0], '-> replies will go to the phone-number chat from now on');
    }
  }
  // Defensive LID learning from the message envelope (2026-12-11):
  // Baileys 6.7.24 has NO remoteJidAlt and NO signalRepository
  // lid-mapping store (verified by grep of the installed lib), so
  // there is normally nothing to learn here — a message from the
  // business's own alert number carries no PN at all. But if a
  // future Baileys ever delivers msg.key.participantAlt /
  // msg.key.remoteJidAlt carrying the phone-number JID, record it.
  // Harmless when the fields never exist (the 6.7.24 case).
  if (isLid && !(business.lidToPhone && business.lidToPhone[fromJid.split('@')[0]])) {
    const altRaw = (msg.key && (msg.key.participantAlt || msg.key.remoteJidAlt)) || '';
    const altPhone = (typeof altRaw === 'string' && altRaw.endsWith('@s.whatsapp.net'))
      ? altRaw.split('@')[0].replace(/\D/g, '')
      : '';
    if (altPhone && altPhone.length >= 10 && altPhone.length <= 15) {
      business.lidToPhone = business.lidToPhone || {};
      business.lidToPhone[fromJid.split('@')[0]] = altPhone;
      try { store.saveBusiness(business); } catch (e) {}
      console.log('Learned phone number for LID', fromJid.split('@')[0], 'from message envelope alt JID -> replies will go to the phone-number chat from now on');
    }
  }
  // Where the reply goes: the phone-number chat when the number is
  // known, otherwise the LID as before.
  const replyJid = replyJidFor(business, fromJid);
  // Owner confirmation (payment proof flow, 2026-12-13): a "done"
  // from the owner number in the alert chat confirms the most recent
  // pending payment and delivers it — it is NOT a customer message,
  // so it gets no brain reply, no typing, no lead capture. Matched
  // against the owner's own words (rawText), so a "done" caption on
  // a screenshot counts too. A "done" from anyone else falls through
  // to the normal path below.
  if (await handleOwnerConfirmation(businessId, clean, sock, business, fromJid, msg, rawText)) return;
  // The bot has read the message; now it types — for at least 15
  // seconds before the reply goes out (Zaib, 2026-11-22 21:54 PKT).
  const typing = await beginTypingAfterReadPause(sock, replyJid, arrivedAt);
  const stopTyping = typing.stop;

  const key = `${businessId}:${clean}:${fromJid}`;
  const history = histories.get(key) || [];
  history.push({ role: 'customer', text });
  // Design request (2026-11-22, Zaib: NO picture creation at all —
  // the picture section was deleted from the update). If the customer
  // asks to SEE a design / UI / picture, no picture is made — the
  // reply says the team will share the design (see ai.generateReply).
  const imageRequest = ai.detectImageRequest(text);
  const reply = await ai.generateReply(business, text, history, { imageRequest });
  // Never send the identical reply twice in a row to the same chat —
  // the no-key fallback used to repeat verbatim ("Website create
  // karvani hai" twice -> same reply twice). Vary it instead.
  reply.text = ai.varyIfRepeat(reply.text, lastReplyByChat.get(key), ai.detectLanguage(text));
  // Never let a file name / [image: ...] placeholder reach the customer
  // (2026-11-21: the AI wrote one into its text and the customer only
  // saw the name, not the picture). The real picture is attached above.
  reply.text = ai.stripMediaRefs(reply.text);
  // A design was asked for — never let a refusal ("mere paas direct
  // picture bhejne ka option nahi hai" / "I can't send a picture")
  // reach the customer (2026-11-22, 00:03 PKT chat). The team line
  // below is the honest answer instead.
  if (imageRequest) {
    reply.text = ai.stripPictureRefusal(reply.text);
  }
  // Safety net: a design was asked for — the customer still gets a
  // clear promise that the team will share it.
  if (imageRequest && !/design|team will share|team.*share/i.test(reply.text)) {
    reply.text += ' ' + (ai.detectLanguage(text) === 'en'
      ? 'The team will share the design with you soon and confirm the final one.'
      : 'Team jald aap ko design share karegi aur final confirm karegi.');
  }
  history.push({ role: 'bot', text: reply.text });
  histories.set(key, history.slice(-20));
  lastReplyByChat.set(key, reply.text);

  // Learn from this customer chat (2026-11-21, Zaib): the brain
  // remembers the question + its own answer, so the next customer who
  // asks the same thing gets the learned answer. Personal data is
  // never learned (see ai.learnFromCustomer).
  try { ai.learnFromCustomer(business, text, reply.text); } catch (e) {}
  try { store.saveBusiness(business); } catch (e) { console.error('Could not save business after customer chat:', e && e.message); }

  // Typing must have shown for at least 15 seconds before the reply
  // goes out (Zaib, 2026-11-22 21:54 PKT) — unless generation was
  // slow, in which case it already has. Then stop the "thinking"
  // typing — sendHumanLike sends its own composing presence with the
  // real send.
  await waitForMinTyping(typing.startedAt, arrivedAt);
  stopTyping();
  // Owner reply delay (2026-12-10, Zaib): the brain waits until this
  // long after the customer's message arrived before replying — so
  // the effective send time is max(existing human timing, the
  // owner-chosen delay). Typing self-stops after 75s, so with a long
  // delay the customer sees typing stop before the reply arrives —
  // acceptable. Applies ONLY to the brain's customer reply below
  // (not the team line or lead alerts), and NOT re-waited on the
  // send-retry path (the retry sends at once via sendHumanLike).
  const delayUntil = arrivedAt + replyDelayMs(business);
  const delayRemaining = delayUntil - Date.now();
  if (delayRemaining > 0) await sleep(delayRemaining);
  // Send media first if the AI picked one, then the short text reply.
  // The media always goes WITH a written line about what it is —
  // never a bare photo/video. The caption is ALWAYS the AI's own short
  // human line for that file — the owner's caption is written to teach
  // the BRAIN, and must never be sent to the customer (2026-11-21).
  // Human-like: typing indicator + 3–8s wait BEFORE anything is sent.
  // The sent message id is captured so the "Delivery receipt" lines
  // (messages.update) can be matched to this exact reply.
  let replySent = false;
  let sentMsgId = null;
  let sentJid = replyJid; // the address the reply actually went out on (the fallback below can change it)
  // Media the Brain picked, sent once only: on the voice path it
  // goes out before the voice note, and if the voice send then
  // fails the text fallback must not send the same picture twice.
  let mediaAlreadySent = false;
  const sendReplyMedia = async () => {
    if (!reply.mediaId || mediaAlreadySent) return;
    const media = (business.media || []).find((m) => m.id === reply.mediaId);
    if (!media) return;
    const filePath = path.join(store.DATA_DIR, 'uploads', businessId, media.filename);
    if (!fs.existsSync(filePath)) return;
    const buffer = fs.readFileSync(filePath);
    const mediaCaption = ai.mediaIntroText(media, ai.detectLanguage(text));
    if (media.kind === 'image') await sock.sendMessage(replyJid, { image: buffer, caption: mediaCaption });
    else if (media.kind === 'video') await sock.sendMessage(replyJid, { video: buffer, caption: mediaCaption });
    else if (media.kind === 'audio') await sock.sendMessage(replyJid, { audio: buffer, ptt: true });
    else return;
    mediaAlreadySent = true;
  };
  // The existing text send path, unchanged (media + text, same-
  // socket retry, alternate-JID retry, reconnect retry). It is the
  // default reply AND the fallback for every voice failure below.
  const sendTextReplyPath = async () => {
    try {
      await sendHumanLike(sock, replyJid, reply.text, async () => {
        await sendReplyMedia();
        const sent = await sock.sendMessage(replyJid, { text: reply.text });
        sentMsgId = sent && sent.key && sent.key.id;
      });
      replySent = true;
    } catch (e) {
      // The socket died while sending (2026-11-22, Zaib: the customer
      // saw "typing…" and then nothing — sendMessage threw Boom 428
      // "Connection Closed" while the board still said linked, and the
      // reply silently vanished). The reply must not vanish: mark the
      // socket dead, reconnect, and send the SAME reply once the new
      // socket is live. Text only on the retry — the media may already
      // have gone out, and a second picture would double-send it.
      // BUT (2026-12-10, live incident 12:20:55 PKT): not every send
      // failure means the socket is dead. A "bad-request" send failed
      // while the socket was still live, and the old code treated ANY
      // error as a dead socket — markSocketDead + reconnect created a
      // SECOND live socket for the same number, WhatsApp closed them
      // with 440 (connection replaced) in turn, and the number flapped
      // every 2–3s for 9 minutes. So: only a connection-dead error
      // (see isConnectionDeadError) reconnects. Any other failure
      // retries ONCE on the same live socket and, if that fails too,
      // fails the reply WITHOUT reconnecting.
      if (!isConnectionDeadError(e)) {
        console.error('Customer reply send failed (socket still live), retrying once without reconnecting:', (e && e.message) || e);
        try {
          await sendHumanLike(sock, replyJid, reply.text, async () => {
            const sent = await sock.sendMessage(replyJid, { text: reply.text });
            sentMsgId = sent && sent.key && sent.key.id;
          });
          replySent = true;
        } catch (e2) {
          console.error('Customer reply retry failed (no reconnect):', (e2 && e2.message) || e2);
          // Bad-request on the routed address (2026-12-11, Gondal):
          // the server refuses a session fetch for that addressing
          // (LID-only user), while the alternate addressing holds a
          // working session. Try it once — the reply must not vanish
          // for an addressing choice. Text only, same as the retry.
          if (isBadRequestError(e2)) {
            const altJid = alternateJidFor(business, replyJid);
            if (altJid) {
              console.error('Customer reply bad-request on', replyJid, '— trying alternate address', altJid);
              try {
                await sendHumanLike(sock, altJid, reply.text, async () => {
                  const sent = await sock.sendMessage(altJid, { text: reply.text });
                  sentMsgId = sent && sent.key && sent.key.id;
                });
                replySent = true;
                sentJid = altJid;
              } catch (e3) {
                console.error('Customer reply alternate-address send failed:', (e3 && e3.message) || e3);
              }
            }
          }
        }
      } else {
        console.error('Customer reply send failed, reconnecting + retrying:', (e && e.message) || e);
        markSocketDead(businessId, clean);
        try {
          const live = await waitForLiveSocket(businessId, clean, 25000);
          const liveSession = sessions.get(sessionKey(businessId, clean));
          if (live && liveSession && liveSession.sock) {
            await sendHumanLike(liveSession.sock, replyJid, reply.text, async () => {
              const sent = await liveSession.sock.sendMessage(replyJid, { text: reply.text });
              sentMsgId = sent && sent.key && sent.key.id;
            });
            replySent = true;
          } else {
            console.error('Customer reply retry skipped: socket did not come back live in time');
          }
        } catch (e2) {
          console.error('Customer reply retry failed:', (e2 && e2.message) || e2);
        }
      }
    }
  };
  // Voice-note reply (2026-12-14, Zaib): ONLY when the customer
  // asked for voice and the owner has not switched it off in
  // Settings (voiceRepliesEnabled, default ON) does the reply go
  // as a generated voice note — 'recording' presence while it is
  // made, the same human delay, links as a follow-up text. In
  // every other case, and on ANY voice failure (conversion / TTS /
  // ffmpeg / voice-send), deliverVoiceOrText runs
  // sendTextReplyPath above, so the customer is never left without
  // a reply and the default stays text. The customer's own words
  // decide (rawText); a transcribed customer voice note has no
  // rawText, so its transcript decides instead.
  const voiceResult = await voiceReply.deliverVoiceOrText({
    sock,
    jid: replyJid,
    customerText: rawText && rawText.trim() ? rawText : text,
    replyText: reply.text,
    business,
    delayMs: humanDelayMs(reply.text),
    sendMedia: sendReplyMedia,
    sendTextFallback: sendTextReplyPath,
  });
  if (voiceResult.sent) {
    replySent = true;
    sentMsgId = voiceResult.msgId;
  }
  if (replySent) console.log('Reply sent to', fromJid, sentJid !== fromJid ? '(via ' + sentJid + ')' : '', sentMsgId ? '(id ' + sentMsgId + ')' : '');
  else console.error('Reply NOT sent to', fromJid, '(send + retry both failed)');
  // Record the reply for the private activity page: short preview only,
  // delivery state 'sent' until a receipt advances it (see
  // messages.update above).
  activity.recordActivity(businessId, {
    type: 'reply',
    from: fromJid,
    to: sentJid,
    via: sentJid !== fromJid,
    msgId: sentMsgId || null,
    preview: activity.activityPreview(reply.text),
    delivery: replySent ? 'sent' : 'failed',
  });
  // Lifetime counter for the admin dashboard (saved on disk). Only a
  // reply that actually went out counts — a failed send stays uncounted.
  if (replySent) stats.inc('replies');
  // Persisted message store (2026-11-26, Worker B): record the bot
  // reply that actually went out, with the account phone that sent
  // it. Only a sent reply is recorded — a failed send stays unrecorded,
  // same as the counter above. Never throws, never breaks the reply.
  if (replySent) {
    try { conversations.recordConversation(businessId, fromJid, 'out', reply.text, clean); } catch (_) {}
  }

  // Channels (2026-12-12): after the first successful reply to a
  // person, send the channel invite ONCE via the same send path the
  // reply uses (sendText to the reply JID — the phone-number chat
  // when known, so the invite lands in the chat the customer
  // watches). Fire-and-forget: it never delays the reply, never
  // sends to a do-not-reply number, and never sends twice to the
  // same person (see channels.maybeSendChannelInvite). The digits
  // come from the reply JID: the mapped phone for a LID sender, the
  // raw LID digits when no phone is known, the phone itself
  // otherwise.
  if (replySent) {
    try {
      const inviteDigits = String(replyJid || '').split('@')[0].replace(/\D/g, '');
      const invitePromise = channels.maybeSendChannelInvite(business, sock, fromJid, inviteDigits, (text) => sendText(businessId, replyJid, text, clean));
      if (invitePromise && invitePromise.then) {
        invitePromise.then((r) => {
          if (r && r.sent) { try { store.saveBusiness(business); } catch (_) {} }
        }).catch((e) => console.error('Channel invite failed:', (e && e.message) || e));
      }
    } catch (e) { console.error('Channel invite failed:', (e && e.message) || e); }
  }

  // Confirmation flow: when the customer has fully confirmed their
  // order, the bot says so in the team's words and the conversation
  // is forwarded to the owner as a SHORT lead (name, number, wants,
  // address, agreed price — see leads.parseLead / leadText), not the
  // full chat. Anything else still uses the normal lead capture below.
  // Whether a confirmed order already existed BEFORE this message:
  // a bare "done" only counts as a payment proof when it did —
  // otherwise this very message IS the order confirmation, not a
  // payment (see leads.classifyPaymentProof).
  const priorActiveLead = leads.findActiveLeadForSender(businessId, fromJid);
  const hadConfirmedLead = !!(priorActiveLead && (priorActiveLead.status === 'confirmed' || priorActiveLead.forwardedWhatsapp === true));
  if (isConfirmedOrder(text, reply.text, history)) {
    if (!TEAM_LINE_RE.test(reply.text)) {
      try { await sendText(businessId, replyJid, teamLineFor(ai.detectLanguage(text)), clean); } catch (e) { console.error('team line send failed:', e && e.message); }
    }
    const historyText = history.map((h) => `${h.role === 'customer' ? 'Customer' : 'Bot'}: ${h.text}`).join('\n');
    await leads.captureAndForward(business, fromJid, historyText, (bid, jid, t) => sendTextViaAny(bid, jid, t, clean), { displayName, isLid });
  } else if (leads.looksLikeLead(text, business)) {
    // Lead-looking message but NO confirmation yet (2026-11-22, Zaib:
    // the alert comes only after the customer says "han theek hai") —
    // save the lead so nothing is lost, but send no alert.
    await leads.captureAndForward(business, fromJid, text, (bid, jid, t) => sendText(bid, jid, t, clean), { displayName, isLid, forward: false });
  }

  // Payment proof forwarding (2026-12-13, Worker D): a screenshot /
  // username / payment-done text from a customer with an active lead
  // goes to the owner alert number — but ONLY when the Brain rule is
  // enabled in Settings (default OFF). Runs after the reply and the
  // lead capture above, like the lead alert itself, and never throws
  // into the reply path.
  try {
    await handleCustomerPaymentProof(businessId, clean, business, fromJid, msg, text, hasMedia, hadConfirmedLead);
  } catch (e) { console.error('Customer payment proof handling failed:', (e && e.message) || e); }
}

// LIVE link check — the ONLY thing the board's status display and the
// send guards may trust. business.linked survives restarts, and
// session.status keeps saying 'linked' after a socket dies, so neither
// can prove the link is alive. `connected` is true only between a real
// connection 'open' and the next 'close'. Per ACCOUNT: pass the phone
// to check that number; with no phone the primary account is checked.
function isLiveLinked(businessId, phone) {
  const key = sessionKey(businessId, resolveAccountPhone(businessId, phone));
  const s = sessions.get(key);
  return !!(s && s.sock && s.connected === true && s.status === 'linked');
}

// Phones of the accounts that are live-linked RIGHT NOW (stored-linked
// AND a real open socket), in accounts[] order. The campaign runner
// intersects its sender candidates with this list — a number whose
// socket died mid-run is never picked again, and a stored-linked flag
// alone never counts (it survives restarts and dead sockets).
function liveSenderPhones(businessId) {
  let business = null;
  try { business = store.getBusiness(businessId); } catch (_) { return []; }
  if (!business || !business.id) return [];
  return ensureAccounts(business)
    .filter((a) => a && a.phone && a.linked === true && isLiveLinked(businessId, a.phone))
    .map((a) => a.phone);
}

// On boot, reconnect every account whose stored flag says linked and// whose auth creds are still registered — so a restart / redeploy never
// silently kills the link and the owner never has to re-link. EVERY
// linked account is restored, not just the primary. Accounts without
// registered creds are skipped (nothing to reconnect with).
// A stale/invalid identity heals itself: Baileys closes it with
// loggedOut and the handler below wipes the auth + clears the flag.
async function restoreLinkedSessions() {
  let businesses = [];
  try { businesses = store.listBusinesses(); } catch (_) { return; }
  for (const b of businesses) {
    if (!b || !b.id) continue;
    const hadAccounts = Array.isArray(b.accounts) && b.accounts.length > 0;
    const accounts = restorableAccounts(b);
    // Persist a legacy migration (single-number record -> accounts[])
    // so the next boot does not have to re-derive it.
    if (!hadAccounts) {
      try { store.saveBusiness(b); } catch (_) {}
    }
    for (const account of accounts) {
      try {
        await startSocket(b.id, account.phone);
        console.log('Restored WhatsApp session for', b.id, account.phone);
      } catch (e) {
        console.error('Could not restore WhatsApp session for', b.id, account.phone, (e && e.message) || e);
      }
    }
  }
}

async function sendText(businessId, jid, text, phone) {
  const session = getSession(businessId, phone);
  // Only a fully linked session can send. A socket that is still waiting
  // for pairing accepts sendMessage() and then hangs indefinitely, which
  // froze lead confirmation — fail fast with the real reason instead.
  // No phone means the primary account's socket.
  if (!isLiveLinked(businessId, phone)) {
    throw new Error('WhatsApp not linked for this business');
  }
  try {
    return await session.sock.sendMessage(jid, { text });
  } catch (e) {
    // Bad-request on this addressing (see alternateJidFor): try the
    // other addressing once. No mapping means no alternate — rethrow
    // so the caller sees the original failure.
    if (!isBadRequestError(e)) throw e;
    let business = null;
    try { business = store.getBusiness(businessId); } catch (_) { business = null; }
    const altJid = alternateJidFor(business, jid);
    if (!altJid) throw e;
    console.error('sendText bad-request on', jid, '— trying alternate address', altJid);
    return session.sock.sendMessage(altJid, { text });
  }
}

// Lead-alert fallback (2026-12-10, Zaib): owner lead alerts must go out
// via ANY linked number, not the primary only. The primary 923438220191
// was down while 923114033546 was linked, so alerts failed even though
// a working number existed. sendText() above stays primary-only (the
// customer reply path) — this one tries every live-linked account in
// order until one sends. Candidate order: the preferred account first
// (the number the customer messaged, when the caller knows it), then
// the primary account, then the remaining linked accounts in
// accounts[] order. A failed candidate never throws a raw Baileys
// error — it is recorded and the next candidate is tried; only when
// every candidate fails does the last error surface, and when no
// account is live-linked at all the caller gets the plain reason.
async function sendTextViaAny(businessId, jid, text, preferredPhone) {
  const ordered = [];
  const add = (phone) => {
    const clean = String(phone || '').replace(/\D/g, '');
    if (!clean || ordered.includes(clean)) return;
    if (isLiveLinked(businessId, clean)) ordered.push(clean);
  };
  add(preferredPhone);
  let business = null;
  try { business = store.getBusiness(businessId); } catch (_) { business = null; }
  if (business) {
    const accounts = ensureAccounts(business);
    if (accounts.length) add(accounts[0].phone);
    for (const a of accounts) add(a.phone);
  } else {
    add(resolveAccountPhone(businessId));
  }
  if (!ordered.length) throw new Error('WhatsApp not linked for this business');
  let lastError = null;
  for (const phone of ordered) {
    try {
      const session = getSession(businessId, phone);
      const sent = await session.sock.sendMessage(jid, { text });
      return { phone, id: (sent && sent.key && sent.key.id) || null };
    } catch (e) {
      lastError = e;
      console.error('Lead alert send failed via', phone, '— trying next linked number:', (e && e.message) || e);
    }
  }
  // Every candidate failed on this addressing. Bad-request on the
  // address itself (2026-12-11, Gondal): the server refuses a session
  // fetch for that addressing while the alternate addressing holds a
  // working session — retry ONCE with the alternate JID via the FIRST
  // live-linked sender. No mapping means no alternate — rethrow the
  // last error as before.
  if (isBadRequestError(lastError)) {
    const altJid = alternateJidFor(business, jid);
    if (altJid) {
      const via = ordered[0];
      console.error('Lead alert bad-request on ' + jid + ' — trying alternate address ' + altJid + ' via ' + via);
      const session = getSession(businessId, via);
      const sent = await session.sock.sendMessage(altJid, { text });
      console.log('Lead alert sent via ' + via + ' to ' + altJid);
      return { phone: via, id: (sent && sent.key && sent.key.id) || null };
    }
  }
  throw lastError;
}

// Image twin of sendTextViaAny (2026-12-13, Worker D — payment proof
// forwarding): send a picture with a caption via ANY live-linked
// account, same candidate order (preferred first, then primary, then
// the rest in accounts[] order) and the same bad-request alternate-
// addressing retry. A failed candidate never throws a raw Baileys
// error — it is recorded and the next candidate is tried; only when
// every candidate fails does the last error surface.
async function sendImageViaAny(businessId, jid, buffer, caption, mimetype, preferredPhone) {
  const ordered = [];
  const add = (phone) => {
    const clean = String(phone || '').replace(/\D/g, '');
    if (!clean || ordered.includes(clean)) return;
    if (isLiveLinked(businessId, clean)) ordered.push(clean);
  };
  add(preferredPhone);
  let business = null;
  try { business = store.getBusiness(businessId); } catch (_) { business = null; }
  if (business) {
    const accounts = ensureAccounts(business);
    if (accounts.length) add(accounts[0].phone);
    for (const a of accounts) add(a.phone);
  } else {
    add(resolveAccountPhone(businessId));
  }
  if (!ordered.length) throw new Error('WhatsApp not linked for this business');
  let lastError = null;
  for (const phone of ordered) {
    try {
      const session = getSession(businessId, phone);
      const content = { image: buffer, caption };
      if (mimetype) content.mimetype = mimetype;
      const sent = await session.sock.sendMessage(jid, content);
      return { phone, id: (sent && sent.key && sent.key.id) || null };
    } catch (e) {
      lastError = e;
      console.error('Image send failed via', phone, '— trying next linked number:', (e && e.message) || e);
    }
  }
  if (isBadRequestError(lastError)) {
    const altJid = alternateJidFor(business, jid);
    if (altJid) {
      const via = ordered[0];
      console.error('Image send bad-request on ' + jid + ' — trying alternate address ' + altJid + ' via ' + via);
      const session = getSession(businessId, via);
      const content = { image: buffer, caption };
      if (mimetype) content.mimetype = mimetype;
      const sent = await session.sock.sendMessage(altJid, content);
      console.log('Image sent via ' + via + ' to ' + altJid);
      return { phone: via, id: (sent && sent.key && sent.key.id) || null };
    }
  }
  throw lastError;
}

// --- Payment proof flow (2026-12-13, Worker D) ----------------------
// See src/leads.js for the rules. The gap between the owner's "done"
// and the delivery to the customer: 10 seconds, with the typing
// indicator showing to the customer while it runs.
const PAYMENT_DELIVERY_GAP_MS = 10000;

// Handle one owner "done" message in the alert chat: confirm the most
// recent payment awaiting confirmation and deliver it to the customer
// after the gap. Returns true when the message was handled here (the
// caller must NOT brain-reply to it), false when it is an ordinary
// message that keeps the normal path. Only the owner number can
// confirm — a "done" from anyone else falls through untouched.
async function handleOwnerConfirmation(businessId, clean, sock, business, fromJid, msg, text) {
  if (!leads.isOwnerJid(business, fromJid)) return false;
  if (!leads.isOwnerDoneMessage(text)) return false;
  const ownerDigits = String(business.leadWhatsapp || '').replace(/\D/g, '');
  const pending = leads.findPendingPayment(businessId);
  if (!pending) {
    // The owner said "done" but no payment is waiting — say so
    // plainly in the same chat instead of brain-replying as if they
    // were a customer.
    try { await sock.sendMessage(fromJid, { text: 'No payment is waiting for confirmation right now.' }); } catch (e) { console.error('owner no-pending reply failed:', (e && e.message) || e); }
    activity.recordActivity(businessId, { type: 'payment', step: 'confirm-no-pending', by: ownerDigits });
    return true;
  }
  const ownerNote = leads.ownerDoneDetails(text);
  // The owner's screenshot (if any) rides with the delivery.
  let ownerImage = null;
  if (msg.message && msg.message.imageMessage) {
    try {
      const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
      ownerImage = { buffer: buf, mimetype: msg.message.imageMessage.mimetype || '' };
    } catch (e) {
      console.error('Owner confirmation screenshot download failed — delivering text only:', (e && e.message) || e);
    }
  }
  leads.markPaymentConfirmed(businessId, pending.id, ownerNote);
  activity.recordActivity(businessId, { type: 'payment', step: 'confirmed', leadId: pending.id, by: ownerDigits, name: pending.customerName || '' });
  console.log('Payment confirmed by owner for lead', pending.id, '(customer', pending.customerNumber || pending.rawJid, ') — delivering in 10s');
  // 10-second gap, typing indicator showing to the customer.
  const customerJid = replyJidFor(business, pending.rawJid);
  const stopTyping = startTyping(sock, customerJid);
  try { await sleep(PAYMENT_DELIVERY_GAP_MS); } finally { stopTyping(); }
  const deliveryText = leads.resolveDeliveryText(business, pending);
  if (!deliveryText && !ownerImage) {
    // Neither the owner's "done" nor the taught message has delivery
    // text — do NOT deliver. Tell the owner in the alert chat and
    // leave the payment waiting for their text (a later "done" with
    // details retries it).
    leads.markPaymentDeliveryMissing(businessId, pending.id);
    activity.recordActivity(businessId, { type: 'payment', step: 'delivery-missing', leadId: pending.id });
    console.log('Delivery text missing for lead', pending.id, '— asking the owner for it');
    try {
      await sock.sendMessage(fromJid, { text: `Delivery text is missing for ${pending.customerName || 'this customer'} (${pending.customerNumber || 'number not known'}) — I have nothing to send them. Reply "done" again with the delivery details (account / subscription) and I will send those.` });
    } catch (e) { console.error('owner delivery-missing reply failed:', (e && e.message) || e); }
    return true;
  }
  try {
    if (ownerImage) {
      await sendImageViaAny(businessId, customerJid, ownerImage.buffer, deliveryText || 'Your delivery is here.', ownerImage.mimetype || undefined, clean);
    } else {
      await sendTextViaAny(businessId, customerJid, deliveryText, clean);
    }
  } catch (e) {
    // Delivery failed — the payment stays awaiting confirmation, so a
    // later "done" retries it (the owner's note is saved on the lead).
    leads.markPaymentForwarded(businessId, pending.id);
    activity.recordActivity(businessId, { type: 'payment', step: 'delivery-failed', leadId: pending.id, error: String((e && e.message) || e).slice(0, 120) });
    console.error('Delivery failed for lead', pending.id, '— payment stays awaiting confirmation:', (e && e.message) || e);
    try {
      await sock.sendMessage(fromJid, { text: `Delivery to ${pending.customerName || 'the customer'} failed (${String((e && e.message) || e).slice(0, 100)}). The payment is still waiting — reply "done" again to retry.` });
    } catch (_) {}
    return true;
  }
  leads.markPaymentDelivered(businessId, pending.id);
  activity.recordActivity(businessId, { type: 'payment', step: 'delivered', leadId: pending.id, to: customerJid });
  console.log('Delivery sent to', customerJid, 'for lead', pending.id);
  try {
    await sock.sendMessage(fromJid, { text: `Delivered to ${pending.customerName || 'the customer'} (${pending.customerNumber || 'number not known'}).` });
  } catch (e) { console.error('owner delivered reply failed:', (e && e.message) || e); }
  return true;
}

// Handle one customer payment proof: record it on their active lead
// and forward it to the owner alert number. Returns true when a proof
// was found and handled. Runs AFTER the normal brain reply + lead
// capture, like the lead alert itself — the customer still gets their
// normal reply. Nothing happens when the Brain rule is OFF, when the
// sender has no active lead/order, or when the message is not a proof
// (then it was just an ordinary message).
async function handleCustomerPaymentProof(businessId, clean, business, fromJid, msg, text, hasMedia, hadConfirmedLead) {
  if (!leads.alertFlowEnabled(business)) return false;
  const lead = leads.findActiveLeadForSender(businessId, fromJid);
  if (!lead) return false;
  const proof = leads.classifyPaymentProof({
    text,
    hasImage: !!(msg.message && msg.message.imageMessage),
    lead,
    hadConfirmedLead,
  });
  if (!proof) return false;
  const ownerJid = leads.ownerAlertJid(business);
  if (!ownerJid) {
    console.error('Payment proof received for lead', lead.id, 'but no alert WhatsApp number is set — proof not forwarded');
    activity.recordActivity(businessId, { type: 'payment', step: 'forward-failed', leadId: lead.id, error: 'no alert WhatsApp number set' });
    leads.recordPaymentReceived(businessId, lead.id, proof);
    return true;
  }
  leads.recordPaymentReceived(businessId, lead.id, proof);
  activity.recordActivity(businessId, { type: 'payment', step: 'received', leadId: lead.id, from: fromJid, name: lead.customerName || '', kind: proof.kind });
  console.log('Payment proof received from', fromJid, 'kind', proof.kind, 'for lead', lead.id, '— forwarding to owner', ownerJid);
  const caption = leads.paymentAlertText(business, { ...lead, paymentAt: new Date().toISOString() }, proof);
  try {
    if (proof.kind === 'screenshot') {
      let buf = null;
      try {
        buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
      } catch (e) {
        console.error('Payment screenshot download failed — forwarding text alert instead:', (e && e.message) || e);
      }
      if (buf) {
        await sendImageViaAny(businessId, ownerJid, buf, caption, (msg.message.imageMessage && msg.message.imageMessage.mimetype) || undefined, clean);
      } else {
        await sendTextViaAny(businessId, ownerJid, caption + '\n(The screenshot could not be downloaded — ask the customer to send it again.)', clean);
      }
    } else {
      await sendTextViaAny(businessId, ownerJid, caption, clean);
    }
  } catch (e) {
    activity.recordActivity(businessId, { type: 'payment', step: 'forward-failed', leadId: lead.id, error: String((e && e.message) || e).slice(0, 120) });
    console.error('Payment proof forward to owner failed for lead', lead.id, '(payment stays received):', (e && e.message) || e);
    return true;
  }
  leads.markPaymentForwarded(businessId, lead.id);
  activity.recordActivity(businessId, { type: 'payment', step: 'forwarded', leadId: lead.id, to: ownerJid });
  return true;
}

async function disconnect(businessId, phone) {
  // Clear the stored linked flag FIRST, before touching the socket:
  // the board must never keep saying "already linked" for a dead
  // session just because the socket logout below threw or there was no
  // session at all (Zaib hit this 2026-11-21: disconnected + deleted,
  // yet every Get pairing code tap still answered "already linked").
  // Every step below is best-effort and can never stop the flag from
  // being cleared. Per NUMBER: only the named account is disconnected
  // (no phone = the primary) — the other accounts keep working.
  const business = store.getBusiness(businessId);
  const target = String(phone || '').replace(/\D/g, '') || primaryPhone(business);
  try {
    const entry = accountFor(business, target);
    if (entry) {
      entry.linked = false;
      entry.linkedAt = null;
    }
    syncPrimaryLinkFields(business);
    // No accounts at all (legacy record with a flag but no phone):
    // clear the flag directly — there is no entry to clear it through.
    if (!business.accounts.length && target === primaryPhone(business)) {
      business.linked = false;
      business.linkedAt = null;
    }
    store.saveBusiness(business);
  } catch (_) {}
  clearReconnect(businessId, target);
  pairingInFlight.delete(sessionKey(businessId, target));
  reconnectAttempts.delete(sessionKey(businessId, target));
  clearQr(businessId);
  const session = getSession(businessId, target);
  if (session.sock) {
    try { session.sock.ev.removeAllListeners('connection.update'); } catch (_) {}
    try { await session.sock.logout(); } catch (_) {}
  }
  sessions.delete(sessionKey(businessId, target));
  // Wipe the stored auth state too: a later link must start from a clean
  // identity, never from a logged-out one (see requestPairingCode).
  // ONLY this number's auth dir is wiped.
  wipeAccountAuthDir(businessId, target);
  return target;
}

// Permanent remove / logout (2026-12-10, Part 2, Zaib): the number is
// logged out FOREVER — it disconnects, its auth dir is wiped, and its
// accounts[] entry is deleted, so it never shows in /status or the
// admin overview again. Unlike disconnect() (temporary: the entry
// stays, stored-unlinked, and the number can be re-linked from the
// same entry), this drops the entry entirely. The number CAN be linked
// again later with a fresh pairing code — requestPairingCode re-creates
// the entry via ensureAccount.
//   - A missing account is a safe no-op: nothing is wiped, saved or
//     removed, and the (normalized) phone is still returned, so the
//     route can answer ok with the current accounts.
//   - Primary re-mirroring: if the removed account WAS the primary,
//     the next account becomes primary via syncPrimaryLinkFields; if
//     NO accounts remain, business.phone / linked / linkedAt are
//     cleared explicitly (syncPrimaryLinkFields returns early on an
//     empty accounts list, so it cannot do this itself). A dangling
//     primary is never left behind.
async function removeAccount(businessId, phone) {
  const business = store.getBusiness(businessId);
  const clean = String(phone || '').replace(/\D/g, '') || primaryPhone(business);
  if (!accountFor(business, clean)) return clean;
  // disconnect() does (a): it ends the live socket (logout), clears
  // reconnect / pairing state for this number only, clears the stored
  // linked flag, and wipes ONLY this number's auth dir. The entry
  // itself is still in accounts[] at this point, so a primary
  // account's legacy flat auth files are still wiped with it.
  await disconnect(businessId, clean);
  const updated = store.getBusiness(businessId);
  updated.accounts = ensureAccounts(updated).filter((a) => a.phone !== clean);
  if (updated.accounts.length) {
    syncPrimaryLinkFields(updated);
  } else {
    updated.phone = '';
    updated.linked = false;
    updated.linkedAt = null;
  }
  store.saveBusiness(updated);
  return clean;
}

module.exports = { requestPairingCode, requestQrCode, getQr, setQr, clearQr, getSession, sendText, sendTextViaAny, sendImageViaAny, PAYMENT_DELIVERY_GAP_MS, disconnect, removeAccount, pairingVerdictFromFrame, handleIncoming, globalDoNotReply, humanDelayMs, sendHumanLike, startTyping, beginTypingAfterReadPause, waitForMinTyping, READ_PAUSE_MS, MIN_TYPING_MS, MAX_REPLY_WAIT_MS, normalizeReplyDelay, replyDelayMs, MAX_REPLY_DELAY_MS, receiptStatusName, replyJidFor, alternateJidFor, isConfirmedOrder, teamLineFor, findAgreedPrice, isLiveLinked, liveSenderPhones, restoreLinkedSessions, scheduleReconnect, markSocketDead, isConnectionDeadError, isBadRequestError, isBaileysSendRetryError, endPreviousSocket, waitForLiveSocket, reconnectDelayMs, checkSocketLiveness, clearReconnect, sessions, reconnectAttempts, reconnectTimers, pairingInFlight, resetBrokenSession, wrapDecryptForSessionReset, sessionIdForJid, SESSION_RESET_MIN_GAP_MS, lastSessionReset, sessionKey, authDir, resolveAuthDir, wipeAccountAuthDir, ensureAccounts, accountFor, ensureAccount, primaryPhone, setAccountLinked, syncPrimaryLinkFields, resolveAccountPhone, recordLogout, accountStatus, accountsStatus, restorableAccounts, attachHandlers, isRegistered };
