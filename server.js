// Musa WhatsApp Bot Platform — Express server.
// Dashboard: public/index.html + public/app.js + public/style.css
// Sections (in order): 1. WhatsApp Connect (pairing code + status)
//   2. Business Prompt / Plan  3. Media Upload  4. Lead Notification Settings
//   5. Leads (list + confirm -> forward by email + WhatsApp)
// API: /api/business/:id/*  — see README.md for the full list.
// Run: npm install && cp .env.example .env  (fill in keys) && npm start
'use strict';

// CRYPTO POLYFILL (2026-11-20, "Error: crypto is not defined" on Railway):
// Railway runs Node 18 and installs Baileys WITHOUT the local lockfile, so
// ^6.7.18 resolved to 6.17.16, whose lib/Utils/crypto.js calls bare
// `crypto.subtle` (WebCrypto global) — that bare name does not exist on
// Node 18, so every pairing-code request died with "crypto is not defined"
// BEFORE any code was issued (no lockout was burned). Define the global
// from Node's own webcrypto BEFORE anything requires Baileys, so the bare
// name resolves on any Node >= 16. (Baileys is also pinned to exact 6.7.24
// in package.json, which uses globalThis.crypto instead.)
if (typeof globalThis.crypto === 'undefined') {
  try { globalThis.crypto = require('crypto').webcrypto; } catch (_) {}
}

require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode'); // server-side QR rendering (no third-party QR service)
const path = require('path');
const fs = require('fs');
const store = require('./src/store');
const whatsapp = require('./src/whatsapp');
const activity = require('./src/activity');
const numberPool = require('./src/number-pool');
const conversations = require('./src/conversations');
const stats = require('./src/stats');
const leads = require('./src/leads');
const ai = require('./src/ai');
const linkSetup = require('./src/linkSetup');
const bulk = require('./src/bulk');
const clients = require('./src/clients');
const channels = require('./src/channels');
const access = require('./src/access');
const adminAuth = require('./src/admin-auth');
const firebase = require('./src/firebase');
const userAuth = require('./src/user-auth');
const userScope = require('./src/user-scope');
const voiceReply = require('./src/voice-reply');
const crypto = require('crypto');

// Board-leads import (Campaigns v2, 2026-12-11): src/board-leads.js
// is Worker B's module — parseBoardLeads(data) and fetchBoardLeads().
// Loaded lazily so a missing module never crashes boot: the import
// route answers 503 until the module lands. Never stubbed here.
let boardLeadsModule = null;
let boardLeadsMissing = false;
function loadBoardLeads() {
  if (boardLeadsModule) return boardLeadsModule;
  if (boardLeadsMissing) return null;
  try {
    boardLeadsModule = require('./src/board-leads');
    return boardLeadsModule;
  } catch (_) {
    boardLeadsMissing = true;
    return null;
  }
}
const { execFile } = require('child_process');
const os = require('os');

// Facebook Brain seeding (2026-12-13, Worker C owns src/facebook-brain.js):
// loaded lazily so a missing module never crashes boot — the seed
// route answers 503 until the module lands. Never stubbed here.
let facebookBrainModule = null;
let facebookBrainMissing = false;
function loadFacebookBrain() {
  if (facebookBrainModule) return facebookBrainModule;
  if (facebookBrainMissing) return null;
  try {
    facebookBrainModule = require('./src/facebook-brain');
    return facebookBrainModule;
  } catch (_) {
    facebookBrainMissing = true;
    return null;
  }
}

// CRASH GUARD (2026-12-11, live incident 2026-12-10 22:01:25 PKT):
// Baileys retries a failed decrypt in a fire-and-forget promise
// (messages-recv sendRetryRequest -> requestPlaceholderResend ->
// relayMessage -> assertSessions). When WhatsApp answers that with
// 400 bad-request, the rejection is unhandled and Node exits — the
// whole bot dies for every customer. A Baileys send/retry rejection
// must never kill the process: log it and keep running. Anything
// that is NOT a Baileys send/retry error still exits, so an unknown
// bug fails loud instead of hiding.
process.on('unhandledRejection', (reason) => {
  if (whatsapp.isBaileysSendRetryError(reason)) {
    console.error('Baileys send/retry error (kept alive):', (reason && reason.message) || reason);
    return;
  }
  console.error('Unhandled rejection (not a Baileys send/retry error) — exiting:', (reason && reason.message) || reason);
  process.exit(1);
});

const app = express();
const PORT = process.env.PORT || 3000;
const UPLOAD_ROOT = path.join(store.DATA_DIR, 'uploads');

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
// Private live-activity page (2026-11-22, Zaib): /activity.html is
// unlisted — no link to it anywhere on the board — and token-gated.
// A missing or wrong token gets a plain 404, never a hint it exists.
// This MUST run before express.static, or the file would be served
// without the check.
app.use((req, res, next) => {
  if (req.path !== '/activity.html') return next();
  const business = store.getBusiness(businessId(req));
  // The activity token gates this page as before; a logged-in admin
  // session (username + password login, src/admin-auth.js) opens it
  // too — same gate family, same owner.
  if (!activity.activityTokenMatches(business, String(req.query.t || '')) && !adminAuth.verifySessionToken(String(req.query.t || ''))) return res.status(404).send('Not found');
  next();
});
// Admin page (2026-11-23, Zaib; access control 2026-12-13): /admin.html
// is unlisted and served WITHOUT a token gate, because the request-
// access screen must be reachable by users who do not have the admin
// token yet. The page HTML itself leaks no data: the in-page JS gate
// shows either the request-access screen or the admin panel, and every
// data route behind it is protected by adminAccessGate (admin token OR
// approved device token). /activity.html stays token-gated above.
app.use(express.static(path.join(__dirname, 'public')));
app.use('/media', express.static(UPLOAD_ROOT));

// Ownership (2026-12-13, Firebase auth, src/user-scope.js): one
// middleware on the whole /api/business/:id/* prefix. A normal user
// touching a business they do not own gets 403; super-admin and
// anonymous pass through unchanged in this phase (see user-scope.js
// — anonymous lockdown is phase 2, not here).
app.use('/api/business/:id', userScope.requireOwnership);

function businessId(req) {
  return String(req.params.id || req.query.businessId || 'musa-social-store').trim() || 'musa-social-store';
}

function cleanPhone(v) {
  return String(v || '').replace(/\D/g, '');
}

// Normalize a phone number BEFORE validation: strip spaces, dashes and
// a leading '+' (cleanPhone does that), then turn Pakistani local
// numbers into international form — 03114033546 -> 923114033546,
// 3114033546 -> 923114033546. A number already in international form
// (923...) passes through unchanged.
function normalizePhone(v) {
  let d = cleanPhone(v);
  if (d.length === 11 && d.startsWith('03')) d = '92' + d.slice(1);
  else if (d.length === 10 && d.startsWith('3')) d = '92' + d;
  return d;
}

// --- Health ---
app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

// --- Firebase auth (2026-12-13, Worker A) ---------------------------
// Sign-in is Firebase (Google / Facebook) on the client; the server
// only ever sees a Firebase ID token, verifies it with Firebase
// Admin, and mints its own platform session token (src/admin-auth.js
// — the same token family the admin login uses, carrying uid + role).
// Nothing here returns a secret: /api/auth/config exposes only the
// public web config, and the service account never leaves the server.

// Public Firebase web config for the sign-in pages. The values are
// public client keys (safe to ship to the browser); the service
// account is never included. From FIREBASE_WEB_CONFIG_JSON, or the
// individual FIREBASE_API_KEY / FIREBASE_AUTH_DOMAIN /
// FIREBASE_PROJECT_ID / FIREBASE_STORAGE_BUCKET /
// FIREBASE_MESSAGING_SENDER_ID / FIREBASE_APP_ID vars.
function firebaseWebConfig() {
  const pick = (p) => {
    if (!p || typeof p !== 'object') return null;
    const out = {};
    if (p.apiKey) out.apiKey = String(p.apiKey);
    if (p.authDomain) out.authDomain = String(p.authDomain);
    if (p.projectId) out.projectId = String(p.projectId);
    if (p.storageBucket) out.storageBucket = String(p.storageBucket);
    if (p.messagingSenderId) out.messagingSenderId = String(p.messagingSenderId);
    if (p.appId) out.appId = String(p.appId);
    return Object.keys(out).length ? out : null;
  };
  const json = process.env.FIREBASE_WEB_CONFIG_JSON;
  if (json) {
    try { return pick(JSON.parse(json)); } catch (_) { return null; }
  }
  return pick({
    apiKey: process.env.FIREBASE_API_KEY,
    authDomain: process.env.FIREBASE_AUTH_DOMAIN,
    projectId: process.env.FIREBASE_PROJECT_ID,
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
    appId: process.env.FIREBASE_APP_ID,
  });
}

app.get('/api/auth/config', (req, res) => {
  res.json({ configured: firebase.isConfigured(), webConfig: firebaseWebConfig() });
});

// Exchange a Firebase ID token for a platform session token.
// Rate limit reuses the admin-login pattern: max 5 failed
// verifications per IP per 15 minutes, then a temporary 429.
app.post('/api/auth/session', async (req, res) => {
  const key = adminAuth.clientKey(req);
  const lock = adminAuth.loginLockStatus(key);
  if (lock.locked) {
    return res.status(429).json({
      error: 'Too many failed sign-in attempts — try again in ' + Math.ceil(lock.retryAfterSeconds / 60) + ' minute(s).',
      retryAfterSeconds: lock.retryAfterSeconds,
    });
  }
  if (!firebase.isConfigured()) {
    return res.status(503).json({ error: 'FIREBASE_NOT_CONFIGURED', message: 'Authentication is not set up yet — the server has no Firebase service account.' });
  }
  const idToken = String((req.body || {}).idToken || '').trim();
  if (!idToken) return res.status(400).json({ error: 'idToken is required' });
  let decoded;
  try {
    decoded = await firebase.verifyIdToken(idToken);
  } catch (e) {
    adminAuth.recordFailedLogin(key);
    return res.status(401).json({ error: 'Invalid or expired sign-in token — please sign in again.' });
  }
  adminAuth.clearFailedLogins(key);
  const uid = String(decoded.uid || '');
  if (!uid) return res.status(401).json({ error: 'Invalid or expired sign-in token — please sign in again.' });
  const provider = decoded.firebase && decoded.firebase.sign_in_provider ? String(decoded.firebase.sign_in_provider) : null;
  let record = null;
  try {
    record = await userAuth.ensureUserRecord(uid, {
      email: decoded.email || null,
      name: decoded.name || null,
      photoURL: decoded.picture || null,
      providers: provider ? [provider] : [],
    });
  } catch (e) {
    console.error('ensureUserRecord failed:', (e && e.message) || e);
  }
  const role = (record && record.role) || 'user';
  const session = adminAuth.mintSession({ uid, role });
  res.json({
    sessionToken: session.token,
    expiresAt: session.expiresAt,
    uid,
    email: (record && record.email) || decoded.email || null,
    name: (record && record.name) || decoded.name || null,
    role,
    mustChangePassword: false,
  });
});

// Log out: revoke this platform session token. Always succeeds — a
// missing or already-revoked token is still "logged out".
app.post('/api/auth/logout', (req, res) => {
  adminAuth.revokeSession(userScope.bearerToken(req));
  res.json({ ok: true });
});

// Who am I: the signed-in user's record + the businesses they own.
// Role 'admin' sees every business. 401 without a valid user session
// (a super-admin session has no uid and is not a user session).
app.get('/api/auth/me', async (req, res) => {
  const info = adminAuth.getSessionInfo(userScope.bearerToken(req));
  if (!info || !info.uid) return res.status(401).json({ error: 'Sign in required.' });
  let record = null;
  try { record = await userAuth.getUserRecord(info.uid); } catch (_) { /* Firestore unavailable — session info still answers */ }
  const role = info.role || (record && record.role) || 'user';
  const all = store.listBusinesses();
  const mine = role === 'admin' ? all : all.filter((b) => b && b.ownerUid === info.uid);
  res.json({
    uid: info.uid,
    email: (record && record.email) || null,
    name: (record && record.name) || null,
    photoURL: (record && record.photoURL) || null,
    role,
    businesses: mine.map((b) => ({ id: b.id, name: b.name || '' })),
  });
});

// Create a business, owned by the caller. Super-admin-created
// businesses get ownerUid null (legacy). Name is required, max 80
// characters; the id is a URL slug from the name, unique-ified with
// a short random suffix when the slug is taken.
app.post('/api/businesses', (req, res) => {
  const caller = userScope.resolveCaller(req);
  if (caller.type === 'anonymous') return res.status(401).json({ error: 'Sign in required.' });
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: 'Enter a business name.' });
  if (name.length > 80) return res.status(400).json({ error: 'Business name must be at most 80 characters.' });
  let slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'business';
  const taken = new Set(store.listBusinesses().map((b) => b.id));
  while (taken.has(slug)) slug = slug.replace(/-[0-9a-f]{6}$/, '') + '-' + crypto.randomBytes(3).toString('hex');
  const business = store.getBusiness(slug);
  business.name = name;
  business.ownerUid = caller.type === 'user' ? caller.uid : null;
  store.saveBusiness(business);
  res.json({ id: business.id, name: business.name });
});

// --- Super-admin user management (Firebase users) -----------------
// Gated by adminTokenOk, like every other /api/admin/* route: a
// missing/wrong token gets a plain 404, never a hint the data exists.

app.get('/api/admin/users', async (req, res) => {
  if (!adminTokenOk(req)) return res.status(404).json({ error: 'Not found' });
  if (!firebase.isConfigured()) return res.json({ configured: false, users: [] });
  try {
    const users = await userAuth.listUserRecords();
    res.json({ configured: true, users });
  } catch (e) {
    console.error('listUserRecords failed:', (e && e.message) || e);
    res.status(500).json({ error: 'Could not list users.' });
  }
});

app.post('/api/admin/users/:uid/disable', async (req, res) => {
  if (!adminTokenOk(req)) return res.status(404).json({ error: 'Not found' });
  try {
    const updated = await userAuth.setUserDisabled(String(req.params.uid || ''), true);
    if (!updated) return res.status(404).json({ error: 'Unknown user' });
    res.json({ ok: true });
  } catch (e) {
    if (e && e.code === 'FIREBASE_NOT_CONFIGURED') return res.status(503).json({ error: 'FIREBASE_NOT_CONFIGURED' });
    console.error('disable user failed:', (e && e.message) || e);
    res.status(500).json({ error: 'Could not disable user.' });
  }
});

app.post('/api/admin/users/:uid/enable', async (req, res) => {
  if (!adminTokenOk(req)) return res.status(404).json({ error: 'Not found' });
  try {
    const updated = await userAuth.setUserDisabled(String(req.params.uid || ''), false);
    if (!updated) return res.status(404).json({ error: 'Unknown user' });
    res.json({ ok: true });
  } catch (e) {
    if (e && e.code === 'FIREBASE_NOT_CONFIGURED') return res.status(503).json({ error: 'FIREBASE_NOT_CONFIGURED' });
    console.error('enable user failed:', (e && e.message) || e);
    res.status(500).json({ error: 'Could not enable user.' });
  }
});

app.post('/api/admin/users/:uid/revoke', async (req, res) => {
  if (!adminTokenOk(req)) return res.status(404).json({ error: 'Not found' });
  const uid = String(req.params.uid || '');
  if (firebase.isConfigured()) {
    try { await userAuth.revokeUserTokens(uid); } catch (_) { /* unknown Firebase user — platform sessions are still revoked below */ }
  }
  adminAuth.revokeSessionsForUid(uid);
  res.json({ ok: true });
});

// --- Facebook Brain seeding (Worker C module, wired here) ----------
// Bearer user session who owns the business, or super-admin. The
// access token is used for the Graph calls only — never stored,
// never logged, never put in the business object or the reply.
app.post('/api/business/:id/facebook/seed', async (req, res) => {
  const caller = userScope.resolveCaller(req);
  if (caller.type === 'anonymous') return res.status(401).json({ error: 'Sign in required.' });
  const id = businessId(req);
  const existing = store.listBusinesses().find((b) => b && b.id === id);
  if (!existing) return res.status(404).json({ error: 'Business not found' });
  if (caller.type === 'user' && existing.ownerUid && existing.ownerUid !== caller.uid) {
    return res.status(403).json({ error: 'Not your business' });
  }
  const accessToken = String((req.body || {}).accessToken || '').trim();
  if (!accessToken) return res.status(400).json({ error: 'Facebook access token is required.' });
  const fb = loadFacebookBrain();
  if (!fb || typeof fb.seedFromFacebook !== 'function') {
    return res.status(503).json({ error: 'FACEBOOK_SEED_UNAVAILABLE' });
  }
  const business = store.getBusiness(id);
  try {
    const result = await fb.seedFromFacebook({ business, accessToken });
    store.saveBusiness(business);
    res.json(result);
  } catch (e) {
    const status = (e && e.status) || 500;
    res.status(status).json({ error: String((e && e.message) || e) });
  }
});

