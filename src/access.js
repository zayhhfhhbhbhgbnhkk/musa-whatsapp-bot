// Device access control (2026-12-13, Worker A): approved devices
// (e.g. Zaib's phone / the admin dashboard on another device) may
// read the admin-gated routes without the owner's activity token.
// A device asks for access, the admin approves / denies / revokes it
// from the admin panel, and an approved device gets a long random
// deviceToken it presents as ?t= or X-Device-Token. The token is
// minted at REQUEST time and stored on the record from the start —
// but it is NEVER disclosed while the device is pending or denied:
// only an approved device receives it (via the request response /
// poll endpoint). Deny / revoke keeps the stored token so the gate
// can still recognise it and answer 403 ("not approved yet") instead
// of 404; a revoked token stops granting access immediately because
// the gate only lets 'approved' users through. The token is NEVER
// returned in any admin-list output — an approved device recovers
// its own token only via the poll endpoint below.
//
// Storage: business.accessUsers[] —
//   { deviceId, deviceName, label, status: 'pending'|'approved'|'denied',
//     deviceToken: <hex, minted at request time>, requestedAt, decidedAt, lastSeenAt }.
// Persisted with the business record via store.saveBusiness.
'use strict';

const crypto = require('crypto');
const store = require('./store');

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_DEVICE_NAME_LEN = 120;
const MAX_LABEL_LEN = 80;

// A device id is a client-generated opaque string: 16–128 chars,
// letters, digits, '_' and '-' only.
function validateDeviceId(deviceId) {
  return typeof deviceId === 'string' && DEVICE_ID_RE.test(deviceId);
}

// Trim + cap a free-text name/label. Non-strings become ''.
function sanitizeName(v, maxLen) {
  return String(v || '').trim().slice(0, maxLen);
}

function mintDeviceToken() {
  return crypto.randomBytes(32).toString('hex');
}

// The accessUsers array for a business, created on demand so
// businesses saved before this feature still work.
function accessUsers(business) {
  if (!business) return [];
  if (!Array.isArray(business.accessUsers)) business.accessUsers = [];
  return business.accessUsers;
}

function findAccessUser(business, deviceId) {
  if (!business || typeof deviceId !== 'string') return null;
  return accessUsers(business).find((u) => u && u.deviceId === deviceId) || null;
}

// Timing-safe lookup of a user by device token. Returns the user
// record or null. A token that matches nobody is indistinguishable
// from a missing token to the caller.
function findAccessUserByToken(business, token) {
  if (!business || typeof token !== 'string' || !token) return null;
  const tokenBuf = Buffer.from(token);
  for (const u of accessUsers(business)) {
    const expected = u && u.deviceToken;
    if (typeof expected !== 'string' || !expected) continue;
    const expectedBuf = Buffer.from(expected);
    if (expectedBuf.length !== tokenBuf.length) continue;
    try {
      if (crypto.timingSafeEqual(tokenBuf, expectedBuf)) return u;
    } catch (_) { /* not equal */ }
  }
  return null;
}

// Request access for a device. Creates a 'pending' record with its
// deviceToken minted at request time (stored, never disclosed until
// approved), or — when the deviceId already exists — refreshes
// lastSeenAt (+ label / deviceName when given) and returns the
// existing record unchanged otherwise (status and token are never
// reset by a re-request, so a denied device cannot re-approve itself
// and an approved device keeps its token). Throws on an invalid
// deviceId.
function requestAccess(business, input) {
  const b = input || {};
  const deviceId = b.deviceId;
  if (!validateDeviceId(deviceId)) {
    throw new Error('deviceId is required — 16–128 characters, letters, digits, _ and - only');
  }
  const now = new Date().toISOString();
  const deviceName = sanitizeName(b.deviceName, MAX_DEVICE_NAME_LEN);
  const label = sanitizeName(b.label, MAX_LABEL_LEN);
  const users = accessUsers(business);
  const existing = users.find((u) => u && u.deviceId === deviceId);
  if (existing) {
    existing.lastSeenAt = now;
    if (deviceName) existing.deviceName = deviceName;
    if (label) existing.label = label;
    // Records created before tokens were minted at request time get
    // one now, so a later approval discloses the same stored token.
    if (!existing.deviceToken) existing.deviceToken = mintDeviceToken();
    store.saveBusiness(business);
    return existing;
  }
  const user = {
    deviceId,
    deviceName,
    label,
    status: 'pending',
    deviceToken: mintDeviceToken(),
    requestedAt: now,
    decidedAt: null,
    lastSeenAt: now,
  };
  users.push(user);
  store.saveBusiness(business);
  return user;
}

// Approve a device: status 'approved', decidedAt now, and mint a
// deviceToken when it has none (a re-approval keeps the old token).
// Returns the updated record, or null when the device is unknown.
function approveAccess(business, deviceId) {
  const user = findAccessUser(business, deviceId);
  if (!user) return null;
  user.status = 'approved';
  user.decidedAt = new Date().toISOString();
  if (!user.deviceToken) user.deviceToken = mintDeviceToken();
  store.saveBusiness(business);
  return user;
}

// Deny a pending request, or revoke an approved device. Both land on
// status 'denied' with decidedAt now. The stored deviceToken is KEPT
// (never nulled): the gate still recognises it and answers 403
// ("Access not approved by the admin yet") instead of 404, and a
// revoked token stops working immediately because only 'approved'
// users pass the gate. A denied device that later re-requests and is
// approved receives the same stored token. Returns the updated
// record, or null when the device is unknown.
function denyAccess(business, deviceId) {
  const user = findAccessUser(business, deviceId);
  if (!user) return null;
  user.status = 'denied';
  user.decidedAt = new Date().toISOString();
  store.saveBusiness(business);
  return user;
}

function revokeAccess(business, deviceId) {
  return denyAccess(business, deviceId);
}

// Counts for the admin list header.
function counts(business) {
  const users = accessUsers(business);
  const out = { total: users.length, approved: 0, pending: 0, denied: 0 };
  for (const u of users) {
    if (!u) continue;
    if (u.status === 'approved') out.approved += 1;
    else if (u.status === 'pending') out.pending += 1;
    else if (u.status === 'denied') out.denied += 1;
  }
  return out;
}

// The admin-list shape: everything except the deviceToken — a token
// must never leak through a list response.
function publicAccessUser(user) {
  if (!user) return null;
  return {
    deviceId: user.deviceId,
    deviceName: user.deviceName || '',
    label: user.label || '',
    status: user.status,
    requestedAt: user.requestedAt || null,
    decidedAt: user.decidedAt || null,
    lastSeenAt: user.lastSeenAt || null,
  };
}

function listPublicAccessUsers(business) {
  return accessUsers(business).map(publicAccessUser);
}

module.exports = {
  DEVICE_ID_RE,
  MAX_DEVICE_NAME_LEN,
  MAX_LABEL_LEN,
  validateDeviceId,
  sanitizeName,
  mintDeviceToken,
  accessUsers,
  findAccessUser,
  findAccessUserByToken,
  requestAccess,
  approveAccess,
  denyAccess,
  revokeAccess,
  counts,
  publicAccessUser,
  listPublicAccessUsers,
};
