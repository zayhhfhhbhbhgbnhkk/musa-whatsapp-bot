// Admin username + password login (2026-12-13, Worker E): an
// ADDITIONAL way into the admin panel, next to the private token link
// (super-admin) and approved-device tokens — never a replacement.
// Correct credentials mint a server-side random session token
// (30-day expiry, revocable); the token is stored only as a SHA-256
// hash and is accepted everywhere the private link token is accepted
// (adminTokenOk / adminAccessGate / activity.html), so a logged-in
// admin has exactly the same powers as the token link. Device
// approval for other users is untouched.
//
// Password storage: Node built-in crypto.scrypt only, salt+hash,
// never the plaintext, never logged, never returned to any client.
// The login record lives in its own file (data/admin-auth.json) so
// it can never leak through publicBusiness() or any business API.
//
// SEEDED DEFAULT LOGIN: on first boot with no admin login stored,
// the login below is seeded. The two constants hold ONLY hashes of
// the default credential — the username as a SHA-256 of its
// lowercase form, the password as a scrypt salt+hash. The default
// credential itself is NEVER written in this file, in any test, log
// or commit. It is extremely weak and anyone can guess it: the panel
// shows a prominent warning (mustChangePassword) until the admin
// changes it, and the setup route refuses the seeded password as a
// new password. Username matching is case-insensitive; password
// matching is exact and case-sensitive.
//
// Rate limit: max 5 failed login tries per device/IP per 15 minutes,
// then a temporary lockout (see MAX_FAILED_ATTEMPTS /
// FAILED_WINDOW_MS). Failed attempts are also logged in activity.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const store = require('./store');

const AUTH_FILE = path.join(store.DATA_DIR, 'admin-auth.json');

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_USERNAME_LEN = 64;
const MIN_PASSWORD_LEN = 8;

// Seeded default admin login — HASHES ONLY, see the header comment.
// Format: scrypt:<saltHex>:<derivedHex> (scrypt N=16384 r=8 p=1,
// 64-byte key). The username hash is SHA-256 of the lowercase
// default username.
const SEED_USERNAME_SHA256 = 'b7fb217694ae2d305e766608d250f797daa984e4ac4b5fa638a729be352f2fcd';
const SEED_PASSWORD_SCRYPT = 'scrypt:b8618613c45ec4d73ccce20edbcb9255:e1102b3766c198a7fb8cffdbe7d528eff5cf7126e3b241a1f7c33c357f98a3cac38d90a2248a18d71f5024c6c44b7f3f1eaf2de745e25ff413ad8800628cfc4a';

// Rate limit: max 5 failed login tries per device/IP per 15 minutes.
const MAX_FAILED_ATTEMPTS = 5;
const FAILED_WINDOW_MS = 15 * 60 * 1000;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

// In-memory failed-login attempts: client key -> [epoch ms, ...].
// Best-effort only — a restart clears the counters, the password
// hash is still the real protection.
const failedLogins = new Map();

// --- Password hashing (scrypt, built-in crypto only) ---

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return 'scrypt:' + salt.toString('hex') + ':' + derived.toString('hex');
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[1], 'hex');
    expected = Buffer.from(parts[2], 'hex');
  } catch (_) {
    return false;
  }
  if (!salt.length || !expected.length) return false;
  let derived;
  try {
    derived = crypto.scryptSync(String(password), salt, expected.length, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  } catch (_) {
    return false;
  }
  if (derived.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(derived, expected);
  } catch (_) {
    return false;
  }
}

// Username matching is case-insensitive: compare SHA-256 hashes of
// the trimmed lowercase username, so the seeded username never has
// to be stored (or written) in plaintext.
function hashUsername(username) {
  return crypto.createHash('sha256').update(String(username || '').trim().toLowerCase()).digest('hex');
}

// True when the candidate password is the seeded default password
// (checked against the seed hash only — the value itself is never
// needed). The setup route refuses it as a new password.
function passwordIsSeeded(password) {
  if (!password) return false;
  return verifyPassword(password, SEED_PASSWORD_SCRYPT);
}

// --- Persistence (data/admin-auth.json) ---
//
//   { login: { username: <plaintext, only after a setup/change —
//              null while the seed is in use>,
//              usernameHash: <sha256 hex of lowercase username>,
//              passwordHash: <scrypt:...>,
//              mustChangePassword: true|false,
//              updatedAt: <ISO> },
//     sessions: [{ tokenHash: <sha256 hex>, createdAt, expiresAt }] }

