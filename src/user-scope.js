// user-scope.js — who is calling, and per-business ownership.
// The platform session token travels as `Authorization: Bearer <token>`
// (the same token admin-auth.js mints — for the super-admin it has no
// uid, for a Firebase-signed-in user it carries uid + role).
//   resolveCaller(req) -> { type: 'super-admin' }            (no uid)
//                       | { type: 'user', uid, role }        (Firebase user)
//                       | { type: 'anonymous' }              (no/invalid token)
// requireOwnership is mounted once on /api/business/:id/* : a normal
// user touching a business they do not own gets 403. Super-admin and
// anonymous pass through UNCHANGED in this phase — anonymous keeps
// the legacy logged-out panel behaviour. Locking anonymous out is a
// phase-2 step (the panel must first sign users in), NOT done here.
'use strict';

const adminAuth = require('./admin-auth');
const store = require('./store');

function bearerToken(req) {
  const header = String((req.headers && req.headers.authorization) || '');
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function resolveCaller(req) {
  const token = bearerToken(req);
  if (!token) return { type: 'anonymous' };
  const info = adminAuth.getSessionInfo(token);
  if (!info) return { type: 'anonymous' };
  if (info.uid) return { type: 'user', uid: info.uid, role: info.role || 'user' };
  return { type: 'super-admin' };
}

function requireOwnership(req, res, next) {
  const caller = resolveCaller(req);
  if (caller.type !== 'user') return next();
  // req.params.id is set by the /api/business/:id mount; fall back
  // to the original URL so the check never silently passes on a
  // router quirk.
  const fromUrl = String(req.originalUrl || req.url || '').match(/\/api\/business\/([^/?]+)/);
  const id = String(req.params.id || (fromUrl && fromUrl[1]) || '').trim();
  if (!id) return next();
  // listBusinesses() reads the store WITHOUT creating a business —
  // getBusiness() would auto-create one just by being checked.
  const business = store.listBusinesses().find((b) => b && b.id === id);
  if (business && business.ownerUid && business.ownerUid !== caller.uid) {
    return res.status(403).json({ error: 'Not your business' });
  }
  return next();
}

module.exports = { bearerToken, resolveCaller, requireOwnership };