// --- 1. WhatsApp Connect: REAL pairing code from Baileys, in real time ---
// The code comes from sock.requestPairingCode(phone) — never invented here.
// If Baileys fails, the real error is returned and NO code is shown.
app.post('/api/business/:id/pairing-code', async (req, res) => {
  try {
    const id = businessId(req);
    const phone = normalizePhone((req.body || {}).phone);
    if (!phone || phone.length < 10 || phone.length > 15) return res.status(400).json({ error: 'Valid phone number is required, 10-15 digits, e.g. 923106865269' });
    // Refuse ONLY when THIS number is live-linked. The stored flag
    // survives restarts and a failed disconnect, so it can say "linked"
    // while no session exists — refusing on it made re-linking
    // impossible (Zaib hit this 2026-11-21: NOT LINKED on screen, yet
    // "already linked" on every Get pairing code tap, for a new number
    // AND the old one). A stale flag for THIS number is cleared inside
    // requestPairingCode and the code is generated normally. Another
    // number being linked is NOT a conflict — one business can pair
    // multiple numbers (2026-11-26).
    if (whatsapp.isLiveLinked(id, phone)) return res.status(409).json({ error: 'WhatsApp number ' + phone + ' is already linked for this business. Disconnect that number first to link a different number.' });
    const code = await whatsapp.requestPairingCode(id, phone);
    res.json({
      phone,
      pairingCode: code,
      expiresInSeconds: 60,
      instructions: 'Phone: WhatsApp > Linked Devices > Link a device > Link with phone number, then enter this code within 60 seconds.',
    });
  } catch (e) {
    // Pairing errors carry their own HTTP status: 429 = rate-limited or
    // asked too soon (wait, do NOT retry — retrying extends WhatsApp's
    // limit), 409 = a code is already being requested or already linked.
    // A plain 500 would hide the wait time from the board.
    const status = e.status || (/already linked/i.test(String(e.message || '')) ? 409 : 500);
    res.status(status).json({ error: String(e.message || e) });
  }
});

// --- 1b. WhatsApp Connect via QR code (2026-12-13, Zaib) ---
// Same session restore as the pairing code, minus the code request:
// POST /connect-qr starts a socket for this number WITHOUT requesting
// a pairing code, so Baileys emits a QR. The phone number is still
// required — it keys the per-account auth dir, exactly as in pairing.
// GET /qr returns the latest QR as a PNG data URL rendered locally
// with the `qrcode` package (never a third-party QR service). 404
// when no QR is currently held: no session starting, already linked,
// or the socket died / the QR expired. Baileys re-emits a fresh QR
// when the old one expires and the stored value is replaced, so the
// page polls this endpoint and refreshes the image.
app.post('/api/business/:id/connect-qr', async (req, res) => {
  try {
    const id = businessId(req);
    const phone = normalizePhone((req.body || {}).phone);
    if (!phone || phone.length < 10 || phone.length > 15) return res.status(400).json({ error: 'Valid phone number is required, 10-15 digits, e.g. 923106865269' });
    if (whatsapp.isLiveLinked(id, phone)) return res.status(409).json({ error: 'WhatsApp number ' + phone + ' is already linked for this business. Disconnect that number first to link a different number.' });
    const out = await whatsapp.requestQrCode(id, phone);
    if (out.linked) return res.json({ ok: true, phone, started: true, linked: true, instructions: 'This number is already linked — no QR code needed.' });
    res.json({
      ok: true,
      phone,
      started: true,
      linked: false,
      instructions: 'Phone: WhatsApp > Linked Devices > Link a device, then scan the QR code.',
    });
  } catch (e) {
    const status = e.status || (/already linked/i.test(String(e.message || '')) ? 409 : 500);
    res.status(status).json({ error: String(e.message || e) });
  }
});

app.get('/api/business/:id/qr', async (req, res) => {
  const entry = whatsapp.getQr(businessId(req));
  if (!entry) return res.status(404).json({ error: 'No QR code available right now — tap "Show QR code" to start a new QR session, or link with a pairing code instead.' });
  try {
    const dataUrl = await QRCode.toDataURL(entry.qr, { width: 256, margin: 1 });
    res.json({ qr: dataUrl, format: 'data-url', phone: entry.phone || null, updatedAt: entry.updatedAt, hasQr: true });
  } catch (e) {
    res.status(500).json({ error: 'Could not render the QR code — please try again.' });
  }
});

// --- LID -> phone number mapping (2026-11-22, Zaib): replies to a
// LID can land in a different chat thread than the one the customer
// watches — the receipts proved 14 old replies sit READ on the phone
// while the watched chat shows none of them. When the owner knows a
// customer's real phone number, set it here and the bot replies to
// the phone-number chat instead (see replyJidFor in src/whatsapp.js).
app.post('/api/business/:id/lid-phone', async (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const lid = String((req.body || {}).lid || '').replace(/\D/g, '');
  const phone = normalizePhone((req.body || {}).phone);
  if (!lid || !phone || phone.length < 10 || phone.length > 15) return res.status(400).json({ error: 'lid (digits) and a valid phone number are required' });
  business.lidToPhone = business.lidToPhone || {};
  business.lidToPhone[lid] = phone;
  store.saveBusiness(business);
  res.json({ ok: true, lid, phone, replyJid: phone + '@s.whatsapp.net' });
});

app.get('/api/business/:id/status', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const session = whatsapp.getSession(id);
  // LIVE ONLY: the stored business.linked flag survives restarts, so it
  // can say "linked" while the socket is dead. The board must show the
  // live socket — linked only while a real connection is open.
  const linked = whatsapp.isLiveLinked(id);
  const liveStatus = linked ? 'linked' : (session.status === 'linked' ? 'disconnected' : (session.status || 'not-linked'));
  // Multi-account (2026-11-26): linkedNumbers / accounts list EVERY
  // linked number on this business with its own live truth — the
  // stored phone and the last connected number can differ (verified
  // 26 Nov), so status is built from the live sockets, not the stored
  // phone. The top-level linked / whatsappStatus / pairingCode fields
  // still describe the PRIMARY account, for old clients.
  const accounts = whatsapp.accountsStatus(business);
  const qrEntry = whatsapp.getQr(id);
  res.json({
    business: activity.publicBusiness(business),
    whatsappStatus: liveStatus,
    linked,
    pairingCode: session.pairingCode || null,
    pairingExpiresAt: session.pairingExpiresAt || null,
    hasQr: !!qrEntry,
    qrUpdatedAt: qrEntry ? qrEntry.updatedAt : null,
    linkedNumbers: accounts,
    accounts,
    lastLogout: business.lastLogout || null,
  });
});

// --- 7. Private live activity (2026-11-22, Zaib) ---
// What the owner used to see only in the Railway logs: link status,
// recent senders, messages received (short previews only), replies
// sent with delivery state, and connect / disconnect / Bad MAC /
// session-reset events. Token-gated: a missing or wrong token gets a
// plain 404, never a hint the page or the data exists. The token
// itself is never in the response.
app.get('/api/business/:id/activity', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  // The per-business activity token gates this as before; a logged-in
  // admin session (username + password login) opens it too.
  if (!activity.activityTokenMatches(business, String(req.query.t || '')) && !adminAuth.verifySessionToken(String(req.query.t || ''))) return res.status(404).json({ error: 'Not found' });
  const session = whatsapp.getSession(id);
  const linked = whatsapp.isLiveLinked(id);
  const events = activity.getActivityEvents(id);
  const users = activity.summarizeActivityUsers(events, business);
  res.json({
    business: { id: business.id, name: business.name },
    businessType: activity.activityBusinessType(business),
    totals: activity.activityTotals(events, users),
    linked,
    phone: business.phone || '',
    linkedAt: business.linkedAt || null,
    whatsappStatus: linked ? 'linked' : (session.status === 'linked' ? 'disconnected' : (session.status || 'not-linked')),
    users,
    events,
  });
});

// One-time token bootstrap: mints the activity token ONLY when the
// business has none yet, and returns it ONCE (with the private page
// link). After that the endpoint 404s and reveals nothing — the token
// can never be read back through the board. Call it once, right after
// deploying, and hand the link to the owner directly.
app.post('/api/business/:id/activity/token', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  if (business.activityToken) return res.status(404).json({ error: 'Not found' });
  const token = activity.ensureActivityToken(business);
  console.log('Activity token created for', id, '(one-time mint — the token itself is never logged)');
  res.json({ token, url: '/activity.html?businessId=' + encodeURIComponent(id) + '&t=' + token });
});

// --- 8. Number pool + admin overview (2026-11-23, Zaib) ---
// The owner keeps a pool of WhatsApp numbers (number-pool.json). A
// business claims ONE number from the pool and that number becomes its
// own WhatsApp number (business.phone). Claiming is NOT linking — the
// number still has to be linked on the Connect page with a pairing
// code. All admin endpoints are gated on the owner's activity token:
// a missing or wrong token gets a plain 404, never a hint the data
// exists. The token itself is never in any response. Claim / release
// handlers are synchronous read-check-write in one handler, which is
// atomic in Node's single thread.
// Admin token helper: the token lives on the 'musa-social-store'
// business record, checked against ?t=. A logged-in admin session
// (username + password login, src/admin-auth.js) has exactly the same
// powers as the private link token: it is accepted here as ?t= or
// X-Device-Token, so every adminTokenOk / adminAccessGate route works
// for a logged-in admin too. Approved-device tokens are NOT accepted
// here — they only pass adminAccessGate, as before.
function adminTokenOk(req) {
  const owner = store.getBusiness('musa-social-store');
  if (activity.activityTokenMatches(owner, String(req.query.t || ''))) return true;
  const t = String(req.query.t || req.headers['x-device-token'] || '');
  return !!adminAuth.verifySessionToken(t);
}

// Device access (2026-12-13, Worker A): an admin-gated route also
// accepts an approved device's token (?t= or X-Device-Token) for the
// business the route belongs to. Returns 'admin' when the owner's
// activity token matches (exactly today's behaviour), 'device' when
// the token is an approved device's, 'forbidden' when it belongs to a
// KNOWN device that is not approved (pending / denied / revoked), and
// 'none' otherwise. adminAccessGate enforces it: admin/device proceed,
// forbidden gets a plain 403, none gets today's plain 404.
function adminAccessOk(req, business) {
  if (adminTokenOk(req)) return 'admin';
  const token = String(req.query.t || req.headers['x-device-token'] || '');
  if (!token) return 'none';
  const user = access.findAccessUserByToken(business, token);
  if (!user) return 'none';
  return user.status === 'approved' ? 'device' : 'forbidden';
}

function adminAccessGate(req, res, business) {
  const level = adminAccessOk(req, business);
  if (level === 'admin' || level === 'device') return true;
  if (level === 'forbidden') {
    res.status(403).json({ error: 'Access not approved by the admin yet' });
    return false;
  }
  res.status(404).json({ error: 'Not found' });
  return false;
}

// Numbers held by ANY business as an account phone, business.phone or
// a claimed number — shared by GET /available and POST /claim-many, so
// both agree on what "available" means. A number linked as an account
// without a pool claim (e.g. 923217826199) is held too and must never
// be offered or handed out.
function heldPoolPhones() {
  const held = new Set();
  for (const b of store.listBusinesses()) {
    for (const v of [b.phone, b.claimedPhone, ...(Array.isArray(b.claimedPhones) ? b.claimedPhones : [])]) {
      const d = String(v || '').replace(/\D/g, '');
      if (d) held.add(d);
    }
    for (const a of (Array.isArray(b.accounts) ? b.accounts : [])) {
      const d = String((a && a.phone) || '').replace(/\D/g, '');
      if (d) held.add(d);
    }
  }
  return held;
}

// Numbers still free to claim, in the order they were added. No token:
// the Connect page needs this list to offer a claim. A number held by
// ANY business as an account phone, business.phone or a claimed
// number is NEVER available — a number linked as an account without a
// pool claim (e.g. 923217826199) must not show up here.
app.get('/api/pool/available', (req, res) => {
  const pool = numberPool.loadPool();
  const held = heldPoolPhones();
  res.json({ available: (pool.numbers || []).filter((n) => n.status === 'available' && !held.has(String(n.phone || '').replace(/\D/g, ''))).map((n) => n.phone) });
});

// Which number this business claimed (if any), and its own number.
app.get('/api/business/:id/pool/claim', (req, res) => {
  const business = store.getBusiness(businessId(req));
  res.json({ claimedPhone: business.claimedPhone || null, claimedPhones: business.claimedPhones || (business.claimedPhone ? [business.claimedPhone] : []), phone: business.phone || '' });
});

// Claim one pool number for this business. A failed claim is a 409
// with the reason; a second claim while one is held is ALLOWED now —
// one number per ACCOUNT, not per business (2026-11-26) — but a number
// claimed by another business stays unavailable (exclusive take).
app.post('/api/business/:id/pool/claim', (req, res) => {
  const id = businessId(req);
  const pool = numberPool.loadPool();
  const business = store.getBusiness(id);
  const result = numberPool.claimNumber(pool, business, (req.body || {}).phone);
  if (!result.ok) return res.status(409).json({ error: result.error });
  numberPool.savePool(pool);
  store.saveBusiness(business);
  res.json({ ok: true, phone: result.phone, claimedPhone: result.phone, claimedPhones: business.claimedPhones || [result.phone] });
});

// Claim up to `count` pool numbers at once, in pool order (2026-12-11).
// Fewer available than requested still succeeds with what exists
// (claimed.length < requested); a bad count is a 400.
app.post('/api/business/:id/pool/claim-many', (req, res) => {
  const id = businessId(req);
  const pool = numberPool.loadPool();
  const business = store.getBusiness(id);
  // The held set is passed in so claimNumbers never hands out a number
  // another business already holds (e.g. linked as an account without
  // a pool claim) and the returned `available` agrees with GET
  // /available (2026-12-11, BUG-1: the raw pool-status count included
  // held numbers and disagreed with GET /available).
  const result = numberPool.claimNumbers(pool, business, (req.body || {}).count, [...heldPoolPhones()]);
  if (!result.ok) return res.status(400).json({ error: result.error });
  numberPool.savePool(pool);
  store.saveBusiness(business);
  res.json({ ok: true, claimed: result.claimed, claimedPhones: business.claimedPhones || [], available: result.available });
});

// User release (2026-11-26, Zaib): a business releases ONE of its own
// claimed numbers back to the pool, from the Connect page. Only the
// business that claimed the number can release it; a number that is
// live-linked right now is refused with a 409 — disconnect it first,
// then release it (same isLiveLinked guard as the admin release, per
// number). Disconnecting does NOT auto-release: the claim stays until
// the user taps Release here. After a release the number is free for
// any business to claim again.
app.post('/api/business/:id/pool/claim/release', (req, res) => {
  const id = businessId(req);
  const phone = numberPool.normalizePoolPhone((req.body || {}).phone);
  const pool = numberPool.loadPool();
  const business = store.getBusiness(id);
  const entry = (pool.numbers || []).find((n) => n.phone === phone);
  if (!entry || entry.status !== 'claimed') return res.status(409).json({ error: 'Number is not claimed' });
  if (entry.claimedBy !== id) return res.status(409).json({ error: 'This number was claimed by another business' });
  if (whatsapp.isLiveLinked(id, phone)) {
    return res.status(409).json({ error: 'This number is linked right now — disconnect it first, then release it.' });
  }
  const result = numberPool.releaseNumber(pool, business, phone);
  if (!result.ok) return res.status(409).json({ error: result.error });
  numberPool.savePool(pool);
  store.saveBusiness(business);
  res.json({ ok: true, phone: result.phone, claimedPhones: business.claimedPhones || [] });
});

// Admin overview: every business (live link status + activity totals,
// same live-status logic as the /status route) plus the pool, the
// upload history, and the dashboard totals — every number from real
// stored data, nothing invented.
app.get('/api/admin/overview', (req, res) => {
  if (!adminAccessGate(req, res, store.getBusiness('musa-social-store'))) return;
  const businesses = store.listBusinesses().map((b) => {
    const session = whatsapp.getSession(b.id);
    const linked = whatsapp.isLiveLinked(b.id);
    const events = activity.getActivityEvents(b.id);
    const users = activity.summarizeActivityUsers(events, b);
    // Campaign summary for the bulk section (stored data — survives
    // restarts): how many campaigns, how many numbers were entered,
    // how many people were reached.
    const campaigns = b.campaigns || [];
    let campaignNumbers = 0;
    let campaignReached = 0;
    for (const c of campaigns) {
      campaignNumbers += (c.numbers || []).length;
      campaignReached += typeof c.sentCount === 'number'
        ? c.sentCount
        : (c.numbers || []).filter((n) => n.status === 'sent').length;
    }
    // Multi-account (2026-11-26): every linked number with its own
    // live truth, plus the last logout (WHEN + WHY + WHICH number +
    // re-link hint) so the admin sees a dead link at a glance.
    const accounts = whatsapp.accountsStatus(b);
    return {
      id: b.id,
      name: b.name,
      businessType: activity.activityBusinessType(b),
      phone: b.phone || '',
      claimedPhone: b.claimedPhone || null,
      claimedPhones: b.claimedPhones || (b.claimedPhone ? [b.claimedPhone] : []),
      linked,
      whatsappStatus: linked ? 'linked' : (session.status === 'linked' ? 'disconnected' : (session.status || 'not-linked')),
      accounts,
      linkedNumbers: accounts,
      lastLogout: b.lastLogout || null,
      totals: activity.activityTotals(events, users),
      campaigns: { count: campaigns.length, numbers: campaignNumbers, reached: campaignReached },
    };
  });
  // Dashboard totals (2026-11-23, Zaib): active = linked right now
  // (live socket). Received / sent are the lifetime counters in
  // stats.json (they survive restarts); numbers uploaded comes from
  // the saved pool history; campaign reach and numbers entered come
  // from the stored campaigns.
  const poolData = numberPool.loadPool();
  const saved = stats.getStats();
  const linkedCount = businesses.filter((b) => b.linked).length;
  const totals = {
    totalUsers: businesses.length,
    activeUsers: linkedCount,
    otherUsers: businesses.length - linkedCount,
    linked: linkedCount,
    notLinked: businesses.length - linkedCount,
    received: saved.incoming || 0,
    sent: saved.replies || 0,
    numbersUploaded: numberPool.totalNumbersUploaded(poolData),
    campaignsUsed: businesses.filter((b) => (b.campaigns && b.campaigns.count) > 0).length,
    campaignReach: businesses.reduce((s, b) => s + ((b.campaigns && b.campaigns.reached) || 0), 0),
    numbersEntered: businesses.reduce((s, b) => s + ((b.campaigns && b.campaigns.numbers) || 0), 0),
    campaignMessages: saved.campaignMessages || 0,
  };
  res.json({ businesses, pool: poolData.numbers || [], history: poolData.history || [], totals });
});