function readAuthFile() {
  try {
    const data = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    if (data && typeof data === 'object') return data;
  } catch (_) { /* missing or corrupt — re-seed below */ }
  return null;
}

function writeAuthFile(data) {
  fs.mkdirSync(store.DATA_DIR, { recursive: true });
  fs.writeFileSync(AUTH_FILE, JSON.stringify(data, null, 2));
}

function seededLogin() {
  return {
    username: null,
    usernameHash: SEED_USERNAME_SHA256,
    passwordHash: SEED_PASSWORD_SCRYPT,
    mustChangePassword: true,
    updatedAt: new Date().toISOString(),
  };
}

function loadAuth() {
  let data = readAuthFile();
  if (!data || !data.login || typeof data.login !== 'object' || !data.login.passwordHash) {
    data = { login: seededLogin(), sessions: [] };
    writeAuthFile(data);
    return data;
  }
  if (!Array.isArray(data.sessions)) data.sessions = [];
  return data;
}

function saveAuth(data) {
  writeAuthFile(data);
  return data;
}

// Create the seeded login on first boot (no file yet). Called at
// require time so the seeded login works from the first boot.
function ensureSeededLogin() {
  loadAuth();
}

// --- Login record ---

// Public login state for the panel: the display username (null while
// the seed is in use — the seeded username is never exposed) and
// whether the weak seeded password is still in use.
function getLoginInfo() {
  const data = loadAuth();
  return {
    username: data.login.username || null,
    mustChangePassword: data.login.mustChangePassword === true,
  };
}

function verifyLogin(username, password) {
  if (typeof username !== 'string' || typeof password !== 'string') return false;
  if (!username.trim() || !password) return false;
  const data = loadAuth();
  const login = data.login;
  if (!login || !login.usernameHash || !login.passwordHash) return false;
  const usernameHash = hashUsername(username);
  const a = Buffer.from(usernameHash);
  const b = Buffer.from(String(login.usernameHash));
  if (a.length !== b.length) return false;
  let usernameOk = false;
  try { usernameOk = crypto.timingSafeEqual(a, b); } catch (_) { usernameOk = false; }
  if (!usernameOk) return false;
  return verifyPassword(password, login.passwordHash);
}

// Store a new admin login (setup / change form). Hashes the password,
// clears the must-change flag, and revokes EVERY session token —
// including the one the change came from, so the caller must mint a
// fresh session afterwards when the change came from a session.
function setLogin(username, newPassword) {
  const data = loadAuth();
  const clean = String(username || '').trim().slice(0, MAX_USERNAME_LEN);
  data.login = {
    username: clean || null,
    usernameHash: hashUsername(clean),
    passwordHash: hashPassword(newPassword),
    mustChangePassword: false,
    updatedAt: new Date().toISOString(),
  };
  data.sessions = [];
  saveAuth(data);
  return getLoginInfo();
}

// --- Sessions ---

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function mintSession(meta) {
  const data = loadAuth();
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  // Firebase user sessions (2026-12-13): mintSession accepts an
  // optional { uid, role } — stored on the session record so the
  // caller can be resolved later. Admin (password-login) sessions
  // pass nothing and keep uid/role null, exactly as before.
  const m = (meta && typeof meta === 'object') ? meta : {};
  const session = {
    tokenHash: hashSessionToken(token),
    uid: typeof m.uid === 'string' && m.uid ? m.uid : null,
    role: typeof m.role === 'string' && m.role ? m.role : null,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
  };
  data.sessions.push(session);
  saveAuth(data);
  return { token, createdAt: session.createdAt, expiresAt: session.expiresAt };
}

// Session info for a platform token: null when unknown, revoked or
// expired; otherwise { uid, role, isAdmin, expiresAt }. isAdmin is
// true exactly when the session carries no uid — i.e. a super-admin
// (password-login / private-link) session, never a Firebase user.
function getSessionInfo(token) {
  const session = verifySessionToken(token);
  if (!session) return null;
  return {
    uid: session.uid || null,
    role: session.role || null,
    isAdmin: !session.uid,
    expiresAt: session.expiresAt,
  };
}

