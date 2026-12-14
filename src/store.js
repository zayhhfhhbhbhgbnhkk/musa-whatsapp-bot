// Simple JSON store for business profiles + leads.
// One profile per business. Each business has its own prompt, media,
// lead email, lead WhatsApp number and Baileys auth folder.
// Replace with a real DB (Supabase / Postgres) when the platform grows.
'use strict';

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const STORE_FILE = path.join(DATA_DIR, 'businesses.json');
const LEADS_FILE = path.join(DATA_DIR, 'leads.json');

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, data) {
  ensureDir();
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function defaultBusiness(id) {
  return {
    id,
    name: '',
    // Ownership (2026-12-13, Firebase auth): the Firebase uid of the
    // user who created this business. null = legacy / super-admin
    // created — owned by nobody, visible to the super-admin only.
    ownerUid: null,
    phone: '', // the business's own WhatsApp number, entered at pairing time
    prompt: '',
    leadEmail: '',
    leadWhatsapp: '', // owner number to receive leads, e.g. +923106865269
    media: [], // { id, kind: 'image'|'video'|'audio', filename, originalName, caption, useFor, ownerNote, description, analyzedAt }
    brainMemory: [], // Brain Chat conversation: { role: 'owner'|'brain', text, at }
    brainSummary: null, // distilled understanding: { name, category, services, prices, deals, location, contact }
    campaigns: [], // Bulk Messages: { id, type: 'send'|'draft', kind, name, message, numbers: [{phone, status, error, sentVia, message, leadId, sentAt}], sendFrom, gapSeconds, gapUnit, saveAsClients, status, createdAt, sentCount, failedCount }
    // Clients (Campaigns v2, 2026-12-11): one record per successful
    // campaign send — { id, name: 'Client N', phone, campaignId,
    // campaignName, message, sentAt }. clientCounter is the single
    // persistent counter the names come from; it never resets.
    clients: [],
    clientCounter: 0,
    // Campaign leads (Campaigns v2, 2026-12-11): imported from the
    // leads board / uploaded / added by hand — { id, boardId, name,
    // phone, message, usedBy: [sender digits], consumed, source:
    // 'board'|'upload'|'manual', createdAt }. A lead is one-use per
    // sender: usedBy tracks which senders already sent it, and
    // consumed is true once every currently-linked sender has.
    campaignLeads: [],
    // Last board sync (2026-12-11): result of the latest manual or
    // automatic board import — { at, imported, skipped, source,
    // error? }. Null until the first board sync runs. Surfaced in
    // GET /campaign-leads so the board can show when the last sync
    // ran and what it brought in.
    lastBoardSync: null,
    linked: false,
    linkedAt: null,
    // Multi-account (2026-11-26): one business can link MULTIPLE
    // WhatsApp numbers. accounts[] is the record of them:
    // [{ phone, linked, linkedAt }] — accounts[0] is the primary and
    // business.phone / business.linked / business.linkedAt mirror it
    // for backward compatibility. The Brain (prompt, brainSummary,
    // learnedQA) is per business and shared by every account.
    accounts: [],
    // Last logout (2026-11-26): set when a session is revoked by
    // WhatsApp (401/loggedOut) — { at, code, reason, phone, hint }.
    // A revoked identity is dead; only a fresh pairing code revives
    // it. Survives restarts so the admin can see WHEN and WHY a link
    // died. Null when no logout has ever been recorded.
    lastLogout: null,
    // Reply delay (2026-12-10, Zaib): seconds the brain waits AFTER a
    // customer's message arrives before replying. 0 = current timing
    // (read pause + 15s typing + human delay). Max 600 = 10 minutes.
    replyDelaySeconds: 0,
    // Global bulk gap (2026-12-11): seconds between bulk sends for
    // this business. null = the 8–15s random pacing. Per-campaign gap
    // control was removed — campaigns no longer carry their own gap.
    bulkGapSeconds: null,
    // Bulk safety (2026-12-12, Worker A): pacing guards so each
    // linked number lasts longer and a wobble never kills a run.
    // bulkDailyCap is the max sends per sender per day (0 = no cap);
    // after every bulkRestAfter sends the runner rests
    // bulkRestSeconds (0 = no rest). bulkDailyCounts records the
    // sends actually made, { 'YYYY-MM-DD': { senderDigits: count } }.
    // These slow the send rate only — they never change who may be
    // contacted. (A WhatsApp-side logout is a server revocation, not
    // caused by a few sends; the cap/rest only lower the load.)
    bulkDailyCap: 50,
    bulkRestAfter: 10,
    bulkRestSeconds: 90,
    bulkDailyCounts: {},
    // Global do-not-reply (2026-12-11, Zaib — supersedes the
    // per-account lists): ONE shared list for the whole business.
    // Once a number is on it, NO linked account replies to it,
    // whichever number the message arrives on. Digit strings in
    // canonical form (see number-pool.normalizePoolPhone). Unlimited.
    doNotReply: [],
    // WhatsApp channels (2026-12-12, Worker C): channels the bot's
    // own number follows, and whose links new customers get once
    // after their first reply. channels[] items:
    // { id, name, link, jid, addedAt } — jid is the channel JID
    // resolved from the link (null until a live socket resolves it).
    channels: [],
    // Text sent with the channel links (see
    // channels.buildChannelInviteMessage). Max 500 chars, set on the
    // Settings page.
    channelInviteMessage: 'Follow our channels for the latest updates:',
    // channelSentTo (2026-12-12): person digits -> true once the
    // channel invite was sent to them, so it is never sent twice.
    channelSentTo: {},
    // Payment alert flow (2026-12-13, Worker D): the Brain-guided
    // alerting rule the owner teaches in Settings — default OFF, so
    // nothing in the flow happens unless the owner turns it on.
    // enabled: forward payment proofs to the owner + deliver on their
    // "done". deliveryMessage: the text sent to the customer when the
    // owner confirms with no extra details ({name} = customer name).
    alertFlow: { enabled: false, deliveryMessage: '' },
    // Voice-note replies (2026-12-14, Zaib): when a customer asks
    // to be explained/guided in voice, the reply goes as a generated
    // WhatsApp voice note (src/voice-reply.js) instead of text.
    // Default ON; the owner can switch it off in Settings. Text
    // stays the default reply — voice is only ever on request.
    voiceRepliesEnabled: true,
    // Device access (2026-12-13, Worker A): approved devices that
    // may use the admin-gated routes without the owner's activity
    // token — { deviceId, deviceName, label, status:
    // 'pending'|'approved'|'denied', deviceToken, requestedAt,
    // decidedAt, lastSeenAt }. See src/access.js.
    accessUsers: [],
    createdAt: new Date().toISOString(),
  };
}

// Same rules as number-pool.normalizePoolPhone (kept local here on
// purpose: number-pool requires this store, so requiring it back
// would be a circular import — store.DATA_DIR is undefined at that
// point and the pool file path breaks). Strip non-digits, turn a
// Pakistani local number into international form, junk drops out.
function normalizeDnrPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('03')) d = '92' + d.slice(1);
  else if (d.length === 10 && d.startsWith('3')) d = '92' + d;
  if (!d || d.length < 10 || d.length > 15) return '';
  return d;
}

