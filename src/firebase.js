// firebase.js — Firebase Admin (server) lazy init + test seam.
// DEV ONLY note: no secrets in this file. Credentials come only from
// environment variables (Railway / .env), never from code.
//
// Init sources (in order):
//   1. FIREBASE_SERVICE_ACCOUNT_JSON — full service-account JSON string.
//   2. FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY
//      (private key with literal \n escapes, as Railway stores it).
// If neither is present, or the JSON / key is invalid, init fails
// SILENTLY at boot (one log line only): isConfigured() /
// firebaseReady() return false and verifyIdToken() throws an error
// with code 'FIREBASE_NOT_CONFIGURED'. Nothing else in the server
// depends on Firebase at boot, so the panel keeps working without it.
//
// Test seam: setAdminForTests(stub) injects a stubbed Admin SDK so
// tests never touch the network or a real project. The stub shape is
//   { auth: () => authObj, firestore: () => dbObj,
//     FieldValue?: { serverTimestamp: () => value } }
// Pass null to clear it. Production code never calls this.
'use strict';

const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getAuth: realGetAuth } = require('firebase-admin/auth');
const { getFirestore: realGetFirestore, FieldValue } = require('firebase-admin/firestore');

let testAdmin = null;
let initAttempted = false;
let initOk = false;

function setAdminForTests(stub) {
  testAdmin = stub || null;
}

function notConfiguredError() {
  const err = new Error('Firebase Admin is not configured — no service account on this server.');
  err.code = 'FIREBASE_NOT_CONFIGURED';
  return err;
}

// One lazy init attempt from env. Called on first use, never at
// require time, and only once — a bad key must not spam the log.
function tryInitFromEnv() {
  if (initAttempted) return initOk;
  initAttempted = true;
  initOk = false;
  try {
    if (getApps().length) { initOk = true; return true; }
    let credential = null;
    const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (json) {
      let parsed;
      try {
        parsed = JSON.parse(json);
      } catch (_) {
        console.log('Firebase Admin not configured: FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.');
        return false;
      }
      credential = cert(parsed);
    } else if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
      credential = cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: String(process.env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, '\n'),
      });
    } else {
      console.log('Firebase Admin not configured: no service account in the environment.');
      return false;
    }
    initializeApp({ credential });
    initOk = true;
    return true;
  } catch (e) {
    console.log('Firebase Admin not configured: could not initialise from the environment (' + ((e && e.message) || e) + ').');
    return false;
  }
}

function isConfigured() {
  if (testAdmin) return true;
  if (getApps().length) return true;
  return tryInitFromEnv();
}

// Alias used by the task spec name.
function firebaseReady() {
  return isConfigured();
}

function getAuth() {
  if (testAdmin) return testAdmin.auth();
  if (!isConfigured()) throw notConfiguredError();
  return realGetAuth();
}

function getFirestore() {
  if (testAdmin) return testAdmin.firestore();
  if (!isConfigured()) throw notConfiguredError();
  return realGetFirestore();
}

function serverTimestamp() {
  if (testAdmin && testAdmin.FieldValue && typeof testAdmin.FieldValue.serverTimestamp === 'function') {
    return testAdmin.FieldValue.serverTimestamp();
  }
  return FieldValue.serverTimestamp();
}

async function verifyIdToken(idToken) {
  const auth = getAuth(); // throws FIREBASE_NOT_CONFIGURED when unconfigured
  return auth.verifyIdToken(idToken);
}

module.exports = {
  isConfigured,
  firebaseReady,
  getAuth,
  getFirestore,
  verifyIdToken,
  serverTimestamp,
  setAdminForTests,
};