// Revoke every platform session carrying this Firebase uid (admin
// user-revoke route). Returns how many sessions were removed.
function revokeSessionsForUid(uid) {
  if (!uid) return 0;
  const data = loadAuth();
  const before = data.sessions.length;
  data.sessions = data.sessions.filter((s) => !s || s.uid !== uid);
  if (data.sessions.length !== before) saveAuth(data);
  return before - data.sessions.length;
}

// Verify a session token: returns the session record, or null when
// unknown, revoked or expired. Expired sessions are pruned (and the
// file saved) as a side effect.
function verifySessionToken(token) {
  if (typeof token !== 'string' || !token) return null;
  const data = loadAuth();
  const now = Date.now();
  let pruned = false;
  const kept = [];
  let found = null;
  const wanted = Buffer.from(hashSessionToken(token));
  for (const s of data.sessions) {
    if (!s || typeof s.tokenHash !== 'string' || !s.expiresAt) continue;
    if (Date.parse(s.expiresAt) <= now) { pruned = true; continue; }
    kept.push(s);
    if (!found) {
      const expected = Buffer.from(s.tokenHash);
      if (expected.length === wanted.length) {
        try { if (crypto.timingSafeEqual(wanted, expected)) found = s; } catch (_) { /* not equal */ }
      }
    }
  }
  if (pruned) {
    data.sessions = kept;
    saveAuth(data);
  }
  return found;
}

function revokeSession(token) {
  if (typeof token !== 'string' || !token) return false;
  const data = loadAuth();
  const wanted = hashSessionToken(token);
  const before = data.sessions.length;
  data.sessions = data.sessions.filter((s) => s && s.tokenHash !== wanted);
  if (data.sessions.length !== before) saveAuth(data);
  return data.sessions.length !== before;
}

function revokeAllSessions() {
  const data = loadAuth();
  if (!data.sessions.length) return 0;
  const n = data.sessions.length;
  data.sessions = [];
  saveAuth(data);
  return n;
}

// --- Rate limit (failed logins per device/IP) ---

// Client key for the rate limit: the first X-Forwarded-For hop
// (Railway proxies) falling back to the socket address. Never
// logged with a password — only the key and the attempt count.
function clientKey(req) {
  const forwarded = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  if (forwarded) return 'ip:' + forwarded;
  const ip = (req && (req.ip || (req.socket && req.socket.remoteAddress))) || 'unknown';
  return 'ip:' + String(ip);
}

function pruneFailedLogins(key, now) {
  const list = (failedLogins.get(key) || []).filter((t) => now - t < FAILED_WINDOW_MS);
  if (list.length) failedLogins.set(key, list);
  else failedLogins.delete(key);
  return list;
}

// { locked: true, retryAfterSeconds } when 5 failures already landed
// inside the last 15 minutes; { locked: false } otherwise. Attempts
// made while locked are NOT recorded, so the lockout cannot be
// extended forever by keep trying.
function loginLockStatus(key) {
  const now = Date.now();
  const list = pruneFailedLogins(key, now);
  if (list.length < MAX_FAILED_ATTEMPTS) return { locked: false, retryAfterSeconds: 0 };
  const retryAfterSeconds = Math.max(1, Math.ceil((list[0] + FAILED_WINDOW_MS - now) / 1000));
  return { locked: true, retryAfterSeconds };
}

function recordFailedLogin(key) {
  const now = Date.now();
  const list = pruneFailedLogins(key, now);
  list.push(now);
  failedLogins.set(key, list);
}

function clearFailedLogins(key) {
  failedLogins.delete(key);
}

ensureSeededLogin();

module.exports = {
  SESSION_TTL_MS,
  MAX_USERNAME_LEN,
  MIN_PASSWORD_LEN,
  MAX_FAILED_ATTEMPTS,
  FAILED_WINDOW_MS,
  SEED_USERNAME_SHA256,
  SEED_PASSWORD_SCRYPT,
  hashPassword,
  verifyPassword,
  hashUsername,
  passwordIsSeeded,
  getLoginInfo,
  verifyLogin,
  setLogin,
  mintSession,
  getSessionInfo,
  revokeSessionsForUid,
  verifySessionToken,
  revokeSession,
  revokeAllSessions,
  clientKey,
  loginLockStatus,
  recordFailedLogin,
  clearFailedLogins,
};