function getBusiness(id) {
  ensureDir();
  const all = readJson(STORE_FILE, {});
  if (!all[id]) {
    all[id] = defaultBusiness(id);
    writeJson(STORE_FILE, all);
  }
  // One-time migration (2026-12-11): do-not-reply was per-account
  // (accounts[].doNotReply) and is now ONE global business list.
  // Merge every surviving per-account entry into business.doNotReply
  // (normalized + deduped) so nothing already blocked is lost, then
  // drop the per-account fields — nothing reads them any more. Runs
  // on every load but only writes when something actually migrated.
  const b = all[id];
  let migrated = false;
  // Ownership (2026-12-13): businesses created before ownerUid
  // existed get null (legacy / super-admin) — missing means null,
  // and the file is only rewritten when something migrated.
  if (!('ownerUid' in b)) { b.ownerUid = null; migrated = true; }
  if (!Array.isArray(b.doNotReply)) { b.doNotReply = []; migrated = true; }
  // Bulk safety (2026-12-12): businesses created before these fields
  // existed get the defaults — a missing field must never break the
  // runner or the bulk-stats route.
  if (typeof b.bulkDailyCap !== 'number') { b.bulkDailyCap = 50; migrated = true; }
  if (typeof b.bulkRestAfter !== 'number') { b.bulkRestAfter = 10; migrated = true; }
  if (typeof b.bulkRestSeconds !== 'number') { b.bulkRestSeconds = 90; migrated = true; }
  if (!b.bulkDailyCounts || typeof b.bulkDailyCounts !== 'object') { b.bulkDailyCounts = {}; migrated = true; }
  // Payment alert flow (2026-12-13): businesses created before the
  // rule existed get it OFF with no delivery message — the flow never
  // turns itself on for an old business.
  if (!b.alertFlow || typeof b.alertFlow !== 'object') { b.alertFlow = { enabled: false, deliveryMessage: '' }; migrated = true; }
  else {
    if (typeof b.alertFlow.enabled !== 'boolean') { b.alertFlow.enabled = false; migrated = true; }
    if (typeof b.alertFlow.deliveryMessage !== 'string') { b.alertFlow.deliveryMessage = ''; migrated = true; }
  }
  // Voice-note replies (2026-12-14): businesses created before the
  // setting existed get it ON (the default) — missing/non-boolean
  // means true everywhere it is read, so this only makes the stored
  // record explicit for the Settings page.
  if (typeof b.voiceRepliesEnabled !== 'boolean') { b.voiceRepliesEnabled = true; migrated = true; }
  const seen = new Set(b.doNotReply.map((v) => String(v || '').replace(/\D/g, '')).filter(Boolean));
  if (Array.isArray(b.accounts)) {
    for (const a of b.accounts) {
      if (!a || !Array.isArray(a.doNotReply)) continue;
      for (const raw of a.doNotReply) {
        const d = normalizeDnrPhone(raw);
        if (d && !seen.has(d)) { seen.add(d); b.doNotReply.push(d); migrated = true; }
      }
      delete a.doNotReply;
      migrated = true;
    }
  }
  if (migrated) writeJson(STORE_FILE, all);
  return all[id];
}