// --- 8b. Bot chats (2026-11-26, Worker B): the persisted message
// store behind the SAME private token gate as /api/admin/overview
// (adminTokenOk — missing/wrong token gets a plain 404, never a hint
// the data exists). The chat LIST carries only an 80-char preview per
// chat; full chat text is returned ONLY by the thread endpoint below.
// These are the BOT's customer chats for that business only — the bot
// never receives the user's personal WhatsApp chats, so those are not
// and cannot be shown here.
app.get('/api/admin/business/:id/conversations', (req, res) => {
  if (!adminAccessGate(req, res, store.getBusiness(businessId(req)))) return;
  const id = businessId(req);
  res.json({ businessId: id, chats: conversations.listConversations(id) });
});

app.get('/api/admin/business/:id/conversations/:jid', (req, res) => {
  if (!adminAccessGate(req, res, store.getBusiness(businessId(req)))) return;
  const id = businessId(req);
  const jid = decodeURIComponent(req.params.jid);
  const thread = conversations.getConversationThread(id, jid);
  if (!thread) return res.status(404).json({ error: 'No chats with this customer yet' });
  res.json({ businessId: id, ...thread });
});

// Add numbers to the pool. `numbers` is a string (one per line or
// separated by commas) or an array of phone strings. Numbers already
// in the pool, or already owned as some business's phone/claimedPhone,
// are skipped, not duplicated; unusable entries are reported as
// invalid. Nothing is invented — only the numbers given are added.
app.post('/api/admin/pool', (req, res) => {
  if (!adminAccessGate(req, res, store.getBusiness('musa-social-store'))) return;
  const input = (req.body || {}).numbers;
  let rawList;
  if (typeof input === 'string') rawList = input.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
  else if (Array.isArray(input)) rawList = input.map((v) => String(v).trim()).filter(Boolean);
  else return res.status(400).json({ error: 'numbers is required — enter numbers one per line, separated by commas, or as an array' });
  const inUsePhones = [];
  for (const b of store.listBusinesses()) {
    // Every number a business holds counts as in use — its primary
    // phone, every claimed pool number, and every linked account
    // number — so a number taken by one user can never be re-added to
    // the pool and claimed by another user (exclusive take, 2026-11-26).
    const held = [b.phone, b.claimedPhone, ...(b.claimedPhones || []), ...((b.accounts || []).map((a) => a && a.phone))];
    for (const v of held) {
      const n = numberPool.normalizePoolPhone(v);
      if (n) inUsePhones.push(n);
    }
  }
  const pool = numberPool.loadPool();
  const result = numberPool.addNumbersToPool(pool, rawList, inUsePhones);
  // Save the upload record (Zaib: "vah record bhi sev hoga") — the
  // history lives in the pool file, so it survives a restart.
  numberPool.recordPoolUpload(pool, result);
  numberPool.savePool(pool);
  res.json(result);
});

// Admin release: return a claimed number to the pool. A number that is
// linked right now is refused — disconnect it first, then release it —
// so a live session is never pulled out from under a business.
app.post('/api/admin/pool/release', (req, res) => {
  if (!adminAccessGate(req, res, store.getBusiness('musa-social-store'))) return;
  const phone = numberPool.normalizePoolPhone((req.body || {}).phone);
  const pool = numberPool.loadPool();
  const entry = (pool.numbers || []).find((n) => n.phone === phone);
  if (!entry || entry.status !== 'claimed' || !entry.claimedBy) return res.status(409).json({ error: 'Number is not claimed' });
  const business = store.getBusiness(entry.claimedBy);
  // Per-number live check (2026-11-26): refuse when THIS number is
  // live-linked on any of the business's accounts — the old check
  // compared business.phone, which is only the primary number, so a
  // live second account could have been released from under it.
  if (whatsapp.isLiveLinked(entry.claimedBy, phone)) {
    return res.status(400).json({ error: 'This number is linked right now — disconnect it first, then release it.' });
  }
  const result = numberPool.releaseNumber(pool, business, phone);
  if (!result.ok) return res.status(409).json({ error: result.error });
  numberPool.savePool(pool);
  store.saveBusiness(business);
  res.json({ ok: true, phone: result.phone });
});

// --- Device access control (2026-12-13, Worker A) -----------------
// A device (e.g. Zaib's phone) requests access, the admin approves /
// denies / revokes it, and an approved device presents its token as
// ?t= or X-Device-Token on the admin-gated routes. The request and
// poll endpoints are PUBLIC (no token); the list and decisions are
// admin-token only. The deviceToken is returned ONLY to the device
// itself, and only while it is approved — never in a list response
// and never in an approve response (the device polls for it).

// Request access (public). Returns { status, deviceToken? } — the
// token only when the device is already approved (token recovery for
// a returning device). A bad deviceId is a 400.
app.post('/api/business/:id/access-request', (req, res) => {
  const business = store.getBusiness(businessId(req));
  const b = req.body || {};
  let user;
  try {
    user = access.requestAccess(business, { deviceId: b.deviceId, deviceName: b.deviceName, label: b.label });
  } catch (e) {
    return res.status(400).json({ error: (e && e.message) || 'Invalid deviceId' });
  }
  const out = { status: user.status };
  if (user.status === 'approved' && user.deviceToken) out.deviceToken = user.deviceToken;
  res.json(out);
});

// Poll access status (public). 404 for an unknown deviceId; otherwise
// { status, deviceToken? } — the token only while approved.
app.get('/api/business/:id/access-request/:deviceId', (req, res) => {
  const business = store.getBusiness(businessId(req));
  const user = access.findAccessUser(business, req.params.deviceId);
  if (!user) return res.status(404).json({ error: 'Unknown device' });
  const out = { status: user.status };
  if (user.status === 'approved' && user.deviceToken) out.deviceToken = user.deviceToken;
  res.json(out);
});

// List access users (admin token only). Counts + users WITHOUT
// deviceToken — tokens never leak through a list response.
app.get('/api/business/:id/access-users', (req, res) => {
  if (!adminTokenOk(req)) return res.status(404).json({ error: 'Not found' });
  const business = store.getBusiness(businessId(req));
  res.json({ ...access.counts(business), users: access.listPublicAccessUsers(business) });
});

// Approve / deny / revoke one device (admin token only). 404 for an
// unknown device. Approve mints the deviceToken when the device has
// none — but the token is NOT returned here; the device fetches it
// via the poll endpoint above.
app.post('/api/business/:id/access-users/:deviceId/approve', (req, res) => {
  if (!adminTokenOk(req)) return res.status(404).json({ error: 'Not found' });
  const business = store.getBusiness(businessId(req));
  const user = access.approveAccess(business, req.params.deviceId);
  if (!user) return res.status(404).json({ error: 'Unknown device' });
  res.json({ user: access.publicAccessUser(user) });
});

app.post('/api/business/:id/access-users/:deviceId/deny', (req, res) => {
  if (!adminTokenOk(req)) return res.status(404).json({ error: 'Not found' });
  const business = store.getBusiness(businessId(req));
  const user = access.denyAccess(business, req.params.deviceId);
  if (!user) return res.status(404).json({ error: 'Unknown device' });
  res.json({ user: access.publicAccessUser(user) });
});

app.post('/api/business/:id/access-users/:deviceId/revoke', (req, res) => {
  if (!adminTokenOk(req)) return res.status(404).json({ error: 'Not found' });
  const business = store.getBusiness(businessId(req));
  const user = access.revokeAccess(business, req.params.deviceId);
  if (!user) return res.status(404).json({ error: 'Unknown device' });
  res.json({ user: access.publicAccessUser(user) });
});

// --- Admin username + password login (2026-12-13, Worker E) --------
// An ADDITIONAL way into the admin panel, next to the private token
// link and approved-device tokens (src/admin-auth.js). The password
// is never stored, logged or returned — only its scrypt hash lives
// on the server. Wrong credentials get one generic error, never a
// hint which field was wrong. Max 5 failed tries per device/IP per
// 15 minutes, then a temporary lockout (429); failed attempts are
// logged in activity. A successful login mints a 30-day session
// token with exactly the same powers as the private link token.

// Log in with the admin username + password. Public endpoint — the
// rate limit below is the only guard, and it counts failures only.
app.post('/api/admin/login', (req, res) => {
  const key = adminAuth.clientKey(req);
  const lock = adminAuth.loginLockStatus(key);
  if (lock.locked) {
    return res.status(429).json({
      error: 'Too many failed login attempts — try again in ' + Math.ceil(lock.retryAfterSeconds / 60) + ' minute(s).',
      retryAfterSeconds: lock.retryAfterSeconds,
    });
  }
  const b = req.body || {};
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  if (!username || !password || !adminAuth.verifyLogin(username, password)) {
    adminAuth.recordFailedLogin(key);
    // The username attempted is logged, never the password.
    activity.recordActivity('musa-social-store', { type: 'admin-login-failed', user: username || undefined });
    return res.status(401).json({ error: 'Wrong username or password.' });
  }
  adminAuth.clearFailedLogins(key);
  const session = adminAuth.mintSession();
  const info = adminAuth.getLoginInfo();
  res.json({ ok: true, sessionToken: session.token, expiresAt: session.expiresAt, username: info.username, mustChangePassword: info.mustChangePassword });
});

// Log out: revoke this session token. Always succeeds — a missing or
// already-revoked token is still "logged out".
app.post('/api/admin/logout', (req, res) => {
  const b = req.body || {};
  const t = String(req.query.t || b.token || req.headers['x-device-token'] || '');
  adminAuth.revokeSession(t);
  res.json({ ok: true });
});

// Admin login state for the panel: the display username (null while
// the seeded login is in use — the seeded username is never exposed)
// and whether the weak seeded password is still in use. Admin only:
// the private link token or a logged-in session — never a device
// token. The password hash is never in the response.
app.get('/api/admin/login/status', (req, res) => {
  if (!adminTokenOk(req)) return res.status(404).json({ error: 'Not found' });
  const info = adminAuth.getLoginInfo();
  res.json({ ok: true, username: info.username, mustChangePassword: info.mustChangePassword });
});

// Set / change the admin login. Admin only: the private link token
// or a logged-in session — never a device token. Username up to 64
// characters; password at least 8 characters, matching its
// confirmation, and never the seeded default password. Changing the
// login revokes EVERY session token; when the change came from a
// logged-in session, a fresh session token is returned so the admin
// stays logged in.
app.post('/api/admin/login/setup', (req, res) => {
  if (!adminTokenOk(req)) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  const username = String(b.username || '').trim();
  const newPassword = String(b.newPassword || '');
  const confirmPassword = String(b.confirmPassword || '');
  if (!username || username.length > adminAuth.MAX_USERNAME_LEN) {
    return res.status(400).json({ error: 'Enter a username (up to 64 characters).' });
  }
  if (newPassword.length < adminAuth.MIN_PASSWORD_LEN) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }
  if (newPassword !== confirmPassword) {
    return res.status(400).json({ error: 'Passwords do not match.' });
  }
  if (adminAuth.passwordIsSeeded(newPassword)) {
    return res.status(400).json({ error: 'Choose a different password — the default password cannot be reused.' });
  }
  const t = String(req.query.t || req.headers['x-device-token'] || '');
  const hadSession = !!adminAuth.verifySessionToken(t);
  adminAuth.setLogin(username, newPassword);
  const out = { ok: true, username, mustChangePassword: false };
  if (hadSession) {
    const session = adminAuth.mintSession();
    out.sessionToken = session.token;
    out.expiresAt = session.expiresAt;
  }
  res.json(out);
});

app.post('/api/business/:id/disconnect', async (req, res) => {
  // disconnect() clears the stored linked flag FIRST, so this always
  // succeeds from the board's point of view — even if the socket logout
  // throws or there was no session at all. A failed disconnect must
  // never leave the flag saying "linked" for a dead session.
  // Per NUMBER (2026-11-26): { phone } disconnects just that number;
  // no phone disconnects the primary. Other accounts keep working.
  const phone = normalizePhone((req.body || {}).phone || '');
  try {
    const disconnected = await whatsapp.disconnect(businessId(req), phone || undefined);
    res.json({ ok: true, phone: disconnected || phone || null });
  } catch (e) {
    console.error('Disconnect error (flag already cleared):', (e && e.message) || e);
    res.json({ ok: true, phone: phone || null });
  }
});

// Permanent remove / logout (2026-12-10, Part 2, Zaib): disconnects
// the number, wipes its login and deletes it from accounts[], so it
// never shows in /status or the admin overview again. The number can
// be linked again later with a fresh pairing code. Unlike the
// temporary Disconnect above, this ALSO auto-releases the number's
// pool claim (when it has one): a permanently removed number must not
// stay claimed-but-dead forever. A number that was never claimed is
// untouched — a release failure is ignored, never an error. Both
// remove routes never throw on a missing account: removeAccount is a
// safe no-op there, and the response still carries ok + the phone +
// the current accounts.
async function handleAccountRemove(req, res) {
  const id = businessId(req);
  const phone = normalizePhone(req.params.phone || '');
  try {
    const removed = await whatsapp.removeAccount(id, phone || undefined);
    const business = store.getBusiness(id);
    // Auto-release the pool claim for the removed number only, when
    // THIS business claimed it. Never an error when unclaimed.
    try {
      const pool = numberPool.loadPool();
      const entry = (pool.numbers || []).find((n) => n.phone === removed);
      if (entry && entry.status === 'claimed' && entry.claimedBy === id) {
        const result = numberPool.releaseNumber(pool, business, removed);
        if (result.ok) {
          numberPool.savePool(pool);
          store.saveBusiness(business);
        }
      }
    } catch (_) {}
    const after = store.getBusiness(id);
    res.json({ ok: true, phone: removed || phone || null, accounts: whatsapp.accountsStatus(after) });
  } catch (e) {
    console.error('Remove account error:', (e && e.message) || e);
    let accounts = [];
    try { accounts = whatsapp.accountsStatus(store.getBusiness(id)); } catch (_) {}
    res.json({ ok: true, phone: phone || null, accounts });
  }
}

app.post('/api/business/:id/accounts/:phone/remove', handleAccountRemove);

// Admin remove: same permanent removal, token-gated with adminTokenOk
// (missing/wrong token gets a plain 404, never a hint) like every
// other /api/admin/* route.
app.post('/api/admin/business/:id/accounts/:phone/remove', (req, res, next) => {
  if (!adminAccessGate(req, res, store.getBusiness(businessId(req)))) return;
  return handleAccountRemove(req, res, next);
});

