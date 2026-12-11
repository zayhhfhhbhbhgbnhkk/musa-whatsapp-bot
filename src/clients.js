// Clients (Campaigns v2, 2026-12-11): every successful campaign send
// saves the recipient as a Client — 'Client N' from ONE persistent
// counter per business, so the numbering never restarts and never
// repeats across campaigns. One record per campaign+phone: a second
// send to the same number in the same campaign does not create a
// second Client. Pure record logic + the store save live here so the
// campaign runner (server.js) just calls saveClient().
'use strict';

const store = require('./store');
const bulk = require('./bulk');

// One canonical digit form for a client phone: the platform's
// Pakistani normalization when it applies (+92...), else plain
// digits. A caller passing '03001234570' and one passing
// '+923001234570' must dedupe to the SAME client.
function digitsOf(raw) {
  const pk = bulk.normalizeNumber(raw);
  if (pk) return pk.replace(/\D/g, '');
  return String(raw || '').replace(/\D/g, '');
}

function clientsOf(business) {
  if (!business || typeof business !== 'object') return [];
  if (!Array.isArray(business.clients)) business.clients = [];
  return business.clients;
}

// The name the NEXT saved client will get — 'Client N' where N is
// one past the persistent counter. Does not consume the number.
function nextClientName(business) {
  const n = (business && typeof business.clientCounter === 'number' ? business.clientCounter : 0) + 1;
  return 'Client ' + n;
}

// Save one client. Returns the existing record when this campaign
// already saved this phone (no new number consumed), otherwise
// consumes the next counter value, names it 'Client N' and appends
// { id, name, phone, campaignId, campaignName, message, sentAt }.
// Persists the business. Never throws on a malformed business —
// the caller already recorded the send; a client-save failure must
// not turn a sent message into a failed one.
function saveClient(business, opts) {
  const o = opts || {};
  const phone = digitsOf(o.phone);
  const campaignId = String(o.campaignId || '');
  const clients = clientsOf(business);
  const existing = clients.find((c) => c && c.campaignId === campaignId && digitsOf(c.phone) === phone);
  if (existing) return existing;
  const n = (typeof business.clientCounter === 'number' ? business.clientCounter : 0) + 1;
  business.clientCounter = n;
  const record = {
    id: 'client_' + Date.now() + '_' + n,
    name: 'Client ' + n,
    phone,
    campaignId,
    campaignName: String(o.campaignName || ''),
    message: String(o.message || ''),
    sentAt: new Date().toISOString(),
  };
  clients.push(record);
  try { store.saveBusiness(business); } catch (_) { /* client is a nice-to-have record, never fatal */ }
  return record;
}

function listClients(business) {
  return clientsOf(business).slice();
}

module.exports = { nextClientName, saveClient, listClients };