function saveBusiness(business) {
  const all = readJson(STORE_FILE, {});
  all[business.id] = business;
  writeJson(STORE_FILE, all);
  return business;
}

function listBusinesses() {
  return Object.values(readJson(STORE_FILE, {}));
}

function addLead(lead) {
  const leads = readJson(LEADS_FILE, []);
  lead.id = lead.id || ('lead_' + Date.now());
  lead.createdAt = lead.createdAt || new Date().toISOString();
  lead.status = lead.status || 'new';
  lead.forwardedWhatsapp = !!lead.forwardedWhatsapp;
  lead.forwardLog = lead.forwardLog || [];
  leads.push(lead);
  writeJson(LEADS_FILE, leads);
  return lead;
}

function listLeads(businessId) {
  const leads = readJson(LEADS_FILE, []);
  const filtered = businessId ? leads.filter((l) => l.businessId === businessId) : leads;
  // Newest first.
  return filtered.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function getLead(businessId, leadId) {
  return listLeads(businessId).find((l) => l.id === leadId) || null;
}

function updateLead(businessId, leadId, patch) {
  const leads = readJson(LEADS_FILE, []);
  const idx = leads.findIndex((l) => l.id === leadId && (!businessId || l.businessId === businessId));
  if (idx === -1) return null;
  leads[idx] = { ...leads[idx], ...patch };
  writeJson(LEADS_FILE, leads);
  return leads[idx];
}

module.exports = { getBusiness, saveBusiness, listBusinesses, addLead, listLeads, getLead, updateLead, DATA_DIR };