// --- 2 + 4. Business settings: prompt, name, lead email, lead WhatsApp ---
// One endpoint, partial updates — the dashboard calls it once for the prompt
// section and once for the notification section.
app.post('/api/business/:id/settings', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const { name, prompt, leadEmail, leadWhatsapp, replyDelaySeconds, bulkGapSeconds, channelInviteMessage, bulkDailyCap, bulkRestAfter, bulkRestSeconds, alertFlow, voiceRepliesEnabled } = req.body || {};
  if (name !== undefined) business.name = String(name);
  if (prompt !== undefined) business.prompt = String(prompt);
  if (leadEmail !== undefined) business.leadEmail = String(leadEmail).trim();
  if (leadWhatsapp !== undefined) business.leadWhatsapp = String(leadWhatsapp).replace(/\s/g, '');
  // Payment alert flow (2026-12-13, Worker D): the Brain-guided
  // alerting rule the owner teaches in Settings — { enabled,
  // deliveryMessage }. Default OFF; enabling it is the ONLY way the
  // payment-proof forwarding + owner-"done" delivery runs. Partial
  // updates: a field that is not sent keeps its stored value.
  // deliveryMessage is capped at 1000 chars; anything else is ignored.
  if (alertFlow !== undefined && alertFlow && typeof alertFlow === 'object') {
    const af = (business.alertFlow && typeof business.alertFlow === 'object')
      ? business.alertFlow
      : { enabled: false, deliveryMessage: '' };
    if (typeof alertFlow.enabled === 'boolean') af.enabled = alertFlow.enabled;
    if (typeof alertFlow.deliveryMessage === 'string') af.deliveryMessage = alertFlow.deliveryMessage.slice(0, 1000);
    business.alertFlow = af;
  }
  // Voice-note replies (2026-12-14, Zaib): when a customer asks to
  // be explained/guided in voice, the reply goes as a generated
  // voice note instead of text (src/voice-reply.js). Default ON —
  // a missing field means true (see store.js migration), so old
  // businesses need no rewrite. Boolean coercion: a real boolean
  // is stored as-is, 'true'/'false' strings and 1/0 are coerced,
  // anything else is ignored. Exposed to the Settings page through
  // publicBusiness() in GET /status and this route's response.
  if (voiceRepliesEnabled !== undefined) {
    if (typeof voiceRepliesEnabled === 'boolean') business.voiceRepliesEnabled = voiceRepliesEnabled;
    else if (voiceRepliesEnabled === 'true' || voiceRepliesEnabled === 1) business.voiceRepliesEnabled = true;
    else if (voiceRepliesEnabled === 'false' || voiceRepliesEnabled === 0) business.voiceRepliesEnabled = false;
  }
  // Channel invite message (2026-12-12): the text sent with the
  // channel links to a new customer after their first reply.
  // String only, max 500 chars; anything else is ignored.
  if (channelInviteMessage !== undefined && typeof channelInviteMessage === 'string') {
    business.channelInviteMessage = channelInviteMessage.slice(0, 500);
  }
  // Global bulk gap (2026-12-11): seconds between bulk sends for this
  // business, 5–3600. Empty / null clears it back to the 8–15s random
  // pacing (bulkGapSeconds null). Anything else is ignored.
  if (bulkGapSeconds !== undefined) {
    if (bulkGapSeconds === null || String(bulkGapSeconds).trim() === '') {
      business.bulkGapSeconds = null;
    } else {
      const n = Number(bulkGapSeconds);
      if (Number.isFinite(n)) business.bulkGapSeconds = Math.min(3600, Math.max(5, Math.round(n)));
    }
  }
  // Reply delay (2026-12-10, Zaib): seconds the brain waits after a
  // customer's message before replying, 0–600. Non-numbers are
  // ignored; out-of-range numbers are clamped, never an error.
  if (replyDelaySeconds !== undefined && typeof replyDelaySeconds === 'number') {
    business.replyDelaySeconds = whatsapp.normalizeReplyDelay(replyDelaySeconds);
  }
  // Bulk safety (2026-12-12, Worker A): same clamp style as
  // bulkGapSeconds — out-of-range numbers are clamped, never an
  // error; non-numbers are ignored. Daily cap 0–500 (0 = no cap),
  // rest after 0–100 sends (0 = no rest), rest 30–600 seconds.
  // Empty / null resets to the no-cap / no-rest / 90s defaults.
  if (bulkDailyCap !== undefined) {
    if (bulkDailyCap === null || String(bulkDailyCap).trim() === '') {
      business.bulkDailyCap = 0;
    } else {
      const n = Number(bulkDailyCap);
      if (Number.isFinite(n)) business.bulkDailyCap = Math.min(500, Math.max(0, Math.round(n)));
    }
  }
  if (bulkRestAfter !== undefined) {
    if (bulkRestAfter === null || String(bulkRestAfter).trim() === '') {
      business.bulkRestAfter = 0;
    } else {
      const n = Number(bulkRestAfter);
      if (Number.isFinite(n)) business.bulkRestAfter = Math.min(100, Math.max(0, Math.round(n)));
    }
  }
  if (bulkRestSeconds !== undefined) {
    if (bulkRestSeconds === null || String(bulkRestSeconds).trim() === '') {
      business.bulkRestSeconds = 90;
    } else {
      const n = Number(bulkRestSeconds);
      if (Number.isFinite(n)) business.bulkRestSeconds = Math.min(600, Math.max(30, Math.round(n)));
    }
  }
  store.saveBusiness(business);
  res.json({ business: activity.publicBusiness(business) });
});

// --- Voice preview (2026-12-16, Zaib): hear the exact voice --------
// POST /api/business/:id/voice-preview { lang: 'ur' | 'en', text? }
// Synthesizes a short sample with the SAME pipeline a customer's
// voice note uses (src/voice-reply.js: same Edge neural voice, same
// spoken-text prep, Roman Urdu -> Urdu script conversion, same
// MP3 -> OGG/Opus conversion) and returns the audio file, so the
// owner can hear the real voice from Settings before any customer
// does. Gate: none added here on purpose — this route sits under
// the /api/business/:id prefix, so userScope.requireOwnership (the
// exact gate POST /settings writes pass through) already covers it.
// Light rate limit per business so the free TTS cannot be hammered.
// Any synthesis failure is a plain JSON error, never a crash.
const VOICE_PREVIEW_SAMPLES = {
  ur: 'السلام علیکم! موسٰی سوشل اسٹور میں خوش آمدید۔ میں آپ کی کیا مدد کر سکتا ہوں؟ آپ مجھ سے کسی بھی سروس کی قیمت اور تفصیل پوچھ سکتے ہیں۔',
  en: 'Assalam-o-Alaikum, and welcome to Musa Social Store. How can I help you today? You can ask me about any of our services, their prices, and how to order.',
};
const VOICE_PREVIEW_MAX_CHARS = 300;
const VOICE_PREVIEW_LIMIT = 10; // per business per minute
const voicePreviewHits = new Map(); // businessId -> [timestamps]

app.post('/api/business/:id/voice-preview', async (req, res) => {
  const id = businessId(req);
  const body = req.body || {};
  const lang = String(body.lang || '').trim().toLowerCase();
  if (lang !== 'ur' && lang !== 'en') {
    return res.status(400).json({ error: 'lang must be "ur" or "en"' });
  }
  // Rate limit: sliding 60s window, counted per business.
  const now = Date.now();
  const hits = (voicePreviewHits.get(id) || []).filter((t) => now - t < 60000);
  if (hits.length >= VOICE_PREVIEW_LIMIT) {
    voicePreviewHits.set(id, hits);
    return res.status(429).json({ error: 'Too many voice previews — wait a minute and try again.' });
  }
  hits.push(now);
  voicePreviewHits.set(id, hits);

  store.getBusiness(id); // mirror POST /settings: business resolves the same way
  const custom = typeof body.text === 'string' ? body.text.trim() : '';
  const sourceText = (custom || VOICE_PREVIEW_SAMPLES[lang]).slice(0, VOICE_PREVIEW_MAX_CHARS);
  // Same spoken-text prep as a real voice note: a URL is never read
  // aloud, markdown/emoji are stripped.
  const { spoken } = voiceReply.prepareSpokenText(sourceText);
  if (!spoken) {
    return res.status(400).json({ error: 'Nothing to speak — write some words for the voice to say.' });
  }
  try {
    // Roman Urdu preview text goes through the same Urdu-script
    // conversion a customer voice note gets, so pronunciation in
    // the preview is exactly what customers will hear.
    const toSpeak = lang === 'ur'
      ? await voiceReply.convertRomanUrduToUrduScript(spoken)
      : spoken;
    const ogg = await voiceReply.synthesizeVoiceNote(toSpeak, lang);
    res.setHeader('Content-Type', 'audio/ogg; codecs=opus');
    res.setHeader('Content-Disposition', 'inline; filename="voice-preview-' + lang + '.ogg"');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(ogg);
  } catch (e) {
    console.error('[voice-preview] synthesis failed for business ' + id + ':', (e && e.message) || e);
    return res.status(502).json({ error: 'The voice sample could not be made right now — please try again in a moment.' });
  }
});

// --- 3. Media upload: images / voice / video ---
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join(UPLOAD_ROOT, businessId(req));
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')),
  }),
  limits: { fileSize: 16 * 1024 * 1024 }, // WhatsApp media limit
  fileFilter: (req, file, cb) => {
    const ok = /^(image|video|audio)\//.test(file.mimetype);
    cb(ok ? null : new Error('Only image, video or audio files are allowed'), ok);
  },
});

app.post('/api/business/:id/media', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Upload failed' });
    next();
  });
}, (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  if (!req.file) return res.status(400).json({ error: 'file is required' });
  const kind = req.file.mimetype.startsWith('image/') ? 'image'
    : req.file.mimetype.startsWith('video/') ? 'video' : 'audio';
  const item = {
    id: 'media_' + Date.now(),
    kind,
    filename: req.file.filename,
    originalName: req.file.originalname,
    caption: String(req.body.caption || ''),
    // useFor: which customer question this media answers, e.g. "website design, price list"
    useFor: String(req.body.useFor || ''),
    // ownerNote (2026-11-20, Brain improvements): the owner's own words
    // about what this file is FOR — "ye offer banner hai, deal puche to
    // bhejna". Required in Brain Chat, optional on the Media page. The
    // brain analyses the picture TOGETHER with these words.
    ownerNote: String(req.body.ownerNote || req.body.caption || ''),
    // purpose (2026-11-21, Zaib): 'knowledge' = brain-only, NEVER sent
    // to a customer — the brain learns from it and answers FROM it.
    // 'customer' = the brain may send it to a customer when it fits.
    // Default is knowledge: sending the wrong picture to a customer is
    // the reported bug (a knowledge poster was sent back to the
    // customer as "our plans"); the owner flips a file to 'customer'
    // on the Media page or in Brain Chat.
    purpose: req.body.purpose === 'customer' ? 'customer' : 'knowledge',
    url: `/media/${encodeURIComponent(id)}/${encodeURIComponent(req.file.filename)}`,
    createdAt: new Date().toISOString(),
  };
  business.media = business.media || [];
  business.media.push(item);
  store.saveBusiness(business);
  res.json({ media: item });
});

app.get('/api/business/:id/media', (req, res) => {
  res.json({ media: store.getBusiness(businessId(req)).media || [] });
});

app.delete('/api/business/:id/media/:mediaId', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const item = (business.media || []).find((m) => m.id === req.params.mediaId);
  if (item) {
    const filePath = path.join(UPLOAD_ROOT, id, item.filename);
    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (_) {}
  }
  business.media = (business.media || []).filter((m) => m.id !== req.params.mediaId);
  store.saveBusiness(business);
  res.json({ ok: true, media: business.media });
});

// Flip one file's purpose: knowledge (brain-only, never sent) or
// customer (the brain may send it when it fits).
app.post('/api/business/:id/media/:mediaId/purpose', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const item = (business.media || []).find((m) => m.id === req.params.mediaId);
  if (!item) return res.status(404).json({ error: 'Media not found' });
  const purpose = String((req.body || {}).purpose || '');
  if (purpose !== 'knowledge' && purpose !== 'customer') return res.status(400).json({ error: 'purpose must be knowledge or customer' });
  item.purpose = purpose;
  store.saveBusiness(business);
  res.json({ media: item });
});

// --- 2. Brain Chat: the owner teaches the brain in plain words ---
// Replaces the static Prompt page in the board's nav. The brain keeps
// memory (business.brainMemory + business.brainSummary, persisted in
// data/businesses.json). On first load, a saved prompt seeds the memory
// as the owner's opening message, so nothing the owner already wrote is
// lost. The reply is FAST (seconds): Gemini gets a ~14s budget, then
// the brain confirms locally from the owner's own words — the owner
// never waits a minute on "Analyzing…" and is never told "AI isn't
// connected" (see ai.brainChat / localBrainConfirmation).
function seedBrain(business) {
  business.brainMemory = Array.isArray(business.brainMemory) ? business.brainMemory : [];
  if (!business.brainMemory.length && business.prompt && String(business.prompt).trim()) {
    business.brainMemory.push({ role: 'owner', text: String(business.prompt).trim(), at: new Date().toISOString() });
    business.brainSummary = ai.distillBrainSummary(business);
    store.saveBusiness(business);
    return true;
  }
  return false;
}

app.get('/api/business/:id/brain', (req, res) => {
  const business = store.getBusiness(businessId(req));
  seedBrain(business);
  res.json({
    brainMemory: business.brainMemory || [],
    brainSummary: business.brainSummary || null,
    aiConnected: ai.isAiConfigured(),
    prompt: business.prompt || '',
    replyDelaySeconds: typeof business.replyDelaySeconds === 'number' ? business.replyDelaySeconds : 0,
  });
});

// REAL brain wipe: prompt + memory + summary are actually erased from
// the store. Settings that are NOT brain knowledge stay untouched:
// leadEmail, leadWhatsapp, phone, linked, campaigns, media.
app.post('/api/business/:id/brain/clear', (req, res) => {
  const business = store.getBusiness(businessId(req));
  business.prompt = '';
  business.brainMemory = [];
  business.brainSummary = null;
  store.saveBusiness(business);
  res.json({ cleared: true, brainMemory: [], brainSummary: null, prompt: '' });
});

// A delete-all instruction is an ACTION, not a chat topic: the brain
// used to reply "memory blank kar diya" while nothing was actually
// erased. When the owner says to delete all data, wipe it for real
// first, then confirm — never call Gemini about it (it would only
// re-summarise the old data).
const BRAIN_DELETE_CONFIRM = 'Ho gaya — maine apna saara purana data delete kar diya hai. Meri memory ab bilkul khaali hai. Ab apna naya business data batao — naam, kaam, services, prices, location — main use save kar lunga.';
const BRAIN_DELETE_WORDS = /\b(delete|remove|clear|wipe|erase|saaf|mita|mitao|bhool|khatam|khatm|ڈیلیٹ|حذف|مٹا|صاف|بھول|ختم)\b/i;
const BRAIN_DELETE_ALL_WORDS = /\b(sara|saara|sab|all|everything|pura|poora|poori|data|memory|purana|purani|yaadein|سارا|سب|پورا|تمام|ڈیٹا|میموری|پرانا)\b/i;
function isBrainDeleteAll(message) {
  const m = String(message || '');
  return BRAIN_DELETE_WORDS.test(m) && (BRAIN_DELETE_ALL_WORDS.test(m) || /new data/i.test(m));
}

// --- 2b. Setup from link (2026-11-22, Zaib): paste a website /
// Facebook / Instagram link — the board reads it and fills the brain
// itself. MERGE, never wipe: the facts are appended to the brain, the
// owner's existing prompt, memory and summary stay untouched. Brain
// Chat keeps working alongside it.
app.post('/api/business/:id/brain/setup-from-link', async (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const url = String((req.body || {}).url || '').trim();
  if (!url) return res.status(400).json({ error: 'url is required — paste your website, Facebook or Instagram link' });
  try {
    const out = await linkSetup.setupFromLink(business, url);
    store.saveBusiness(business);
    res.json({ ok: true, url: out.url, facts: out.facts, brainMemory: business.brainMemory, brainSummary: business.brainSummary || null });
  } catch (e) {
    res.status(400).json({ error: String((e && e.message) || e) });
  }
});

