// user-auth.js — Firestore user records for Firebase-signed-in users.
// Pure helpers over src/firebase.js; no HTTP, no secrets here.
// A user record lives at users/{uid}:
//   { email, name, photoURL, providers[], role, disabled,
//     createdAt (server timestamp on create), updatedAt }
// role is 'user' on create and is NEVER overwritten by a later
// sign-in — an admin promotes a user by writing the doc directly.
// Disabling also flips the Firebase Auth disabled flag and revokes
// refresh tokens, so a disabled user cannot sign in again.
'use strict';

const firebase = require('./firebase');

const USERS_COLLECTION = 'users';

function normalizeTimestamp(v) {
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (v && typeof v.toDate === 'function') {
    try { return v.toDate().toISOString(); } catch (_) { return null; }
  }
  if (v && typeof v.seconds === 'number') {
    try { return new Date(v.seconds * 1000).toISOString(); } catch (_) { return null; }
  }
  return null;
}

function publicUserRecord(uid, data) {
  if (!data) return null;
  return {
    uid,
    email: data.email || null,
    name: data.name || null,
    photoURL: data.photoURL || null,
    providers: Array.isArray(data.providers) ? data.providers : [],
    role: data.role || 'user',
    disabled: data.disabled === true,
    createdAt: normalizeTimestamp(data.createdAt),
  };
}

// Upsert users/{uid}. Never overwrites an existing role or createdAt.
async function ensureUserRecord(uid, profile) {
  if (!uid) throw new Error('uid is required');
  const p = profile || {};
  const db = firebase.getFirestore();
  const ref = db.collection(USERS_COLLECTION).doc(String(uid));
  const snap = await ref.get();
  const existing = snap && snap.exists && typeof snap.data === 'function' ? snap.data() : null;
  const providers = Array.isArray(p.providers) ? p.providers.filter(Boolean) : [];
  if (existing) {
    const patch = {
      email: p.email || existing.email || null,
      name: p.name || existing.name || null,
      photoURL: p.photoURL || existing.photoURL || null,
      providers: providers.length ? providers : (Array.isArray(existing.providers) ? existing.providers : []),
      updatedAt: firebase.serverTimestamp(),
    };
    if (!existing.role) patch.role = 'user';
    if (typeof existing.disabled !== 'boolean') patch.disabled = false;
    await ref.set(patch, { merge: true });
    return publicUserRecord(uid, { ...existing, ...patch, createdAt: existing.createdAt });
  }
  const record = {
    email: p.email || null,
    name: p.name || null,
    photoURL: p.photoURL || null,
    providers,
    role: 'user',
    disabled: false,
    createdAt: firebase.serverTimestamp(),
    updatedAt: firebase.serverTimestamp(),
  };
  await ref.set(record);
  return publicUserRecord(uid, record);
}

async function getUserRecord(uid) {
  if (!uid) return null;
  const db = firebase.getFirestore();
  const snap = await db.collection(USERS_COLLECTION).doc(String(uid)).get();
  if (!snap || !snap.exists) return null;
  return publicUserRecord(uid, snap.data());
}

// All user records, for the super-admin panel. Newest first when a
// createdAt is present; records without one sort last.
async function listUserRecords() {
  const db = firebase.getFirestore();
  const snap = await db.collection(USERS_COLLECTION).get();
  const docs = (snap && Array.isArray(snap.docs)) ? snap.docs : [];
  const users = docs
    .map((d) => publicUserRecord(d.id, typeof d.data === 'function' ? d.data() : null))
    .filter(Boolean);
  users.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return users;
}

// Disable / enable a user. Returns null when the user is unknown.
// Disabling also flips the Firebase Auth flag and revokes refresh
// tokens, so the user is locked out immediately.
async function setUserDisabled(uid, disabled) {
  if (!uid) return null;
  const existing = await getUserRecord(uid);
  if (!existing) return null;
  const auth = firebase.getAuth();
  await auth.updateUser(String(uid), { disabled: !!disabled });
  if (disabled) {
    try { await auth.revokeRefreshTokens(String(uid)); } catch (_) { /* already revoked */ }
  }
  const db = firebase.getFirestore();
  await db.collection(USERS_COLLECTION).doc(String(uid)).set(
    { disabled: !!disabled, updatedAt: firebase.serverTimestamp() },
    { merge: true }
  );
  return { ...existing, disabled: !!disabled };
}

// Revoke a user's Firebase refresh tokens (admin revoke route).
async function revokeUserTokens(uid) {
  const auth = firebase.getAuth();
  await auth.revokeRefreshTokens(String(uid));
}

module.exports = {
  ensureUserRecord,
  getUserRecord,
  listUserRecords,
  setUserDisabled,
  revokeUserTokens,
  publicUserRecord,
};