app.post('/api/business/:id/brain/chat', async (req, res) => {
  const business = store.getBusiness(businessId(req));
  seedBrain(business);
  const message = String((req.body || {}).message || '').trim();
  if (!message) return res.status(400).json({ error: 'message is required — write or speak something to teach the brain' });
  if (isBrainDeleteAll(message)) {
    // Wipe first (seedBrain above may have seeded the prompt into memory;
    // the wipe removes that too), then keep ONLY this exchange so the
    // chat history honestly shows what happened. No distill, no Gemini.
    business.prompt = '';
    const now = new Date().toISOString();
    business.brainMemory = [
      { role: 'owner', text: message, at: now },
      { role: 'brain', text: BRAIN_DELETE_CONFIRM, at: now },
    ];
    business.brainSummary = null;
    store.saveBusiness(business);
    return res.json({
      reply: BRAIN_DELETE_CONFIRM,
      aiConnected: ai.isAiConfigured(),
      local: true,
      brainMemory: business.brainMemory,
      brainSummary: null,
    });
  }
  business.brainMemory = business.brainMemory || [];
  business.brainMemory.push({ role: 'owner', text: message, at: new Date().toISOString() });
  // Link in the chat (2026-11-22, Zaib: the brain told him it cannot
  // open links — it CAN: the system fetches the link and teaches the
  // brain FIRST, so the reply is what the link taught, never a refusal
  // to open it). setupFromLink merges the facts into the brain (memory
  // + prompt + summary); the reply below carries them too.
  const linkMatch = String(message).match(/https?:\/\/[^\s'")\]]+/i);
  let linkLearned = null;
  if (linkMatch) {
    try {
      const r = await linkSetup.setupFromLink(business, linkMatch[0]);
      linkLearned = { ok: true, facts: r.facts, url: r.url };
    } catch (e) {
      linkLearned = { ok: false, error: String((e && e.message) || e).slice(0, 120) };
    }
  }
  // No picture is ever created (2026-11-22, Zaib: the picture section
  // was deleted from the update). The brain answers in words only.
  const out = await ai.brainChat(business, message, linkLearned);
  let replyText = out.text;
  // If the owner asked for a design and the reply doesn't already
  // promise the team will share it, say so plainly — the word
  // "design" alone is not enough, the owner's own message often
  // contains it ("mujhe design dikhao").
  if (ai.detectImageRequest(message) && !/team will share|team.*share/i.test(replyText)) {
    replyText += ' ' + (ai.detectLanguage(message) === 'en'
      ? 'The team will share the design with you soon and confirm the final one.'
      : 'Team jald aap ko design share karegi aur final confirm karegi.');
  }
  business.brainMemory.push({ role: 'brain', text: replyText, at: new Date().toISOString() });
  business.brainMemory = business.brainMemory.slice(-100);
  // The distilled summary is a fast LOCAL parse (no AI call), so it is
  // refreshed after every chat message — AI reply or local confirmation.
  business.brainSummary = ai.distillBrainSummary(business);
  store.saveBusiness(business);
  res.json({
    reply: replyText,
    aiConnected: out.aiConnected,
    local: !!out.local,
    brainMemory: business.brainMemory,
    brainSummary: business.brainSummary || null,
  });
});

// --- 3b. Media describe: Gemini vision on a stored file ---
// Image: described directly. Video: one frame is extracted with ffmpeg
// and that frame is described; if ffmpeg is missing or extraction fails,
// the endpoint says so honestly instead of inventing a description.
// Audio: no description available (no speech-to-text here) — honest 501.
// Without a Gemini key: honest 503, no crash, nothing faked.
function mimeForFile(filename) {
  const ext = String(filename || '').split('.').pop().toLowerCase();
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }[ext] || 'image/jpeg';
}

function extractVideoFrame(videoPath) {
  return new Promise((resolve, reject) => {
    const out = path.join(os.tmpdir(), 'musa-frame-' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.jpg');
    execFile('ffmpeg', ['-y', '-v', 'error', '-i', videoPath, '-ss', '1', '-frames:v', '1', '-q:v', '3', out], { timeout: 30000 }, (err) => {
      if (err) return reject(new Error('ffmpeg could not extract a frame from this video (' + String(err.message || err).slice(0, 100) + ')'));
      try {
        const buf = fs.readFileSync(out);
        try { fs.unlinkSync(out); } catch (_) {}
        resolve(buf);
      } catch (e) { reject(new Error('could not read the extracted frame')); }
    });
  });
}

app.post('/api/business/:id/media/:mediaId/describe', async (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const item = (business.media || []).find((m) => m.id === req.params.mediaId);
  if (!item) return res.status(404).json({ error: 'Media not found' });
  if (!ai.isAiConfigured()) {
    return res.status(503).json({ error: 'AI is not connected yet — no Gemini API key is set, so this file cannot be analysed yet. Add the key and try again.', aiConnected: false });
  }
  const filePath = path.join(UPLOAD_ROOT, id, item.filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found on the server' });
  // The owner's own words about this file (sent with the upload, or
  // with this describe call) are analysed TOGETHER with the picture —
  // the brain must know what the owner meant by it, not just the pixels.
  const ownerNote = String((req.body || {}).caption || (req.body || {}).ownerNote || item.ownerNote || item.caption || '').trim();
  try {
    let result;
    if (item.kind === 'image') {
      result = await ai.describeImage(fs.readFileSync(filePath), mimeForFile(item.filename), ownerNote);
    } else if (item.kind === 'video') {
      let frame;
      try {
        frame = await extractVideoFrame(filePath);
      } catch (e) {
        return res.status(501).json({ error: 'Video analysis is unavailable right now — ' + e.message + ' No description was faked.' });
      }
      result = await ai.describeImage(frame, 'image/jpeg', ownerNote);
    } else {
      return res.status(501).json({ error: 'Voice-note analysis is not available yet — the brain cannot listen to audio files. Write the caption and "when to send" note instead, and the brain will use those words.' });
    }
    if (!result.ok) return res.status(502).json({ error: result.error });
    item.description = result.description;
    item.analyzedAt = new Date().toISOString();
    // The brain remembers what it saw, so Brain Chat can use it too.
    // A knowledge file is remembered as knowledge-only — the brain
    // must never promise to send it (see purpose, 2026-11-21).
    business.brainMemory = business.brainMemory || [];
    const sendLine = item.purpose === 'customer'
      ? `I will send it when a customer asks about ${item.useFor || item.ownerNote || item.caption || 'something matching it'}.`
      : 'This file is for my own knowledge only — I will never send it to a customer, I will only answer from what I learned in it.';
    business.brainMemory.push({
      role: 'brain',
      text: `I analysed your ${item.kind} "${item.originalName}"${ownerNote ? ` (you said: "${ownerNote}")` : ''}: ${result.description} ${sendLine}`,
      at: new Date().toISOString(),
    });
    store.saveBusiness(business);
    res.json({ media: item, description: result.description });
  } catch (e) {
    res.status(500).json({ error: 'Could not analyse this file: ' + String((e && e.message) || e) });
  }
});

// --- 5. Leads ---
// A LID lead whose number has since been learned (business.lidToPhone)
// is enriched at READ time only: the stored lead is never mutated.
app.get('/api/business/:id/leads', (req, res) => {
  const id = businessId(req);
  const business = (store.listBusinesses() || []).find((b) => b && b.id === id) || null;
  const lidToPhone = (business && business.lidToPhone) || {};
  const leads = store.listLeads(id).map((lead) => {
    if (lead.numberIsLid && lead.rawJid) {
      const phone = lidToPhone[String(lead.rawJid).split('@')[0]];
      if (phone) {
        const digits = String(phone).replace(/^\+/, '').replace(/\D/g, '');
        if (digits) return { ...lead, customerNumber: '+' + digits, numberIsLid: false };
      }
    }
    return lead;
  });
  res.json({ leads });
});

// Create a lead manually — real data only, no dummy defaults.
// customerNumber and wants are required; blank fields are rejected with 400.
app.post('/api/business/:id/leads', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const b = req.body || {};
  const customerNumber = String(b.customerNumber || b.number || '').trim();
  const wants = String(b.wants || b.message || '').trim();
  if (!customerNumber || !wants) return res.status(400).json({ error: 'customerNumber and wants are required — add real lead details, no dummy data' });
  const lead = store.addLead({
    businessId: id,
    businessName: business.name || id,
    customerName: String(b.customerName || b.name || '').trim(),
    customerNumber,
    address: String(b.address || '').trim(),
    wants,
    rawText: wants,
    status: 'new',
    source: b.source || 'dashboard-manual',
  });
  res.status(201).json({ lead });
});

// Confirm a lead: mark confirmed + forward to the saved WhatsApp number.
// Graceful fallback: if no session is linked, the lead is still
// marked confirmed and the reason is returned in forwardLog.
app.post('/api/business/:id/leads/:leadId/confirm', async (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const result = await leads.confirmLead(business, req.params.leadId, (bid, jid, text) => whatsapp.sendTextViaAny(bid, jid, text));
  if (result.error) return res.status(404).json({ error: result.error });
  res.json(result);
});

// --- 6. Bulk Messages ---
// The user links their OWN device (Connect page), enters their OWN
// numbers, writes their OWN message, picks Send or Draft, and starts
// the campaign. No admin panel, no premium, no ads, no login —
// Business ID only, like the rest of the board.
// SAFETY: bulk sending can get a number flagged by WhatsApp, so sends
// are paced 8–15 seconds apart (random) by default — or the exact gap
// the owner picks in Business Settings (bulkGapSeconds, 5 seconds to
// 60 minutes) — the owner must confirm consent, and nothing ever
// starts on its own.
// There is NO cap on how many numbers a campaign can carry (Zaib,
// 2026-11-21 — unlimited).
// Draft campaigns send NOTHING:
// they are created instantly as wa.me prefilled links, and the owner
// opens each one on their phone and presses send when they want.
function getCampaign(business, campaignId) {
  return (business.campaigns || []).find((c) => c.id === campaignId) || null;
}

// Campaign sender resolution (2026-12-10, Zaib): which linked numbers
// a campaign may send from, intersected with the ones live right now.
// 'primary' -> [primary]; 'all' -> every stored-linked number, in
// accounts[] order; a specific phone -> [that phone]. The first entry
// is the chosen sender when live; the rest are the fallback, in order
// — the same fallback philosophy as lead alerts. (Campaigns v2,
// 2026-12-11: 'all' survives ONLY for legacy campaigns created before
// v2 — new campaigns run on exactly ONE number, so liveCampaignSenders
// is the legacy path and single-sender campaigns never fall back to
// another number.)
function liveCampaignSenders(business, campaign) {
  const candidates = bulk.senderCandidates(whatsapp.ensureAccounts(business), campaign && campaign.sendFrom);
  const live = new Set(whatsapp.liveSenderPhones(business && business.id));
  return candidates.filter((p) => live.has(p));
}

// Per-sender run registry (Campaigns v2, 2026-12-11): one campaign
// may send from a number at a time. Key is businessId:senderDigits;
// legacy 'all' campaigns use businessId:all. An entry is set by the
// start route and removed by runCampaign when it ends (done / paused
// / error), so a second campaign on the same sender gets a 409 while
// the first is still running.
const campaignRuns = new Map();

// Resolve a campaign's sendFrom to the single sender digits it will
// actually use. 'primary' -> the first account's digits; a digits
// sendFrom passes through; 'all' (legacy only) stays 'all'; 'auto'
// (2026-12-12) stays 'auto' — it rotates across live senders.
function resolveCampaignSenderDigits(business, sendFrom) {
  const sf = sendFrom === undefined || sendFrom === null ? 'primary' : String(sendFrom).trim();
  if (sf === 'all') return 'all';
  if (sf === 'auto') return 'auto';
  if (sf === 'primary') {
    const accounts = whatsapp.ensureAccounts(business);
    return accounts.length ? String(accounts[0].phone).replace(/\D/g, '') : '';
  }
  return sf.replace(/\D/g, '');
}

// Validate the sender settings shared by campaign create and the
// settings endpoint. Campaigns v2 (2026-12-11): a campaign runs on
// ONE number only — sendFrom is 'primary' (the first account) or one
// of the business's STORED-LINKED account phones; 'all' is REJECTED
// for new campaigns. 'auto' (2026-12-12) rotates round-robin across
// the linked numbers. `opts.allowUnlinked` (drafts only): a draft
// sends nothing, so it may be SAVED before any number is linked —
// the sender is validated again at Start. Returns
// { sendFrom, gapSeconds, gapUnit } or { error }.
function parseCampaignSettings(business, body, current, opts) {
  const b = body || {};
  let sendFrom = (current && current.sendFrom) || 'primary';
  if (b.sendFrom !== undefined && b.sendFrom !== null && String(b.sendFrom).trim() !== '') {
    const sf = String(b.sendFrom).trim();
    if (sf === 'all') {
      return { error: 'Campaigns run on one number — pick a sender (the primary number or one of your linked numbers)' };
    }
    const accounts = whatsapp.ensureAccounts(business);
    if (sf === 'auto') {
      // Auto (2026-12-12, Worker A): rotate round-robin across the
      // linked numbers, same candidates as legacy 'all'. Needs at
      // least one linked number, like 'primary'.
      if (!accounts.some((a) => a && a.linked === true) && !(opts && opts.allowUnlinked)) {
        return { error: 'No linked WhatsApp number to send from — link a number on the Connect page first' };
      }
      sendFrom = 'auto';
    } else if (sf === 'primary') {
      const primary = accounts.length ? accounts[0] : null;
      if ((!primary || primary.linked !== true) && !(opts && opts.allowUnlinked)) {
        return { error: 'No linked WhatsApp number to send from — link the primary number on the Connect page first' };
      }
      sendFrom = 'primary';
    } else {
      const digits = sf.replace(/\D/g, '');
      if (!digits || !accounts.some((a) => a.phone === digits && (a.linked === true || (opts && opts.allowUnlinked)))) {
        return { error: 'Send from must be the primary number or one of your linked numbers' };
      }
      sendFrom = digits;
    }
  }
  let gapSeconds = (current && typeof current.gapSeconds === 'number') ? current.gapSeconds : null;
  let gapUnit = (current && current.gapUnit) || 'seconds';
  if (b.gapValue !== undefined || b.gapSeconds !== undefined) {
    const parsed = bulk.parseGap(b.gapValue !== undefined ? b.gapValue : b.gapSeconds, b.gapUnit || gapUnit);
    if (parsed.error) return { error: parsed.error };
    gapSeconds = parsed.seconds;
    gapUnit = (b.gapUnit === 'minutes' || b.gapUnit === 'seconds') ? b.gapUnit : 'seconds';
  } else if (b.gapUnit !== undefined) {
    gapUnit = b.gapUnit === 'minutes' ? 'minutes' : 'seconds';
  }
  return { sendFrom, gapSeconds, gapUnit };
}

// Mark one campaign-lead number as sent from a sender (Campaigns v2):
// append the sender digits to the lead's usedBy, and set consumed
// when usedBy now covers ALL currently-linked sender digits — the
// lead is one-use per sender, so it is done only once every linked
// number has sent it. Mutates the business record in place; the
// caller saves it.
function markLeadSent(business, leadId, senderDigits) {
  const leads = Array.isArray(business.campaignLeads) ? business.campaignLeads : [];
  const lead = leads.find((l) => l && l.id === leadId);
  if (!lead) return;
  lead.usedBy = Array.isArray(lead.usedBy) ? lead.usedBy : [];
  if (senderDigits && !lead.usedBy.includes(senderDigits)) lead.usedBy.push(senderDigits);
  const linkedSenders = whatsapp.ensureAccounts(business)
    .filter((a) => a && a.linked === true && a.phone)
    .map((a) => String(a.phone).replace(/\D/g, ''));
  lead.consumed = linkedSenders.length > 0 && linkedSenders.every((p) => lead.usedBy.includes(p));
}

// Send campaigns run one by one through the linked session. Runs in the
// background (the endpoint returns immediately) and never crashes the
// server: every single send is try/caught and recorded on its number.
// Send campaigns run one by one through the linked session. Runs in the
// background (the endpoint returns immediately) and never crashes the
// server: every single send is try/caught and recorded on its number.
// Campaigns v2 (2026-12-11): one campaign per sender at a time (the
// start route holds the registry entry; it is released here in the
// finally, on done / pause / error). A single-sender campaign sends
// ONLY from its sender — no fallback to another number; when that
// sender is not live the campaign pauses exactly as before. Legacy
// 'all' campaigns keep the old round-robin across live senders.
// Bulk safety (2026-12-12): 'auto' campaigns rotate round-robin
// across live senders the same way; every send is jittered, capped
// per sender per day, and rested after N sends — and a dead socket
// mid-run pauses with the number left pending, never failed.
// Gap per send: the campaign's own gapSeconds, else the business's
// global bulkGapSeconds, else 8–15s random. Each recipient gets its
// own message when it has one (leads campaigns), else the shared
// campaign message. Every successful send records sentAt + sentVia,
// saves a Client (in send order, when saveAsClients) and, for a lead
// number, marks the lead used by this sender (consumed once every
// linked sender has sent it).
async function runCampaign(businessId, campaignId, runKey) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // Chunked wait: sleep in 1-second slices and re-read the campaign
  // status each second, so an urgent Stop takes effect within ~1s
  // instead of after a 15-second sleep. Returns true while the
  // campaign is still running.
  async function waitPaced(seconds) {
    for (let i = 0; i < seconds; i++) {
      await wait(1000);
      const business = store.getBusiness(businessId);
      const campaign = getCampaign(business, campaignId);
      if (!campaign || campaign.status !== 'running') return false;
    }
    return true;
  }
  try {
    // Campaign attachment (2026-11-21, Zaib): one picture, video or
    // voice note may ride with the campaign. Loaded once here, sent
    // with every number — a missing file falls back to text only.
    let bulkMedia = null;
    let bulkBuffer = null;
    {
      const business0 = store.getBusiness(businessId);
      const campaign0 = getCampaign(business0, campaignId);
      if (campaign0 && campaign0.mediaId) {
        bulkMedia = (business0.media || []).find((m) => m.id === campaign0.mediaId) || null;
        if (bulkMedia) {
          const filePath = path.join(UPLOAD_ROOT, businessId, bulkMedia.filename);
          if (fs.existsSync(filePath)) bulkBuffer = fs.readFileSync(filePath);
        }
      }
    }
    let first = true;
    let roundRobin = 0; // per-run index for legacy sendFrom 'all' + 'auto'
    let sendsThisRun = 0; // successful sends this run (rest counter)
    // Bulk safety (2026-12-12, Worker A): per-sender daily cap, a
    // rest after N sends, jittered gaps, and a dead socket mid-run
    // pauses the campaign with the number left pending — a wobble
    // never fails a number. Honest context: the 12 Dec 02:46 PKT
    // logout was a WhatsApp-side 401 revocation ~2.5 days after
    // linking, not caused by a few sends; these guards only lower
    // the load so each number lasts longer. Raw business values are
    // used as-is here (no clamping — the Settings route clamps what
    // the owner types; tests set small values directly on the
    // business record). Missing fields fall back to the defaults.
    const todayKey = () => new Date().toISOString().slice(0, 10);
    const dailyCapOf = (b) => (typeof b.bulkDailyCap === 'number' ? b.bulkDailyCap : 50);
    const restAfterOf = (b) => (typeof b.bulkRestAfter === 'number' ? b.bulkRestAfter : 10);
    const restSecondsOf = (b) => (typeof b.bulkRestSeconds === 'number' ? b.bulkRestSeconds : 90);
    const sentTodayOf = (b, sender) => {
      const counts = (b.bulkDailyCounts && b.bulkDailyCounts[todayKey()]) || {};
      return counts[sender] || 0;
    };
    const incSentToday = (b, sender) => {
      const day = todayKey();
      b.bulkDailyCounts = (b.bulkDailyCounts && typeof b.bulkDailyCounts === 'object') ? b.bulkDailyCounts : {};
      b.bulkDailyCounts[day] = b.bulkDailyCounts[day] || {};
      b.bulkDailyCounts[day][sender] = (b.bulkDailyCounts[day][sender] || 0) + 1;
    };
    for (;;) {
      let business = store.getBusiness(businessId);
      let campaign = getCampaign(business, campaignId);
      if (!campaign || campaign.type !== 'send' || campaign.status !== 'running') return;
      let n = campaign.numbers.find((x) => x.status === 'pending');
      if (!n) break;
      // Pacing (Campaigns v2): the campaign's own gapSeconds when set,
      // else the business's global bulkGapSeconds, else the 8–15
      // random seconds. The first number goes out immediately.
      // waitPaced sleeps in 1s slices, so Stop still takes effect
      // within ~1s even on a 60-minute gap.
      if (!first) {
        const baseGap = (typeof campaign.gapSeconds === 'number' && campaign.gapSeconds > 0)
          ? campaign.gapSeconds
          : (typeof business.bulkGapSeconds === 'number' && business.bulkGapSeconds > 0)
            ? business.bulkGapSeconds
            : (8 + Math.floor(Math.random() * 8));
        // Jitter (bulk safety): ±20% around the resolved gap, min
        // 5s, so sends never land on a perfectly regular beat.
        const gap = bulk.jitterGapSeconds(baseGap);
        if (!(await waitPaced(gap))) return;
        // Re-read after the wait: a Stop may have landed mid-wait, and
        // the send below must not go out after a stop.
        business = store.getBusiness(businessId);
        campaign = getCampaign(business, campaignId);
        if (!campaign || campaign.status !== 'running') return;
        n = campaign.numbers.find((x) => x.status === 'pending');
        if (!n) break;
      }
      first = false;
      // Sender for THIS number: the campaign's candidates intersected
      // with the numbers live right now. Legacy 'all' rotates
      // round-robin across the live list; a single-sender campaign
      // uses its one sender ONLY — no fallback to another number.
      // NO live sender: mark this number failed ('WhatsApp not
      // linked') and STOP the run — never spin on a dead link. The
      // campaign is paused, so Continue resumes it once a number
      // links again.
      const liveSenders = liveCampaignSenders(business, campaign);
      if (!liveSenders.length) {
        n.status = 'failed';
        n.error = 'WhatsApp not linked';
        campaign.sentCount = campaign.numbers.filter((x) => x.status === 'sent').length;
        campaign.failedCount = campaign.numbers.filter((x) => x.status === 'failed').length;
        campaign.status = 'paused';
        store.saveBusiness(business);
        return;
      }
      const via = (campaign.sendFrom === 'all' || campaign.sendFrom === 'auto')
        ? liveSenders[roundRobin++ % liveSenders.length]
        : liveSenders[0];
      // Daily cap (bulk safety): when this sender already sent the
      // day's cap, the campaign pauses with the number left PENDING
      // (never failed) and resumes tomorrow — Continue picks it up.
      if (dailyCapOf(business) > 0 && sentTodayOf(business, via) >= dailyCapOf(business)) {
        campaign.status = 'paused';
        campaign.pauseReason = 'Daily cap reached for ' + via + ' — resumes tomorrow';
        campaign.sentCount = campaign.numbers.filter((x) => x.status === 'sent').length;
        campaign.failedCount = campaign.numbers.filter((x) => x.status === 'failed').length;
        store.saveBusiness(business);
        return;
      }
      // Per-recipient message (Campaigns v2): a leads number carries
      // its own message; everyone else gets the shared campaign text.
      const text = (n.message && String(n.message).trim()) ? n.message : campaign.message;
      try {
        const session = whatsapp.getSession(businessId, via);
        if (!session.sock || !whatsapp.isLiveLinked(businessId, via)) {
          throw new Error('WhatsApp got disconnected');
        }
        const pnJid = n.phone.replace(/\D/g, '') + '@s.whatsapp.net';
        // LID send fallback (2026-12-11, Worker A): a cold PN 400s
        // when the recipient is LID-migrated. sendBulkMessage goes
        // straight to a known LID, and on a bad-request resolves the
        // LID via onWhatsApp and retries ONCE via @lid on this same
        // socket — the whatsapp helpers are passed so production uses
        // the canonical implementations. The returned jid is recorded
        // so the UI can show the send went via the LID.
        const sent = await bulk.sendBulkMessage(session.sock, pnJid, bulkMedia, bulkBuffer, text, {
          business,
          isBadRequestError: whatsapp.isBadRequestError,
          alternateJidFor: whatsapp.alternateJidFor,
          onLidLearned: async (lid, phone) => {
            business.lidToPhone = business.lidToPhone || {};
            business.lidToPhone[lid] = phone;
            store.saveBusiness(business);
          },
        });
        n.status = 'sent';
        n.error = '';
        n.sentVia = via;
        n.sentJid = (sent && sent.jid) ? sent.jid : pnJid;
        n.viaLid = !!(sent && sent.viaLid);
        n.sentAt = new Date().toISOString();
        // Bulk safety: count this send toward the sender's daily
        // cap and the run's rest counter.
        incSentToday(business, via);
        sendsThisRun++;
        // Lifetime counter for the admin dashboard (saved on disk).
        stats.inc('campaignMessages');
        // Client record (Campaigns v2): one per campaign+phone, in
        // send order, named from the single persistent counter.
        if (campaign.saveAsClients !== false) {
          clients.saveClient(business, { phone: n.phone, campaignId: campaign.id, campaignName: campaign.name || '', message: text });
        }
        // Lead bookkeeping (Campaigns v2): this sender has now used
        // the lead; consumed once every linked sender has.
        if (n.leadId) markLeadSent(business, n.leadId, via);
      } catch (e) {
        // Log the raw failure: without this line a failed run leaves
        // NO trace in the Railway logs (the 11 Dec 22:47 leads
        // campaign, 0/10 sent, was invisible in the logs — only the
        // campaign record showed the failures). The UI string stays
        // plain-language; the raw error lives here only.
        console.error('Bulk campaign send failed:', campaign.id, n.phone, 'via', via, 'sentJid', n.sentJid || null, 'viaLid', !!n.viaLid, '-', (e && e.message) || e);
        // Dead socket mid-send (bulk safety): a connection-dead
        // error (whatsapp.isConnectionDeadError) or a message
        // naming a dead link / 401 / 428 means the SENDER died, not
        // the recipient — the number stays PENDING (never failed)
        // and the campaign pauses, so Continue resumes it once the
        // number links again. Any other error keeps the old
        // behaviour below (failed + plain reason).
        const deadMsg = /not linked|disconnected|401|428/i.test(String((e && e.message) || ''));
        const deadSocket = (typeof whatsapp.isConnectionDeadError === 'function' && whatsapp.isConnectionDeadError(e)) || deadMsg;
        if (deadSocket) {
          campaign.status = 'paused';
          campaign.pauseReason = 'Sender disconnected mid-run — Continue resumes it';
          campaign.sentCount = campaign.numbers.filter((x) => x.status === 'sent').length;
          campaign.failedCount = campaign.numbers.filter((x) => x.status === 'failed').length;
          store.saveBusiness(business);
          return;
        }
        n.status = 'failed';
        // Plain-language reason for a bad-request (see
        // bulk.plainBulkFailureReason): the raw Baileys error is
        // already in the server log, never in the UI string. The
        // number stays retryable — nothing here consumes it.
        n.error = bulk.plainBulkFailureReason(e).slice(0, 120);
      }
      campaign.sentCount = campaign.numbers.filter((x) => x.status === 'sent').length;
      campaign.failedCount = campaign.numbers.filter((x) => x.status === 'failed').length;
      store.saveBusiness(business);
      // Rest (bulk safety): after every bulkRestAfter sends, rest
      // bulkRestSeconds before the next send. waitPaced sleeps in
      // 1s slices, so Stop still takes effect within ~1s. Skipped
      // when nothing is left pending.
      const restAfter = restAfterOf(business);
      if (restAfter > 0 && sendsThisRun > 0 && sendsThisRun % restAfter === 0
        && campaign.numbers.some((x) => x.status === 'pending')) {
        if (!(await waitPaced(restSecondsOf(business)))) return;
      }
    }
    // Loop ended: every number is done. Mark 'done' ONLY when the
    // campaign is still running — a paused campaign keeps status
    // 'paused' with its counts saved, so Continue can resume it.
    const business = store.getBusiness(businessId);
    const campaign = getCampaign(business, campaignId);
    if (campaign && campaign.status === 'running' && !campaign.numbers.some((x) => x.status === 'pending')) {
      campaign.status = 'done';
      campaign.sentCount = campaign.numbers.filter((x) => x.status === 'sent').length;
      campaign.failedCount = campaign.numbers.filter((x) => x.status === 'failed').length;
      store.saveBusiness(business);
    }
  } catch (e) {
    console.error('Bulk campaign failed:', e && e.message);
  } finally {
    // Release this sender for the next campaign, however the run ended.
    if (runKey) campaignRuns.delete(runKey);
  }
}

// Create a campaign. Draft = instant, nothing is sent. Send = ready to start.
// Campaigns v2 (2026-12-11): three kinds —
//   manual: body.numbers pasted as before (existing parseNumbers);
//   pool:   body.numbers must be numbers THIS business claimed from
//           the number pool (business.claimedPhones) — an unclaimed
//           number is refused with a clear error naming it;
//   leads:  body.leadIds[] builds the numbers from
//           business.campaignLeads — each number carries its own
//           message + leadId, and the shared message is '' (a leads
//           campaign needs no shared message). A lead already used by
//           the chosen sender is refused, naming it.
// Sender: exactly ONE number — 'primary' or one stored-linked account
// phone; 'all' is rejected for new campaigns. Per-campaign gap:
// body.gapValue/gapUnit via bulk.parseGap (5–3600s), null = the
// Settings default. saveAsClients defaults true. Draft behaviour
// unchanged (wa.me links; for leads drafts each link carries that
// number's own message — see GET one campaign).
app.post('/api/business/:id/campaigns', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const b = req.body || {};
  const kind = (b.kind === 'pool' || b.kind === 'leads') ? b.kind : 'manual';
  const type = b.type === 'draft' ? 'draft' : 'send';
  const message = String(b.message || '').trim();
  // Optional attachment (2026-11-21, Zaib): one picture, video or voice
  // note, uploaded first on the Media page or in the wizard. It must
  // exist in this business's media — a made-up id is refused.
  let mediaId = null, mediaKind = null, mediaName = null;
  if (b.mediaId) {
    const item = (business.media || []).find((m) => m.id === String(b.mediaId));
    if (!item) return res.status(400).json({ error: 'Attachment not found — upload the picture, video or voice note first' });
    mediaId = item.id; mediaKind = item.kind; mediaName = item.originalName || item.filename;
  }
  // Sender (Campaigns v2): exactly one number. Validated BEFORE the
  // numbers, because a leads campaign needs the resolved sender
  // digits to refuse leads it already used. DRAFTS are exempt: a
  // draft sends nothing, so it may be saved before any number is
  // linked — the sender is validated again at Start.
  const settings = parseCampaignSettings(business, b, null, { allowUnlinked: type === 'draft' });
  if (settings.error) return res.status(400).json({ error: settings.error });
  const senderDigits = resolveCampaignSenderDigits(business, settings.sendFrom);
  if ((!senderDigits || senderDigits === 'all') && type !== 'draft') {
    return res.status(400).json({ error: 'No linked WhatsApp number to send from — link a number on the Connect page first' });
  }
  const pendingStatus = type === 'draft' ? 'draft' : 'pending';
  let numbers = [];
  let valid = 0, duplicates = 0, invalid = [];
  if (kind === 'leads') {
    // A leads campaign needs no shared message — each recipient has
    // its own. (Manual / pool campaigns still require one, below.)
    const leadIds = Array.isArray(b.leadIds) ? b.leadIds.map((v) => String(v)) : [];
    if (!leadIds.length) {
      return res.status(400).json({ error: 'leadIds is required — pick at least one campaign lead' });
    }
    const byId = new Map((business.campaignLeads || []).map((l) => [l.id, l]));
    const missing = leadIds.filter((leadId) => !byId.has(leadId));
    if (missing.length) {
      return res.status(400).json({ error: 'Campaign lead not found: ' + missing.join(', ') });
    }
    // 'auto' rotates across senders: a lead is blocked only when
    // EVERY linked sender already used it (same rule as Start).
    const autoSenders = senderDigits === 'auto'
      ? whatsapp.ensureAccounts(business).filter((a) => a && a.linked === true && a.phone).map((a) => String(a.phone).replace(/\D/g, ''))
      : null;
    const blocked = leadIds.map((leadId) => byId.get(leadId)).filter((l) => {
      if (!l) return false;
      if (autoSenders) return autoSenders.length > 0 && autoSenders.every((d) => (l.usedBy || []).includes(d));
      return senderDigits && (l.usedBy || []).includes(senderDigits);
    });
    if (blocked.length) {
      return res.status(400).json({ error: 'Already sent from this number: ' + blocked.map((l) => (l.name ? l.name + ' (' + l.phone + ')' : l.phone)).join(', ') + ' — pick a different sender or remove them from this campaign' });
    }
    numbers = leadIds.map((leadId) => {
      const l = byId.get(leadId);
      return { phone: l.phone, status: pendingStatus, error: '', message: l.message, leadId: l.id };
    });
    valid = numbers.length;
  } else {
    if (!message) return res.status(400).json({ error: 'message is required — write the message to send' });
    const parsed = bulk.parseNumbers(b.numbers || '');
    if (!parsed.valid.length) {
      return res.status(400).json({ error: 'No valid numbers found — enter numbers like +923106865269, one per line or separated by commas', valid: 0, duplicates: parsed.duplicates, invalid: parsed.invalid });
    }
    valid = parsed.valid.length; duplicates = parsed.duplicates; invalid = parsed.invalid;
    if (kind === 'pool') {
      // Claimed numbers only: the business's claimedPhones (plus the
      // legacy single claimedPhone). Anything else is refused, naming
      // the numbers — a pool number claimed by another business or
      // never claimed at all must never ride a campaign.
      const claimed = new Set(
        [...(business.claimedPhones || []), business.claimedPhone]
          .map((v) => String(v || '').replace(/\D/g, ''))
          .filter(Boolean)
      );
      const unclaimed = parsed.valid.filter((v) => !claimed.has(v.phone.replace(/\D/g, '')));
      if (unclaimed.length) {
        return res.status(400).json({ error: 'These numbers are not claimed by this business — claim them from the number pool first: ' + unclaimed.map((v) => v.phone).join(', ') });
      }
    }
    numbers = parsed.valid.map((v) => ({ phone: v.phone, status: pendingStatus, error: '' }));
  }
  business.campaigns = business.campaigns || [];
  const campaign = {
    id: 'cmp_' + Date.now(),
    type,
    kind,
    name: String(b.name || '').trim(),
    message,
    mediaId, mediaKind, mediaName,
    sendFrom: settings.sendFrom,
    gapSeconds: settings.gapSeconds,
    gapUnit: settings.gapUnit,
    saveAsClients: b.saveAsClients !== false,
    numbers,
    status: type === 'draft' ? 'draft' : 'ready',
    createdAt: new Date().toISOString(),
    sentCount: 0,
    failedCount: 0,
  };
  business.campaigns.push(campaign);
  store.saveBusiness(business);
  res.status(201).json({ campaign, valid, duplicates, invalid });
});

// Start a campaign (async — returns immediately, sends in background).
// Send campaigns start as-is. A DRAFT campaign becomes a send campaign
// when the owner starts it: the BOT sends it from the server — the
// owner's phone WhatsApp never opens. A draft just sits saved on the
// board until the owner taps Send all now / Start.
// Campaigns v2 (2026-12-11): 'primary' resolves to the primary digits
// here and is stored back on the record, so the run registry, the
// runner and sentVia all use one identity. The single sender must be
// live (else 400 'WhatsApp not linked'), and no other campaign may
// already be sending from that sender (else 409). Legacy 'all'
// campaigns keep the old any-live-sender check and registry key 'all'.
// Shared start machinery for POST .../start and POST .../retry-failed
// (Retry-failed, 2026-12-11, Worker B): validates the sender is live,
// enforces one-use-per-lead and the one-run-per-sender registry,
// converts a draft to a send campaign, sets the campaign running and
// fires runCampaign in the background. Returns { status, body } —
// the caller sends it as the response. A refused start leaves the
// campaign exactly as it was (a failed start never converts a draft
// and never flips statuses), so retry-failed can roll its reset back
// on top of this.
function startCampaignRun(id, business, campaign) {
  if (campaign.status === 'running') return { status: 400, body: { error: 'Campaign is already running' } };
  if (campaign.status === 'done') return { status: 400, body: { error: 'Campaign is already finished' } };
  // Resolve 'primary' to the primary digits now — one identity for
  // the live check, the registry and the runner.
  if (campaign.sendFrom === 'primary') {
    const resolved = resolveCampaignSenderDigits(business, 'primary');
    if (!resolved) return { status: 400, body: { error: 'WhatsApp not linked — link it on the Connect page first' } };
    campaign.sendFrom = resolved;
  }
  const senderDigits = resolveCampaignSenderDigits(business, campaign.sendFrom);
  // At least one of the campaign's chosen senders must be live right
  // now — the single sender for a v2 campaign, any linked number for
  // a legacy 'all' campaign. A stored-linked flag alone does not
  // count (it survives restarts and dead sockets).
  if (!liveCampaignSenders(business, campaign).length) {
    return { status: 400, body: { error: 'WhatsApp not linked — link it on the Connect page first' } };
  }
  // One-use-per-lead, enforced at Start too: a leads draft may have
  // been saved before any number was linked, so its leads were never
  // checked at create time. Refuse the start (naming the leads) when
  // this sender already used any of them.
  if (campaign.kind === 'leads') {
    const byId = new Map((business.campaignLeads || []).map((l) => [l.id, l]));
    // 'auto' rotates across senders, so a lead is blocked only when
    // EVERY linked sender already used it — any sender that has not
    // used it can still send it. A single sender is blocked as soon
    // as that sender used it (one-use-per-sender).
    const autoSenders = senderDigits === 'auto'
      ? whatsapp.ensureAccounts(business).filter((a) => a && a.linked === true && a.phone).map((a) => String(a.phone).replace(/\D/g, ''))
      : null;
    const blocked = campaign.numbers.filter((n) => {
      if ((n.status !== 'pending' && n.status !== 'draft') || !n.leadId) return false;
      const l = byId.get(n.leadId);
      if (!l) return false;
      if (autoSenders) return autoSenders.length > 0 && autoSenders.every((d) => (l.usedBy || []).includes(d));
      return (l.usedBy || []).includes(senderDigits);
    });
    if (blocked.length) {
      return { status: 400, body: { error: 'Already sent from this number: ' + blocked.map((n) => { const l = byId.get(n.leadId); return (l && l.name ? l.name + ' (' + l.phone + ')' : n.phone); }).join(', ') + ' — pick a different sender or remove them from this campaign' } };
    }
  }
  // One campaign per sender at a time: a run already active for this
  // sender refuses the start with a 409.
  const runKey = id + ':' + senderDigits;
  if (campaignRuns.has(runKey)) {
    return { status: 409, body: { error: 'Another campaign is already sending from ' + senderDigits + ' — wait for it to finish or stop it first' } };
  }
  // Draft → send conversion happens ONLY after the linked check passes,
  // so a failed start never changes a saved draft.
  if (campaign.type === 'draft') {
    campaign.type = 'send';
    campaign.numbers.forEach((n) => { if (n.status === 'draft') n.status = 'pending'; });
  }
  campaign.status = 'running';
  store.saveBusiness(business);
  campaignRuns.set(runKey, campaign.id);
  // Fire and forget — the runner paces sends (the campaign's own gap,
  // else the business's global bulkGapSeconds, else 8–15s random) and
  // records each result. The runner releases the registry entry when
  // it ends, however it ends.
  runCampaign(id, campaign.id, runKey);
  return { status: 200, body: { status: 'running', campaign } };
}

app.post('/api/business/:id/campaigns/:campaignId/start', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const campaign = getCampaign(business, req.params.campaignId);
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
  const started = startCampaignRun(id, business, campaign);
  res.status(started.status).json(started.body);
});

// Retry the failed numbers of a campaign (2026-12-11, Worker B).
// Only 'failed' numbers are reset to 'pending' — sent numbers are
// never re-sent (the runner only picks 'pending') and pending numbers
// are left alone. The campaign goes back to running through the same
// start machinery as /start, so the sender gate, per-campaign timer
// and one-use-per-lead rules all apply. A refused start restores the
// campaign exactly (failed numbers + status + counts), so a failed
// retry never strands numbers as pending.
app.post('/api/business/:id/campaigns/:campaignId/retry-failed', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const campaign = getCampaign(business, req.params.campaignId);
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
  if (campaign.status === 'running') return res.status(409).json({ error: 'Campaign is already running — stop it first' });
  const failed = campaign.numbers.filter((n) => n.status === 'failed');
  if (!failed.length) return res.status(400).json({ error: 'No failed numbers to retry' });
  // A run already active on this sender refuses the retry with a 409,
  // exactly like /start.
  const senderDigits = resolveCampaignSenderDigits(business, campaign.sendFrom);
  if (campaignRuns.has(id + ':' + senderDigits)) {
    return res.status(409).json({ error: 'Another campaign is already sending from ' + senderDigits + ' — wait for it to finish or stop it first' });
  }
  // Snapshot the failed numbers + status + counts for rollback.
  const snapshot = failed.map((n) => ({ n, status: n.status, error: n.error, sentAt: n.sentAt, sentVia: n.sentVia }));
  const prevStatus = campaign.status;
  const prevSentCount = campaign.sentCount;
  const prevFailedCount = campaign.failedCount;
  for (const n of failed) {
    n.status = 'pending';
    n.error = '';
    delete n.sentAt;
    delete n.sentVia;
  }
  // A finished campaign refuses a start — reopen it as paused first.
  if (campaign.status === 'done') campaign.status = 'paused';
  campaign.sentCount = campaign.numbers.filter((x) => x.status === 'sent').length;
  campaign.failedCount = 0;
  const started = startCampaignRun(id, business, campaign);
  if (started.status !== 200) {
    for (const s of snapshot) {
      s.n.status = s.status;
      s.n.error = s.error;
      if (s.sentAt !== undefined) s.n.sentAt = s.sentAt; else delete s.n.sentAt;
      if (s.sentVia !== undefined) s.n.sentVia = s.sentVia; else delete s.n.sentVia;
    }
    campaign.status = prevStatus;
    campaign.sentCount = prevSentCount;
    campaign.failedCount = prevFailedCount;
    store.saveBusiness(business);
    return res.status(started.status).json(started.body);
  }
  res.json({ status: 'running', campaign, retried: failed.length });
});

// Change a campaign's sender and/or gap while it is ready, paused or a
// draft. A running or finished campaign cannot change mid-flight —
// stop it first. Same validation as create: exactly one linked
// sender ('all' is rejected), gap via bulk.parseGap (5–3600s, null =
// Settings default); fields the body does not carry keep their
// current value. (Campaigns v2, 2026-12-11: per-campaign gap is back.)
app.post('/api/business/:id/campaigns/:campaignId/settings', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const campaign = getCampaign(business, req.params.campaignId);
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
  if (!['ready', 'paused', 'draft'].includes(campaign.status)) {
    return res.status(400).json({ error: 'Campaign settings can only be changed while it is ready, paused or a draft — stop a running campaign first' });
  }
  const parsed = parseCampaignSettings(business, req.body || {}, campaign, { allowUnlinked: campaign.type === 'draft' });
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  campaign.sendFrom = parsed.sendFrom;
  campaign.gapSeconds = parsed.gapSeconds;
  campaign.gapUnit = parsed.gapUnit;
  store.saveBusiness(business);
  res.json({ campaign });
});

// Stop a running campaign URGENTLY: the runner checks the status every
// second while pacing, so the stop takes effect within ~1s. The campaign
// becomes 'paused' — Continue (/start) resumes it from the first
// 'pending' number. Anything else is a 400.
app.post('/api/business/:id/campaigns/:campaignId/stop', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const campaign = getCampaign(business, req.params.campaignId);
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
  if (campaign.status !== 'running') return res.status(400).json({ error: 'Campaign is not running' });
  campaign.status = 'paused';
  store.saveBusiness(business);
  res.json({ status: 'paused', campaign });
});

// Bulk safety stats (2026-12-12, Worker A): today's sending load
// per linked number — sentToday from bulkDailyCounts[YYYY-MM-DD],
// cap from bulkDailyCap (0 = no cap) — plus the last logout record
// (null when no logout was ever recorded). Read-only; the Bulk page
// renders it as "Sending load today".
app.get('/api/business/:id/bulk-stats', (req, res) => {
  const business = store.getBusiness(businessId(req));
  // PUBLIC by design (2026-12-13 coordinator fix): the Bulk page's
  // "Sending load today" card fetches this without any token, and it
  // carries no private data (per-number sent-today counts + last
  // logout). It must NOT be behind adminAccessGate — gating it broke
  // the Bulk page and 4 bulk-safety tests.
  const today = new Date().toISOString().slice(0, 10);
  const cap = typeof business.bulkDailyCap === 'number' ? business.bulkDailyCap : 50;
  const counts = (business.bulkDailyCounts && business.bulkDailyCounts[today]) || {};
  const senders = whatsapp.ensureAccounts(business).map((a) => {
    const phone = String((a && a.phone) || '').replace(/\D/g, '');
    return { phone, linked: !!(a && a.linked === true), sentToday: counts[phone] || 0, cap };
  });
  res.json({ senders, businessLastLogout: business.lastLogout || null });
});

// List campaigns, newest first (numbers included — no cap on count).
app.get('/api/business/:id/campaigns', (req, res) => {
  const business = store.getBusiness(businessId(req));
  const list = (business.campaigns || []).slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  res.json({ campaigns: list });
});

// One campaign. Draft numbers carry their wa.me link so the owner can open them.
app.get('/api/business/:id/campaigns/:campaignId', (req, res) => {
  const business = store.getBusiness(businessId(req));
  const campaign = getCampaign(business, req.params.campaignId);
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
  const out = { ...campaign };
  if (campaign.type === 'draft') {
    // Each draft link carries that number's own message when it has
    // one (leads drafts), else the shared campaign message.
    out.numbers = campaign.numbers.map((n) => ({ ...n, waLink: bulk.waLink(n.phone, (n.message && String(n.message).trim()) ? n.message : campaign.message) }));
  }
  res.json({ campaign: out });
});

// Send one number now (draft campaigns, or a failed number in any campaign).
app.post('/api/business/:id/campaigns/:campaignId/send-one', async (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const campaign = getCampaign(business, req.params.campaignId);
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
  const phone = bulk.normalizeNumber((req.body || {}).phone || '');
  if (!phone) return res.status(400).json({ error: 'phone is required' });
  const n = campaign.numbers.find((x) => x.phone === phone);
  if (!n) return res.status(404).json({ error: 'Number is not in this campaign' });
  // Send from the campaign's chosen sender (primary / all / specific),
  // resolved to a number that is live right now — same resolution as
  // the runner, so a draft's "Send now" never uses a dead socket.
  const liveSenders = liveCampaignSenders(business, campaign);
  if (!liveSenders.length) return res.status(400).json({ error: 'WhatsApp not linked — link it on the Connect page first' });
  const via = liveSenders[0];
  // Per-recipient message (Campaigns v2): a leads number carries its
  // own message, everyone else the shared campaign text.
  const text = (n.message && String(n.message).trim()) ? n.message : campaign.message;
  try {
    const session = whatsapp.getSession(id, via);
    if (!session.sock || !whatsapp.isLiveLinked(id, via)) throw new Error('WhatsApp not linked');
    // The campaign's attachment (if any) rides along, same as the runner.
    const media = campaign.mediaId ? (business.media || []).find((m) => m.id === campaign.mediaId) : null;
    let buffer = null;
    if (media) {
      const filePath = path.join(UPLOAD_ROOT, id, media.filename);
      if (fs.existsSync(filePath)) buffer = fs.readFileSync(filePath);
    }
    const pnJid = n.phone.replace(/\D/g, '') + '@s.whatsapp.net';
    // Same LID send fallback as the runner (see runCampaign above):
    // a cold PN 400s when the recipient is LID-migrated, so a known
    // LID is tried first and a bad-request resolves the LID via
    // onWhatsApp and retries once via @lid on this same socket.
    const sent = await bulk.sendBulkMessage(session.sock, pnJid, media, buffer, text, {
      business,
      isBadRequestError: whatsapp.isBadRequestError,
      alternateJidFor: whatsapp.alternateJidFor,
      onLidLearned: async (lid, phone) => {
        business.lidToPhone = business.lidToPhone || {};
        business.lidToPhone[lid] = phone;
        store.saveBusiness(business);
      },
    });
    n.status = 'sent';
    n.error = '';
    n.sentVia = via;
    n.sentJid = (sent && sent.jid) ? sent.jid : pnJid;
    n.viaLid = !!(sent && sent.viaLid);
    n.sentAt = new Date().toISOString();
    // Same bookkeeping as the runner: Client record + lead used-by.
    if (campaign.saveAsClients !== false) {
      clients.saveClient(business, { phone: n.phone, campaignId: campaign.id, campaignName: campaign.name || '', message: text });
    }
    if (n.leadId) markLeadSent(business, n.leadId, via);
  } catch (e) {
    n.status = 'failed';
    // Plain-language reason for a bad-request (see runCampaign) — the
    // raw Baileys error stays in the server log, never in the UI.
    n.error = bulk.plainBulkFailureReason(e).slice(0, 120);
    campaign.failedCount = campaign.numbers.filter((x) => x.status === 'failed').length;
    campaign.sentCount = campaign.numbers.filter((x) => x.status === 'sent').length;
    store.saveBusiness(business);
    return res.status(502).json({ error: 'Send failed: ' + n.error, campaign });
  }
  campaign.sentCount = campaign.numbers.filter((x) => x.status === 'sent').length;
  campaign.failedCount = campaign.numbers.filter((x) => x.status === 'failed').length;
  if (campaign.numbers.every((x) => x.status === 'sent')) campaign.status = 'done';
  store.saveBusiness(business);
  res.json({ campaign, number: n });
});


// --- Campaigns v2: clients, campaign leads, do-not-reply (2026-12-11) ---

// List the saved Clients, newest last (send order), plus the number
// the next Client will get.
app.get('/api/business/:id/clients', (req, res) => {
  const business = store.getBusiness(businessId(req));
  res.json({
    clients: clients.listClients(business),
    nextClientNumber: (typeof business.clientCounter === 'number' ? business.clientCounter : 0) + 1,
    nextClientName: clients.nextClientName(business),
  });
});

// Normalize a board/import phone for campaign leads: the platform's
// Pakistani normalization first, then a plain 10–15 digit
// international number as-is. Returns the +digits form or null.
function normalizeLeadPhone(raw) {
  const pk = bulk.normalizeNumber(raw);
  if (pk) return pk;
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length >= 10 && d.length <= 15) return '+' + d;
  return null;
}

// Parse admin-uploaded leads text (Campaigns v2, 2026-12-12): one lead
// per line, in any of three shapes — "phone | message", CSV
// "phone,message" (split on the FIRST comma, so the message may hold
// commas), or a bare phone (uses defaultMessage, or '' when none).
// Blank lines are not leads and are ignored. Returns
// { leads: [{ phone, message }] } — phones pass through raw and are
// normalized + validated by appendCampaignLeads, so an unusable phone
// or an empty message counts as skipped there, never imported.
function parseAdminLeadsText(text, defaultMessage) {
  const fallback = String(defaultMessage || '').trim();
  const leads = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let phone = line;
    let message = '';
    const pipe = line.indexOf('|');
    const comma = line.indexOf(',');
    if (pipe !== -1) {
      phone = line.slice(0, pipe).trim();
      message = line.slice(pipe + 1).trim();
    } else if (comma !== -1) {
      phone = line.slice(0, comma).trim();
      message = line.slice(comma + 1).trim();
    }
    if (!message) message = fallback;
    leads.push({ phone, message });
  }
  return { leads };
}

// Append parsed board leads to business.campaignLeads, deduping by
// boardId first, then by phone+message. A lead with no usable phone
// or no message counts as skipped, not imported. Returns
// { imported, skipped }. Mutates the business record; the caller
// saves it.
function appendCampaignLeads(business, incoming, source) {
  const existing = Array.isArray(business.campaignLeads) ? business.campaignLeads : [];
  const byBoard = new Set(existing.filter((l) => l && l.boardId != null).map((l) => String(l.boardId)));
  const byPhoneMsg = new Set(existing.map((l) => (l && l.phone ? String(l.phone) : '') + '|' + (l && l.message ? String(l.message).trim() : '')));
  let imported = 0, skipped = 0;
  for (const raw of incoming || []) {
    const phone = normalizeLeadPhone(raw && raw.phone);
    const message = String((raw && raw.message) || '').trim();
    if (!phone || !message) { skipped++; continue; }
    const boardId = (raw && raw.boardId !== undefined && raw.boardId !== null && String(raw.boardId).trim() !== '')
      ? String(raw.boardId)
      : null;
    const key = phone + '|' + message;
    if ((boardId && byBoard.has(boardId)) || byPhoneMsg.has(key)) { skipped++; continue; }
    const rec = {
      id: 'cl_' + Date.now() + '_' + imported,
      boardId,
      name: String((raw && raw.name) || '').trim(),
      phone,
      message,
      usedBy: [],
      consumed: false,
      source: (raw && raw.source) || source || 'board',
      createdAt: new Date().toISOString(),
    };
    for (const extra of ['country', 'place', 'type', 'status', 'channel']) {
      if (raw && raw[extra] !== undefined && raw[extra] !== null && String(raw[extra]).trim() !== '') rec[extra] = String(raw[extra]);
    }
    existing.push(rec);
    if (boardId) byBoard.add(boardId);
    byPhoneMsg.add(key);
    imported++;
  }
  business.campaignLeads = existing;
  return { imported, skipped };
}

// Sync campaign leads from the live board for one business. This is
// the ONE board-import core: the manual import route and the
// automatic 6h timer both call it, so the two paths can never drift
// apart. Fetch + append + record the last-sync result, then save.
// The dedupe in appendCampaignLeads covers every existing lead —
// consumed or used — so a consumed lead is never re-imported and an
// existing lead's usedBy/consumed is never touched; only brand-new
// leads are appended. Manually-added leads (boardId null) are only
// ever skipped-by-duplicate, never modified. Returns
// { imported, skipped, source }. On a fetch failure it still records
// the failure on the business (lastBoardSync.error), saves, and
// rethrows — the caller decides the HTTP status; the timer just logs
// it and retries next cycle.
async function syncBoardLeads(businessId) {
  const business = store.getBusiness(businessId);
  const mod = loadBoardLeads();
  if (!mod || typeof mod.fetchBoardLeads !== 'function') {
    const err = 'Board leads module (src/board-leads.js) is not installed yet';
    business.lastBoardSync = { at: new Date().toISOString(), imported: 0, skipped: 0, source: null, error: err };
    store.saveBusiness(business);
    throw new Error(err);
  }
  try {
    const fetched = await mod.fetchBoardLeads();
    const result = appendCampaignLeads(business, (fetched && fetched.leads) || [], 'board');
    const source = (fetched && fetched.source) || 'board';
    business.lastBoardSync = { at: new Date().toISOString(), imported: result.imported, skipped: result.skipped, source };
    store.saveBusiness(business);
    console.log(`Board sync (${businessId}): imported ${result.imported}, skipped ${result.skipped} (source ${source})`);
    return { imported: result.imported, skipped: result.skipped, source };
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 200);
    business.lastBoardSync = { at: new Date().toISOString(), imported: 0, skipped: 0, source: null, error: msg };
    store.saveBusiness(business);
    console.error(`Board sync (${businessId}) failed: ${msg}`);
    throw e;
  }
}

// List campaign leads. ?sender=<digits> marks each lead with
// availableToSender — false when the lead is consumed or this sender
// already used it. Without a sender, availableToSender is just
// !consumed.
app.get('/api/business/:id/campaign-leads', (req, res) => {
  const business = store.getBusiness(businessId(req));
  // PUBLIC by design (2026-12-13 coordinator fix): the Leads Campaign
  // wizard (public/bulk.js) fetches this without any token. Only the
  // ADMIN upload route (/campaign-leads/admin) is gated. Gating this
  // broke the leads wizard, board auto-sync tests and campaigns-v2.
  const sender = String(req.query.sender || '').replace(/\D/g, '');
  const leads = (business.campaignLeads || []).map((l) => ({
    id: l.id,
    boardId: l.boardId || null,
    name: l.name || '',
    phone: l.phone,
    message: l.message,
    usedBy: Array.isArray(l.usedBy) ? l.usedBy.slice() : [],
    consumed: l.consumed === true,
    availableToSender: sender
      ? !(l.consumed === true) && !(Array.isArray(l.usedBy) && l.usedBy.includes(sender))
      : !(l.consumed === true),
    source: l.source || 'board',
  }));
  // Last automatic/manual board sync for this business (see
  // syncBoardLeads): { at, imported, skipped, source, error? } or
  // null when no board sync has ever run.
  res.json({ leads, total: leads.length, lastBoardSync: business.lastBoardSync || null });
});

// Import campaign leads. { source: 'board' } pulls the live board via
// Worker B's src/board-leads.js (fetchBoardLeads); { leads: [...] }
// parses a board-format array/object with parseBoardLeads. Both paths
// dedupe by boardId then phone+message and append only the new ones.
app.post('/api/business/:id/campaign-leads/import', async (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  // PUBLIC by design (2026-12-13 coordinator fix): the Leads Campaign
  // wizard (public/bulk.js) imports board leads without any token.
  // Only the ADMIN upload route (/campaign-leads/admin) is gated.
  const b = req.body || {};
  const mod = loadBoardLeads();
  if (!mod || typeof mod.parseBoardLeads !== 'function') {
    return res.status(503).json({ error: 'Board leads module (src/board-leads.js) is not installed yet — the board import lands with Worker B' });
  }
  try {
    if (b.source === 'board') {
      if (typeof mod.fetchBoardLeads !== 'function') {
        return res.status(503).json({ error: 'Board leads module (src/board-leads.js) is not installed yet — the board import lands with Worker B' });
      }
      // Shared core with the automatic sync (syncBoardLeads) — same
      // fetch, same dedupe, same last-sync record. Response shape
      // unchanged: { imported, skipped, source }.
      const result = await syncBoardLeads(id);
      return res.json({ imported: result.imported, skipped: result.skipped, source: result.source });
    }
    if (Array.isArray(b.leads) || (b.leads && typeof b.leads === 'object')) {
      const parsed = mod.parseBoardLeads(b.leads);
      const result = appendCampaignLeads(business, (parsed && parsed.leads) || [], 'board');
      store.saveBusiness(business);
      return res.json({ imported: result.imported, skipped: result.skipped + ((parsed && parsed.skipped) || 0), source: 'upload', errors: (parsed && parsed.errors) || [] });
    }
    return res.status(400).json({ error: 'Send { source: "board" } to import from the leads board, or { leads: [...] } with board-format leads' });
  } catch (e) {
    return res.status(502).json({ error: 'Board import failed: ' + String((e && e.message) || e).slice(0, 200) });
  }
});

// Add one campaign lead by hand. Phone normalizes via
// bulk.normalizeNumber; message is required.
app.post('/api/business/:id/campaign-leads', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const b = req.body || {};
  const phone = bulk.normalizeNumber(b.phone || '');
  if (!phone) return res.status(400).json({ error: 'A valid phone number is required, e.g. 03XXXXXXXXX or +92XXXXXXXXXX' });
  const message = String(b.message || '').trim();
  if (!message) return res.status(400).json({ error: 'message is required — write the message this lead will receive' });
  business.campaignLeads = Array.isArray(business.campaignLeads) ? business.campaignLeads : [];
  const lead = {
    id: 'cl_' + Date.now(),
    boardId: null,
    name: String(b.name || '').trim(),
    phone,
    message,
    usedBy: [],
    consumed: false,
    source: 'manual',
    createdAt: new Date().toISOString(),
  };
  business.campaignLeads.push(lead);
  store.saveBusiness(business);
  res.status(201).json({ lead });
});

// Admin leads upload (2026-12-12, Zaib): the Admin panel uploads leads
// the same way Muse does — a TXT/CSV file (multipart field 'file') OR
// a pasted blob (JSON { text, message }) — into the SAME campaign-leads
// store the Leads Campaign reads. Each line is "phone | message", CSV
// "phone,message", or a bare phone (uses the 'message' default).
// Token-gated like every other admin endpoint: a missing/wrong ?t=
// gets a plain 404, never a hint. Dedupe (boardId, then phone+message)
// and consumed-never-comes-back both live in appendCampaignLeads —
// this route only parses and appends. Files are held in memory, never
// written to disk; same multer style as the media upload.
const uploadAdminLeadsFile = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const name = String(file.originalname || '').toLowerCase();
    const ok = /\.txt$/.test(name) || /\.csv$/.test(name)
      || /^(text\/plain|text\/csv|application\/csv)$/.test(file.mimetype || '');
    cb(ok ? null : new Error('Only .txt or .csv files are allowed'), ok);
  },
});

app.post('/api/business/:id/campaign-leads/admin', (req, res, next) => {
  if (!adminAccessGate(req, res, store.getBusiness(businessId(req)))) return;
  uploadAdminLeadsFile.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Upload failed' });
    next();
  });
}, (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const b = req.body || {};
  const text = req.file ? req.file.buffer.toString('utf8') : String(b.text || '');
  if (!text.trim()) return res.status(400).json({ error: 'Upload a .txt/.csv file or paste leads — one per line: phone | message, phone,message, or just the phone' });
  const parsed = parseAdminLeadsText(text, b.message || '');
  const result = appendCampaignLeads(business, parsed.leads, 'admin');
  store.saveBusiness(business);
  res.json({ imported: result.imported, skipped: result.skipped, total: result.imported + result.skipped });
});

// Remove one campaign lead (permanent). PUBLIC by design
// (2026-12-13 coordinator fix): removing a lead from YOUR campaign
// list is part of the business-user leads flow (campaigns-v2 D9/D11),
// like listing/importing — only the ADMIN upload is gated.
app.post('/api/business/:id/campaign-leads/:leadId/remove', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const before = (business.campaignLeads || []).length;
  business.campaignLeads = (business.campaignLeads || []).filter((l) => l.id !== req.params.leadId);
  if (business.campaignLeads.length === before) return res.status(404).json({ error: 'Campaign lead not found' });
  store.saveBusiness(business);
  res.json({ ok: true, removed: req.params.leadId });
});

// Replace the GLOBAL do-not-reply list (2026-12-11, Zaib — supersedes
// the per-account route). ONE shared list for the whole business: once
// a number is on it, no linked account replies to it, whichever number
// the message arrives on. Each entry normalizes to digits only and
// dedupes; junk entries drop out.
app.post('/api/business/:id/do-not-reply', (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  const numbers = Array.isArray((req.body || {}).numbers) ? req.body.numbers : [];
  const seen = new Set();
  const doNotReply = [];
  // Normalize to the canonical digit form (the pool rule: a local
  // 03XXXXXXXXX becomes 92XXXXXXXXXX, an international number passes
  // through) — the gate compares against the digits of the incoming
  // JID, so a locally-typed number must match the same way. Junk
  // entries drop out; duplicates collapse.
  for (const raw of numbers) {
    const d = numberPool.normalizePoolPhone(raw);
    if (d && !seen.has(d)) { seen.add(d); doNotReply.push(d); }
  }
  business.doNotReply = doNotReply;
  store.saveBusiness(business);
  res.json({ doNotReply });
});

// --- WhatsApp channels (2026-12-12, Worker C) ---------------------
// Channels the bot's own number follows, and whose links new
// customers get once after their first reply. Unlimited adds.
// A channel is { id, name, link, jid, addedAt } — jid is resolved
// from the link via a live socket when one exists, and resolved
// later (on connect / on next add) when no socket is live.

// Live sockets of one business, in accounts[] order — the sockets a
// channel follow/unfollow runs against.
function liveChannelSockets(business) {
  const socks = [];
  for (const a of whatsapp.ensureAccounts(business)) {
    if (!a || !a.phone) continue;
    if (!whatsapp.isLiveLinked(business.id, a.phone)) continue;
    const session = whatsapp.getSession(business.id, a.phone);
    if (session && session.sock) socks.push(session.sock);
  }
  return socks;
}

app.get('/api/business/:id/channels', (req, res) => {
  const business = store.getBusiness(businessId(req));
  if (!adminAccessGate(req, res, business)) return;
  res.json({ channels: Array.isArray(business.channels) ? business.channels : [] });
});

app.post('/api/business/:id/channels', async (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  if (!adminAccessGate(req, res, business)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const link = String(b.link || '').trim();
  if (!name) return res.status(400).json({ error: 'name is required' });
  const code = channels.parseChannelLink(link);
  if (!code) return res.status(400).json({ error: 'link must be a WhatsApp channel link, e.g. https://whatsapp.com/channel/AbCdEfGh123' });
  business.channels = Array.isArray(business.channels) ? business.channels : [];
  // Same invite code twice is the same channel — return the stored
  // one instead of duplicating it (the invite would list it twice).
  const existing = business.channels.find((c) => c && channels.parseChannelLink(c.link || '') === code);
  if (existing) return res.json({ channel: existing });
  // Resolve the channel JID via a live socket when one exists; with
  // no socket live the channel is stored with jid null and resolved
  // later (on the next connect / next add).
  let jid = null;
  const socks = liveChannelSockets(business);
  for (const sock of socks) {
    jid = await channels.resolveChannelJid(sock, link);
    if (jid) break;
  }
  const channel = {
    id: 'ch_' + Date.now(),
    name,
    link,
    jid,
    addedAt: new Date().toISOString(),
  };
  business.channels.push(channel);
  store.saveBusiness(business);
  // Follow immediately on every live socket of the business.
  // Best-effort: a follow failure never fails the add.
  for (const sock of socks) {
    try { await channels.followAllChannels(business, sock); } catch (_) {}
  }
  res.status(201).json({ channel });
});

app.delete('/api/business/:id/channels/:channelId', async (req, res) => {
  const id = businessId(req);
  const business = store.getBusiness(id);
  if (!adminAccessGate(req, res, business)) return;
  const channel = (business.channels || []).find((c) => c && c.id === req.params.channelId);
  if (!channel) return res.status(404).json({ error: 'Channel not found' });
  business.channels = (business.channels || []).filter((c) => c.id !== req.params.channelId);
  store.saveBusiness(business);
  // Unfollow on every live socket, best-effort — it must never block
  // the delete.
  if (channel.jid) {
    for (const sock of liveChannelSockets(business)) {
      try {
        if (sock && typeof sock.newsletterUnfollow === 'function') await sock.newsletterUnfollow(channel.jid);
      } catch (_) {}
    }
  }
  res.json({ ok: true, removed: req.params.channelId });
});

// Keep the old disconnect route name working too (it is defined above).
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message || 'Server error' });
});

app.listen(PORT, () => {
  console.log(`Musa WhatsApp Bot Platform running on http://localhost:${PORT}`);
  console.log('Dashboard: http://localhost:' + PORT + '/  (businessId defaults to musa-social-store)');
  if (!process.env.GEMINI_API_KEY) console.log('Note: GEMINI_API_KEY not set — customer replies use the facts fallback and Brain Chat confirms locally from the owner\'s own words (see src/ai.js fallbackReply / localBrainConfirmation)');
  // One-time pool-history migration (2026-11-23): numbers uploaded before
  // history tracking existed (the live pool already holds 100) get one
  // seed history entry, so the dashboard's "numbers uploaded" card is
  // true from the first load. Never fatal to boot.
  try {
    const pool = numberPool.loadPool();
    if (numberPool.seedPoolHistoryIfMissing(pool)) numberPool.savePool(pool);
  } catch (_) { /* history is a nice-to-have; boot must not fail */ }
  // Reconnect linked sessions from the persisted auth state, so a
  // restart / redeploy never silently kills the link (and /status never
  // has to lie about it). Runs in the background; a failed restore is
  // logged, never fatal to boot.
  whatsapp.restoreLinkedSessions().catch((e) => console.error('Session restore failed:', (e && e.message) || e));

  // AUTOMATIC BOARD-LEADS SYNC (2026-12-11, Zaib: leads must keep
  // uploading non-stop): the board hunt adds leads every 6h, so the
  // bot pulls them on the same cadence — once a few minutes after
  // boot (a fresh deploy picks up new leads without waiting 6h) and
  // then every 6h. In-process timer only: no cron job, no new
  // dependency. Only the musa-social-store business is synced. A
  // failed fetch is logged + recorded on the business (lastBoardSync)
  // and retried next cycle — it never crashes the process and never
  // wipes existing leads. Overlapping runs are skipped (a slow fetch
  // must not stack up). Env overrides exist for tests only:
  // BOARD_SYNC_INTERVAL_MS / BOARD_SYNC_BOOT_DELAY_MS.
  const BOARD_SYNC_INTERVAL_MS = Number(process.env.BOARD_SYNC_INTERVAL_MS) > 0
    ? Number(process.env.BOARD_SYNC_INTERVAL_MS) : 6 * 60 * 60 * 1000;
  const BOARD_SYNC_BOOT_DELAY_MS = Number(process.env.BOARD_SYNC_BOOT_DELAY_MS) >= 0
    ? Number(process.env.BOARD_SYNC_BOOT_DELAY_MS) : 3 * 60 * 1000;
  let boardSyncRunning = false;
  async function runBoardAutoSync() {
    if (boardSyncRunning) return;
    boardSyncRunning = true;
    try { await syncBoardLeads('musa-social-store'); }
    catch (_) { /* syncBoardLeads already logged + recorded the failure */ }
    finally { boardSyncRunning = false; }
  }
  setTimeout(runBoardAutoSync, BOARD_SYNC_BOOT_DELAY_MS);
  setInterval(runBoardAutoSync, BOARD_SYNC_INTERVAL_MS);
});

// Exported for tests (test-board-auto-sync.js drives syncBoardLeads
// directly + over HTTP). Requiring this module still boots the server.
module.exports = { app, syncBoardLeads, appendCampaignLeads, parseAdminLeadsText };
