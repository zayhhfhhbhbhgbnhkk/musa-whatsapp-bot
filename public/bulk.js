// Bulk Messages — 4-step wizard (Campaigns v2, 2026-12-12).
// FOUR PAGES, ONE FILE (2026-12-12, Worker A restructure): bulk.html
// is the landing (campaign-type cards + My campaigns list + campaign
// detail + Make drafts); bulk-manual.html / bulk-pool.html /
// bulk-leads.html each carry one fixed-source wizard. The page is
// detected from <body data-bulk-page="..."> and only the elements
// present on that page are initialised — every lookup below is
// guarded, so a missing element is a no-op, never an error.
// Step 1 Source: Manual numbers / Pool numbers / Leads campaign.
// Step 3 Timer + Sender: per-campaign gap (Settings default when
// blank) and ONE linked sender number — the old round-robin option
// is gone for new campaigns. Campaign detail view shows every
// recipient with the exact message sent to them.
// Uses the shared helpers from app.js: businessId(), api(), apiJson(),
// toast(), esc(). No login — the board opens on the default business.
// CLIENT-SIDE number parser: a small duplicate of src/bulk.js, for the
// preview only — the server ALWAYS re-validates, so a tampered preview
// can never sneak a bad number into a campaign.
//
// HOW BULK WORKS NOW (Zaib, 2026-11-20): the BOT does everything.
// Start Campaign NEVER opens the owner's WhatsApp — a Send campaign is
// sent by the server, 8–15s apart, and a Draft campaign is just SAVED
// on the board (status draft). "Send all now" sends a draft from the
// server. "Make drafts" is the ONLY place WhatsApp opens: tap it and
// the chats open one after another, each with the message typed, NOT
// sent — pressing back leaves it as a WhatsApp draft ("Draft: …" in
// the chat list). The per-number "Open" link is manual only.
'use strict';

let bulkType = 'send';
let bulkParsed = null;
let bulkPollTimer = null;
let bulkStep = 1;
// Campaign attachment (2026-11-21, Zaib): the media item id uploaded
// in step 2, sent with the campaign. Null = text only.
let bulkMediaId = null;
let bulkMediaKind = null;
let bulkMediaName = null;
let bulkMediaUrl = null;
// Campaigns v2 state.
let bulkPage = 'landing'; // 'landing' | 'manual' | 'pool' | 'leads'
let bulkSource = 'manual'; // 'manual' | 'pool' | 'leads' — fixed per campaign page
let bulkPoolPhones = []; // claimed numbers from /pool/claim
let bulkCampaignLeads = []; // available leads from /campaign-leads
let bulkSelectedLeadIds = new Set();
let bulkSettingsGapSeconds = null; // null = Settings default 8-15s

// Sender + gap (2026-12-10, Zaib): the business's linked numbers for
// the "Send from" dropdown, from /status. Kept in memory only — the
// server always re-validates, so a stale list can never send from a
// number that is no longer linked.
let bulkSenderAccounts = []; // [{ phone, linked }]

// Fill the wizard's "Send from" dropdown from the status accounts:
// Primary number, All linked numbers, then each linked number by
// phone. Keeps the current choice when it is still listed.
async function populateBulkSendFrom() {
  const sel = document.getElementById('bulkSendFrom');
  if (!sel) return;
  try {
    const d = await apiJson(api('/status'));
    const list = Array.isArray(d.accounts) ? d.accounts : (Array.isArray(d.linkedNumbers) ? d.linkedNumbers : []);
    // Campaigns v2: ONLY linked numbers can send, each listed by number.
    bulkSenderAccounts = list.filter((a) => a && a.phone && a.linked === true)
      .map((a) => ({ phone: String(a.phone).replace(/\D/g, ''), linked: true }));
    const current = sel.value;
    sel.innerHTML = bulkSendFromOptions(current);
    applySenderGate();
    // Hide the "Link WhatsApp" hint once any number is linked — the
    // same condition the status badge uses (any linked account).
    const hint = document.getElementById('linkHint');
    if (hint) hint.style.display = bulkSenderAccounts.length ? 'none' : '';
  } catch (e) { /* Business ID not entered yet — dropdown stays as it was */ }
}

// Wizard sender options: no 'primary', no round-robin. 0 linked =
// "Link WhatsApp first" (disabled); exactly 1 linked = auto-selected;
// 2+ linked = empty "Select a number" first, Start is blocked until
// one is picked (see applySenderGate / bulkSenderSelected).
function bulkSendFromOptions(selected) {
  if (!bulkSenderAccounts.length) {
    return '<option value="" selected>Link WhatsApp first</option>';
  }
  if (bulkSenderAccounts.length === 1) {
    const ph = bulkSenderAccounts[0].phone;
    return '<option value="' + esc(ph) + '" selected>' + esc(ph) + '</option>';
  }
  const sel = (v) => (selected === v ? ' selected' : '');
  return '<option value=""' + sel('') + '>Select a number</option>'
    + '<option value="auto"' + sel('auto') + '>Auto (rotate across linked numbers)</option>'
    + bulkSenderAccounts.map((a) => '<option value="' + esc(a.phone) + '"' + sel(a.phone) + '>' + esc(a.phone) + '</option>').join('');
}

// Settings form on an OLD campaign may still hold 'primary' / 'all'
// (kept rendering as before) — keep that value as an option there so
// the select never silently drops the campaign's current sender.
function bulkSendFromOptionsForCampaign(selected) {
  const legacy = (selected === 'primary' || selected === 'all' || selected === 'auto')
    ? '<option value="' + esc(selected) + '" selected>' + esc(sendFromLabel({ sendFrom: selected })) + '</option>' : '';
  if (!bulkSenderAccounts.length) return legacy || '<option value="">Link WhatsApp first</option>';
  const sel = (v) => (selected === v ? ' selected' : '');
  return legacy + bulkSenderAccounts.map((a) => '<option value="' + esc(a.phone) + '"' + sel(a.phone) + '>' + esc(a.phone) + '</option>').join('');
}

function bulkSenderSelected() {
  const sel = document.getElementById('bulkSendFrom');
  if (!sel) return null;
  const raw = String(sel.value || '').trim();
  if (raw === 'auto') return 'auto';
  const v = raw.replace(/\D/g, '');
  return v || null;
}

function applySenderGate() {
  const hint = document.getElementById('bulkSenderHint');
  if (!hint) return;
  if (!bulkSenderAccounts.length) {
    hint.textContent = 'No WhatsApp number is linked yet — link one on the Connect page first.';
  } else if (bulkSenderAccounts.length === 1) {
    hint.textContent = 'Sending from your only linked number: ' + bulkSenderAccounts[0].phone + '.';
  } else if (!bulkSenderSelected()) {
    hint.textContent = 'Pick a number first — Start is blocked until a sender is selected.';
  } else if (bulkSenderSelected() === 'auto') {
    hint.textContent = 'Auto: rotating across your linked numbers.';
  } else {
    hint.textContent = 'Sending from ' + bulkSenderSelected() + '.';
  }
}

function sendFromLabel(c) {
  if (!c || !c.sendFrom || c.sendFrom === 'primary') return 'Primary number';
  if (c.sendFrom === 'all') return 'All linked numbers';
  if (c.sendFrom === 'auto') return 'Auto (rotate across linked numbers)';
  return c.sendFrom;
}

function normalizeNumberClient(raw) {
  let s = String(raw || '').trim().replace(/[\s\-().]/g, '');
  if (!s) return null;
  if (/^03\d{9}$/.test(s)) return '+92' + s.slice(1);
  if (/^\+92\d{10}$/.test(s)) return s;
  if (/^92\d{10}$/.test(s)) return '+' + s;
  return null;
}

function parseNumbersClient(rawText) {
  const tokens = String(rawText || '').split(/[,;\n]+/);
  const seen = new Set();
  const valid = [];
  const invalid = [];
  let duplicates = 0;
  for (const token of tokens) {
    const t = token.trim();
    if (!t) continue;
    const phone = normalizeNumberClient(t);
    if (!phone) { invalid.push(t); continue; }
    if (seen.has(phone)) { duplicates++; continue; }
    seen.add(phone);
    valid.push({ phone });
  }
  return { valid, duplicates, invalid };
}

function waLinkClient(phone, message) {
  const digits = String(phone || '').replace(/\D/g, '');
  return 'https://wa.me/' + digits + '?text=' + encodeURIComponent(String(message || ''));
}

// --- Campaigns v2: source picker (step 1) -------------------------------
function setBulkSource(src) {
  bulkSource = (src === 'pool' || src === 'leads') ? src : 'manual';
  // (2026-12-13: the seg-row buttons bulkSourceManual/Pool/Leads are
  // gone — each campaign page fixes its own source, so there is no
  // button to highlight any more.)
  const pm = document.getElementById('sourcePanelManual');
  const pp = document.getElementById('sourcePanelPool');
  const pl = document.getElementById('sourcePanelLeads');
  if (pm) pm.style.display = bulkSource === 'manual' ? '' : 'none';
  if (pp) pp.style.display = bulkSource === 'pool' ? '' : 'none';
  if (pl) pl.style.display = bulkSource === 'leads' ? '' : 'none';
  // Step 2: leads kind hides the shared message + media and shows the
  // per-lead message list instead.
  const shared = document.getElementById('bulkSharedMessageWrap');
  const perLead = document.getElementById('bulkLeadsMessageWrap');
  if (shared) shared.style.display = bulkSource === 'leads' ? 'none' : '';
  if (perLead) perLead.style.display = bulkSource === 'leads' ? '' : 'none';
  if (bulkSource === 'pool') loadPoolClaimed();
  if (bulkSource === 'leads') loadCampaignLeads();
  renderLeadsMessageList();
}

function bulkRecipientCount() {
  if (bulkSource === 'manual') return (bulkParsed || parseNumbersClient((document.getElementById('bulkNumbers') || {}).value || '')).valid.length;
  if (bulkSource === 'pool') return bulkPoolPhones.length;
  return bulkSelectedLeadIds.size;
}

function bulkRecipientPhones() {
  if (bulkSource === 'manual') return (bulkParsed || parseNumbersClient((document.getElementById('bulkNumbers') || {}).value || '')).valid.map((v) => v.phone);
  if (bulkSource === 'pool') return bulkPoolPhones.slice();
  return bulkCampaignLeads.filter((l) => bulkSelectedLeadIds.has(String(l.id))).map((l) => l.phone);
}

// --- Pool source: the numbers this business claimed (same source as
// the Get-a-number card above — GET /pool/claim). If none claimed,
// the hint says to claim one above first.
async function loadPoolClaimed() {
  const el = document.getElementById('poolSourceList');
  const hint = document.getElementById('poolSourceHint');
  try {
    const c = await apiJson(api('/pool/claim'));
    let phones = Array.isArray(c.claimedPhones) ? c.claimedPhones : (c.claimedPhone ? [c.claimedPhone] : []);
    if (phones.length === 1 && typeof phones[0] === 'object') phones = [phones[0].phone || null].filter(Boolean);
    bulkPoolPhones = phones.filter(Boolean).map((ph) => String(ph));
    if (el) {
      el.innerHTML = bulkPoolPhones.length
        ? '<ul>' + bulkPoolPhones.map((ph) => '<li>' + esc(ph) + '</li>').join('') + '</ul>'
        : '<p class="muted empty-note">No claimed numbers yet.</p>';
    }
    if (hint) hint.textContent = bulkPoolPhones.length
      ? bulkPoolPhones.length + ' claimed number' + (bulkPoolPhones.length === 1 ? '' : 's') + ' will get this campaign.'
      : 'No claimed numbers yet — claim numbers on the Get a number card above, then come back here.';
  } catch (e) {
    if (el) el.innerHTML = '<p class="muted empty-note">Could not load claimed numbers.</p>';
  }
}

// --- Leads source: available campaign leads, filtered by the selected
// sender when one is known (availableToSender). Consumed leads and
// leads used by another sender are not offered.
async function loadCampaignLeads() {
  const el = document.getElementById('campaignLeadsList');
  const hint = document.getElementById('campaignLeadsHint');
  try {
    const sender = bulkSenderSelected();
    const q = sender ? ('?sender=' + encodeURIComponent(sender)) : '';
    const d = await apiJson(api('/campaign-leads' + q));
    const all = Array.isArray(d.leads) ? d.leads : [];
    bulkCampaignLeads = all.filter((l) => l && !l.consumed && l.availableToSender !== false);
    // Drop selections that are no longer available.
    for (const id of [...bulkSelectedLeadIds]) {
      if (!bulkCampaignLeads.some((l) => String(l.id) === id)) bulkSelectedLeadIds.delete(id);
    }
    renderCampaignLeadsList();
    if (hint) {
      // Counts by source, from the same API response — never hardcoded.
      // Admin-uploaded leads share this store, so they show here too.
      const bySource = {};
      for (const l of bulkCampaignLeads) { const s = (l && l.source) || 'board'; bySource[s] = (bySource[s] || 0) + 1; }
      const sourceOrder = ['board', 'admin', 'manual'];
      const parts = sourceOrder.filter((s) => bySource[s]).map((s) => s + ' ' + bySource[s]);
      for (const s of Object.keys(bySource)) if (!sourceOrder.includes(s)) parts.push(s + ' ' + bySource[s]);
      hint.textContent = bulkCampaignLeads.length
        ? bulkCampaignLeads.length + ' lead' + (bulkCampaignLeads.length === 1 ? '' : 's') + ' available' + (sender ? ' for ' + sender : '') + (parts.length ? ' — ' + parts.join(' · ') : '') + '.'
        : 'No leads available' + (sender ? ' for ' + sender : '') + ' — import from the board or add one manually.';
    }
    // Last automatic/manual board sync, one line (GET /campaign-leads
    // carries lastBoardSync). Never shown on other bulk pages — the
    // element only exists on the leads campaign page.
    const syncEl = document.getElementById('boardSyncLine');
    if (syncEl) {
      const s = d.lastBoardSync;
      if (s && s.at) {
        const when = new Date(s.at).toLocaleString();
        syncEl.textContent = s.error
          ? 'Last board sync: ' + when + ' — failed (' + s.error + '). Next try in 6 hours.'
          : 'Last board sync: ' + when + ' — ' + (s.imported || 0) + ' new, ' + (s.skipped || 0) + ' skipped. Next sync in 6 hours.';
      } else {
        syncEl.textContent = 'Board sync runs automatically every 6 hours.';
      }
    }
  } catch (e) {
    if (el) el.innerHTML = '<p class="muted empty-note">Could not load campaign leads.</p>';
  }
}

function renderCampaignLeadsList() {
  const el = document.getElementById('campaignLeadsList');
  if (!el) return;
  if (!bulkCampaignLeads.length) {
    el.innerHTML = '<p class="muted empty-note">No campaign leads yet.</p>';
    return;
  }
  el.innerHTML = bulkCampaignLeads.map((l) => {
    const id = String(l.id);
    const checked = bulkSelectedLeadIds.has(id) ? ' checked' : '';
    const msg = String(l.message || '');
    return '<label class="check-row lead-pick-row"><input type="checkbox" data-lead-id="' + esc(id) + '"' + checked + ' onchange="toggleCampaignLead(this)">'
      + '<span><b>' + esc(l.name || l.phone || '(no name)') + '</b> — ' + esc(l.phone || '')
      + (msg ? '<br><span class="muted">' + esc(msg.slice(0, 120)) + (msg.length > 120 ? '…' : '') + '</span>' : '')
      + '</span></label>';
  }).join('');
  renderLeadsMessageList();
}

function toggleCampaignLead(box) {
  const id = box.getAttribute('data-lead-id');
  if (!id) return;
  if (box.checked) bulkSelectedLeadIds.add(id); else bulkSelectedLeadIds.delete(id);
  renderLeadsMessageList();
}

function renderLeadsMessageList() {
  const el = document.getElementById('bulkLeadsMessageList');
  if (!el) return;
  const chosen = bulkCampaignLeads.filter((l) => bulkSelectedLeadIds.has(String(l.id)));
  if (!chosen.length) { el.innerHTML = '<p class="muted empty-note">No leads selected yet.</p>'; return; }
  el.innerHTML = chosen.map((l) => '<div class="lead"><p><b>' + esc(l.name || l.phone || '(no name)') + '</b> — ' + esc(l.phone || '') + '</p>'
    + '<p class="msg-preview">' + esc(l.message || '') + '</p></div>').join('');
}

async function importCampaignLeadsFromBoard() {
  try {
    const d = await apiJson(api('/campaign-leads/import'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'board' }),
    });
    toast('Imported ' + ((d.leads || []).length || (d.imported != null ? d.imported : 'new')) + ' leads from the board.');
    await loadCampaignLeads();
  } catch (e) { toast('Import failed: ' + e.message); }
}

function toggleLeadAddForm() {
  const f = document.getElementById('leadAddForm');
  if (f) f.style.display = f.style.display === 'none' ? '' : 'none';
}

async function addCampaignLeadManual() {
  const name = (document.getElementById('leadAddName') || {}).value.trim();
  const phone = (document.getElementById('leadAddPhone') || {}).value.trim();
  const message = (document.getElementById('leadAddMessage') || {}).value.trim();
  if (!name || !phone || !message) { toast('Enter a name, a phone and a message for the lead — all three.'); return; }
  try {
    await apiJson(api('/campaign-leads'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, phone, message }),
    });
    toast('Lead added.');
    document.getElementById('leadAddName').value = '';
    document.getElementById('leadAddPhone').value = '';
    document.getElementById('leadAddMessage').value = '';
    toggleLeadAddForm();
    await loadCampaignLeads();
  } catch (e) { toast('Could not add lead: ' + e.message); }
}

async function uploadCampaignLeadsFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(String(reader.result || ''));
      const leads = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.leads) ? parsed.leads : null);
      if (!leads) throw new Error('That file does not hold a leads list.');
      await apiJson(api('/campaign-leads/import'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leads }),
      });
      toast('Imported ' + leads.length + ' leads from ' + file.name + '.');
      await loadCampaignLeads();
    } catch (e) { toast('Import failed: ' + e.message); }
  };
  reader.onerror = () => toast('Could not read ' + file.name + '.');
  reader.readAsText(file);
}

// --- Timer: prefill from Settings bulkGapSeconds (GET /status).
// null = blank input = Settings default (8–15s random pacing).
async function loadSettingsGap() {
  const input = document.getElementById('bulkGapValue');
  const unit = document.getElementById('bulkGapUnit');
  const hint = document.getElementById('bulkGapHint');
  if (!input || !unit) return;
  try {
    const d = await apiJson(api('/status'));
    const gap = (d.business || {}).bulkGapSeconds;
    bulkSettingsGapSeconds = (typeof gap === 'number' && gap > 0) ? gap : null;
    if (bulkSettingsGapSeconds != null) {
      if (bulkSettingsGapSeconds >= 60 && bulkSettingsGapSeconds % 60 === 0) { unit.value = 'minutes'; input.value = String(bulkSettingsGapSeconds / 60); }
      else { unit.value = 'seconds'; input.value = String(bulkSettingsGapSeconds); }
      if (hint) hint.textContent = 'Settings: ' + bulkSettingsGapSeconds + ' seconds between messages. Change it here for this campaign only.';
    } else {
      unit.value = 'seconds'; input.value = '';
      if (hint) hint.textContent = 'Settings default: 8–15 seconds between messages. Leave empty to use it, or set a pause for this campaign.';
    }
  } catch (e) { /* status not loaded yet — hint stays on the default */ }
}

function bulkGapText() {
  const raw = ((document.getElementById('bulkGapValue') || {}).value || '').trim();
  if (!raw) return 'Settings default (8–15 seconds)';
  const unit = (document.getElementById('bulkGapUnit') || {}).value || 'seconds';
  return raw + ' ' + unit;
}

function bulkGapBody() {
  const raw = ((document.getElementById('bulkGapValue') || {}).value || '').trim();
  if (!raw) return {};
  const unit = (document.getElementById('bulkGapUnit') || {}).value || 'seconds';
  return { gapValue: Number(raw), gapUnit: unit };
}

// (setBulkType removed 2026-12-11, Campaigns v2: the Send/Draft toggle
// buttons are gone from wizard step 3 — bulkType is always 'send' for
// new campaigns; saved drafts still start from My campaigns.)

// --- Wizard navigation ------------------------------------------------------
// ONE action bar per campaign page holds Back / Next / Start Campaign
// for every step, in normal document flow at the end of the wizard —
// never fixed, and the page scrolls normally. This bar is updated on
// every step change.
function updateWizardBar() {
  const back = document.getElementById('wizardBackBtn');
  const next = document.getElementById('wizardNextBtn');
  const start = document.getElementById('bulkStartBtn');
  if (back) back.style.display = bulkStep > 1 ? '' : 'none';
  if (next) next.style.display = bulkStep < 4 ? '' : 'none';
  if (start) start.style.display = bulkStep === 4 ? '' : 'none';
}

function bulkGoStep(n) {
  // Validate before moving forward.
  if (n > bulkStep) {
    if (bulkStep === 1) {
      if (bulkSource === 'manual') {
        const p = parseBulkNumbers();
        if (!p.valid.length) { toast('No valid numbers — check the format.'); return; }
      } else if (bulkSource === 'pool') {
        if (!bulkPoolPhones.length) { toast('No claimed numbers yet — claim numbers on the Get a number card above first.'); return; }
      } else if (!bulkSelectedLeadIds.size) {
        toast('Tick at least one lead first.'); return;
      }
    }
    if (bulkStep === 2 && bulkSource !== 'leads') {
      const msg = (document.getElementById('bulkMessage') || {}).value.trim();
      if (!msg) { toast('Write your message first.'); return; }
    }
    if (bulkStep === 3) {
      // Sender gate: with 2+ linked numbers Start/Next is blocked
      // until one is picked; with 0 linked there is nothing to pick.
      if (!bulkSenderSelected()) {
        toast(bulkSenderAccounts.length ? 'Pick a sender number first.' : 'Link WhatsApp first — no number is linked yet.');
        return;
      }
    }
  }
  bulkStep = n;
  document.querySelectorAll('.wizard-step').forEach((el) => el.classList.remove('active'));
  const step = document.getElementById('step' + n);
  if (step) step.classList.add('active');
  const prog = document.getElementById('wizardProgress');
  if (prog) prog.textContent = 'Step ' + n + ' of 4';
  // Step indicator (2026-11-21, Zaib — reference design): the current
  // step is highlighted, finished steps are marked done.
  document.querySelectorAll('#bulkSteps .step').forEach((el) => {
    const s = Number(el.getAttribute('data-step') || 0);
    el.classList.toggle('current', s === n);
    el.classList.toggle('done', s < n);
  });
  updateWizardBar();
  if (n === 4) renderBulkReview();
}

function renderBulkReview() {
  const el = document.getElementById('bulkReview');
  if (!el) return;
  const count = bulkRecipientCount();
  const kindLabel = bulkSource === 'manual' ? 'Manual numbers' : bulkSource === 'pool' ? 'Pool numbers' : 'Leads campaign';
  const sender = bulkSenderSelected();
  const senderLabel = sender === 'auto' ? 'Auto (rotate across linked numbers)' : sender;
  const saveAsClients = document.getElementById('bulkSaveAsClients');
  const msg = bulkSource === 'leads'
    ? '<p class="meta">Each lead gets its own message — see step 2 for the per-lead list.</p>'
    : '<p class="msg-preview">' + esc((document.getElementById('bulkMessage') || {}).value.trim()) + '</p>';
  el.innerHTML = '<p><b>' + count + ' recipient' + (count === 1 ? '' : 's') + '</b> · ' + esc(kindLabel) + ' · ' + (bulkType === 'draft' ? 'Draft' : 'Send') + '</p>'
    + '<p class="meta">Send from: ' + (senderLabel ? esc(senderLabel) : 'Not selected') + '</p>'
    + '<p class="meta">Timer: ' + esc(bulkGapText()) + '</p>'
    + (bulkSource === 'leads' ? '<p class="meta">No attachment — leads carry their own message.</p>'
      : (bulkMediaId ? '<p class="meta">Attachment: ' + esc(bulkMediaKind || '') + ' — ' + esc(bulkMediaName || '') + '</p>' : '<p class="meta">No attachment — text only.</p>'))
    + '<p class="meta">Save numbers as Clients: ' + (saveAsClients && saveAsClients.checked ? 'Yes' : 'No') + '</p>'
    + msg;
}

function showView(which) {
  const w = document.getElementById('wizardView');
  const c = document.getElementById('campaignsView');
  const m = document.getElementById('makeDraftsView');
  const d = document.getElementById('campaignDetailView');
  if (w) w.style.display = which === 'wizard' ? '' : 'none';
  if (c) c.style.display = which === 'campaigns' ? '' : 'none';
  if (m) m.style.display = which === 'makedrafts' ? '' : 'none';
  if (d) d.style.display = which === 'detail' ? '' : 'none';
  // Leaving the Make-drafts view stops the auto-advance — a later
  // return to this tab must never open a chat out of nowhere.
  if (which !== 'makedrafts') makeDraftsDisarm();
  if (which === 'campaigns') { loadBulkCampaigns(); loadBulkStats(); }
}
function showBulkWizard() {
  // On the landing there is no wizard — the three campaign cards are
  // the way in. On a campaign page the wizard is already showing.
  if (!document.getElementById('wizardView')) {
    const types = document.getElementById('campaignTypes');
    if (types) types.scrollIntoView();
    return;
  }
  showView('wizard'); populateBulkSendFrom(); loadSettingsGap();
}
function showBulkCampaigns() {
  // Campaign pages hold no list — they link back to the landing.
  if (!document.getElementById('campaignsView')) { location.href = '/bulk.html'; return; }
  showView('campaigns');
}

// --- Make drafts: AUTO-ADVANCE, one chat at a time, NO per-chat buttons
// What a WhatsApp draft is: the message typed in the chat, NOT sent —
// the chat list then shows "Draft: Hi". The server CANNOT type into the
// chat box on the owner's phone by itself — WhatsApp gives a linked
// device no draft function at all — so making a draft means opening
// that chat once on the phone. One tap on "Make drafts" runs the whole
// thing by itself, and ONLY here — never on Start Campaign (a draft
// Start just saves on the board). Tap "Make drafts" → chat 1 opens
// right away with the message typed, NOT sent → the owner presses
// back → the next chat opens by itself ~1s later → repeat until all
// chats are done, within seconds. There is NO per-chat view and NO
// per-chat button (2026-11-21, Zaib): the campaigns list stays
// visible, progress is a short toast, and the card's button becomes
// "Stop drafts" while it runs. To stop, tap "Stop drafts" or just
// don't press back — staying in WhatsApp ends the run.
// How it works: opening a chat is a top-level navigation
// (location.href), never a popup — it can never be blocked. When the
// owner presses back from WhatsApp, this page becomes visible again
// (visibilitychange / pageshow); if the page was actually away for a
// moment (not an instant bounce), the walkthrough waits ~1s and opens
// the NEXT chat. The ONLY setTimeout in this file is that 1s timer.
// The walkthrough state is ALSO saved to sessionStorage on every step
// (see makeDraftsSave): on Android, coming back from the WhatsApp app
// often makes Chrome RELOAD this tab instead of restoring it, and a
// reload used to wipe the walkthrough after chat 1. Now the reload
// resumes it (makeDraftsResumeAfterReload) — same tab, same campaign,
// next chat ~1s after the page comes back.
let makeDrafts = null; // { campaign, idx, armed, leftAt }
let makeDraftsAutoTimer = null;

function makeDraftsClearTimer() {
  if (makeDraftsAutoTimer) { clearTimeout(makeDraftsAutoTimer); makeDraftsAutoTimer = null; }
}
// --- Walkthrough state, saved so a reload cannot kill it -------------
// BUG (2026-11-21): the walkthrough lived ONLY in memory. On Android,
// coming back from the WhatsApp app often makes Chrome RELOAD this tab
// instead of restoring it — the script re-ran, makeDrafts was null, and
// the walkthrough died after chat 1, leaving every other draft sitting
// on the board. So every step is now saved to sessionStorage (same tab,
// survives a reload, dies with the tab). On load, an armed walkthrough
// resumes ONLY if it left less than 10 minutes ago AND this load is the
// page coming back (reload / back-forward) — a fresh visit to the Bulk
// page never opens a chat by itself.
const MAKE_DRAFTS_STORE_KEY = 'musaMakeDrafts.v1';
const MAKE_DRAFTS_RESUME_MAX_MS = 10 * 60 * 1000;
function makeDraftsSave() {
  try {
    if (!makeDrafts) { sessionStorage.removeItem(MAKE_DRAFTS_STORE_KEY); return; }
    sessionStorage.setItem(MAKE_DRAFTS_STORE_KEY, JSON.stringify({
      campaignId: makeDrafts.campaign && makeDrafts.campaign.id,
      idx: makeDrafts.idx,
      armed: makeDrafts.armed,
      leftAt: makeDrafts.leftAt || 0,
    }));
  } catch (e) { /* storage unavailable — walkthrough still works in memory */ }
}
function makeDraftsLoadStored() {
  try {
    const raw = sessionStorage.getItem(MAKE_DRAFTS_STORE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || !s.campaignId || typeof s.idx !== 'number') return null;
    return s;
  } catch (e) { return null; }
}
function makeDraftsClearStored() {
  try { sessionStorage.removeItem(MAKE_DRAFTS_STORE_KEY); } catch (e) {}
}
function makeDraftsDisarm() {
  makeDraftsClearTimer();
  if (makeDrafts) makeDrafts.armed = false;
  makeDraftsClearStored();
}

async function startMakeDrafts(campaignId) {
  try {
    const d = await apiJson(api('/campaigns/' + encodeURIComponent(campaignId)));
    const campaign = d.campaign;
    if (!campaign || !(campaign.numbers || []).length) { toast('Campaign not found.'); return; }
    makeDrafts = { campaign, idx: 0, armed: false, leftAt: 0 };
    makeDraftsSave();
    renderMakeDrafts();
    // Open the FIRST chat right away — this runs on the "Make drafts" tap.
    // No per-chat view opens: the campaigns list stays visible and the
    // walkthrough runs by itself from here (see renderMakeDrafts).
    makeDraftsOpenCurrent();
  } catch (e) {
    toast('Could not open drafts: ' + e.message);
  }
}

function renderMakeDrafts() {
  if (!makeDrafts) return;
  const c = makeDrafts.campaign;
  const total = (c.numbers || []).length;
  const n = c.numbers[makeDrafts.idx] || {};
  const prog = document.getElementById('makeDraftsProgress');
  if (prog) prog.textContent = 'Chat ' + (makeDrafts.idx + 1) + ' of ' + total;
  const ph = document.getElementById('makeDraftsPhone');
  if (ph) ph.textContent = n.phone || '';
  const msg = document.getElementById('makeDraftsMsg');
  if (msg) msg.textContent = c.message || '';
  const open = document.getElementById('makeDraftsOpen');
  if (open) open.href = n.phone ? waLinkClient(n.phone, c.message) : '#';
  const next = document.getElementById('makeDraftsNext');
  if (next) next.textContent = makeDrafts.idx + 1 < total ? 'Next chat' : 'Done';
  const hint = document.getElementById('makeDraftsHint');
  if (hint) hint.textContent = makeDrafts.idx + 1 < total
    ? 'Chat opens with the message typed, not sent. Press back — the next chat opens by itself, and the typed text stays as a draft.'
    : 'Last chat — press back and you are done, all drafts are in WhatsApp.';
  // No per-chat view: progress is a short toast and the campaigns list
  // stays visible, with the card's button flipped to "Stop drafts".
  toast('Draft ' + (makeDrafts.idx + 1) + ' of ' + total + ' — back dabao, agla chat khud khulega.');
  loadBulkCampaigns();
}

function stopMakeDrafts() {
  // The owner stops the walkthrough from the campaign card — disarm it
  // so no chat opens on the next return to this tab.
  makeDraftsDisarm();
  makeDrafts = null;
  loadBulkCampaigns();
  toast('Drafts stopped.');
}

function makeDraftsCurrentLink() {
  if (!makeDrafts) return '';
  const c = makeDrafts.campaign;
  const n = (c.numbers || [])[makeDrafts.idx] || {};
  return n.phone ? waLinkClient(n.phone, c.message) : '';
}

function makeDraftsOpenCurrent() {
  const link = makeDraftsCurrentLink();
  if (!link) return false;
  // Arm the auto-advance BEFORE navigating away, so the return trip
  // (back from WhatsApp) is recognised as part of this walkthrough.
  // leftAt is stamped here too — the hidden event may not fire before
  // the page unloads, and the reload-resume needs it to tell a real
  // visit apart from an instant bounce.
  makeDrafts.armed = true;
  makeDrafts.leftAt = Date.now();
  makeDraftsSave();
  location.href = link;
  return true;
}

function makeDraftsScheduleNext() {
  makeDraftsClearTimer();
  makeDraftsAutoTimer = setTimeout(() => {
    makeDraftsAutoTimer = null;
    makeDraftsAdvance();
  }, 1000); // ~1s after the owner comes back, open the next chat
}

function makeDraftsAdvance() {
  if (!makeDrafts) return;
  makeDraftsClearTimer();
  const total = (makeDrafts.campaign.numbers || []).length;
  if (makeDrafts.idx + 1 < total) {
    makeDrafts.idx++;
    renderMakeDrafts();
    makeDraftsOpenCurrent();
  } else {
    makeDrafts = null;
    makeDraftsSave(); // clears the stored walkthrough — it is done
    toast('All drafts opened.');
    showBulkCampaigns();
  }
}

function makeDraftsNext() {
  // Manual fallback: the owner taps Next chat — advance AND open the
  // next chat right away, exactly like the auto-advance would.
  makeDraftsAdvance();
}

// The owner pressed back from WhatsApp: this page is visible again.
// Advance automatically — but only if we actually left for a moment
// (an instant bounce means the chat never opened, so don't skip it),
// and only while armed. There is no per-chat view any more (2026-11-21):
// the campaigns list stays visible and the walkthrough just runs.
function makeDraftsOnReturn() {
  if (!makeDrafts || !makeDrafts.armed) return;
  const awayMs = makeDrafts.leftAt ? Date.now() - makeDrafts.leftAt : 0;
  if (awayMs < 1200) return; // bounced back instantly — chat never opened
  makeDraftsScheduleNext();
}
function makeDraftsOnHidden() {
  if (makeDrafts) makeDrafts.leftAt = Date.now();
}
function makeDraftsOnVisible() {
  if (document.visibilityState === 'visible') makeDraftsOnReturn();
  else makeDraftsOnHidden();
}

// The page was RELOADED while the walkthrough was armed (Android
// Chrome often reloads the tab when coming back from the WhatsApp
// app, instead of restoring it). The in-memory walkthrough is gone,
// so rebuild it from the saved step and carry on with the next chat.
async function makeDraftsResumeAfterReload() {
  // The walkthrough lives on the landing page only — a campaign-page
  // tab must never open a chat by itself.
  if (!document.getElementById('makeDraftsView')) return;
  const stored = makeDraftsLoadStored();
  if (!stored || !stored.armed) return;
  const awayMs = stored.leftAt ? Date.now() - stored.leftAt : 0;
  if (awayMs < 1200 || awayMs > MAKE_DRAFTS_RESUME_MAX_MS) { makeDraftsClearStored(); return; }
  // Only resume when this load is the page coming back (reload or
  // back-forward). A fresh visit to the Bulk page must never open a
  // chat by itself.
  let navType = '';
  try {
    const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    navType = nav ? nav.type : '';
  } catch (e) {}
  // A return from the WhatsApp app on some phones reports this load as
  // a plain 'navigate' instead of reload/back-forward — allow that too,
  // but ONLY within 60 seconds of leaving, so a fresh visit minutes
  // later can never open a chat by itself.
  const freshReturn = awayMs < 60 * 1000;
  if (navType !== 'reload' && navType !== 'back_forward' && !freshReturn) return;
  try {
    const d = await apiJson(api('/campaigns/' + encodeURIComponent(stored.campaignId)));
    const campaign = d.campaign;
    if (!campaign || !(campaign.numbers || []).length) { makeDraftsClearStored(); return; }
    makeDrafts = { campaign, idx: Math.min(stored.idx, campaign.numbers.length - 1), armed: true, leftAt: stored.leftAt };
    renderMakeDrafts();
    // This reload IS the return from WhatsApp — open the next chat ~1s later.
    makeDraftsScheduleNext();
  } catch (e) { makeDraftsClearStored(); }
}

// --- Numbers / message preview ----------------------------------------------
function renderBulkPreview() {
  const el = document.getElementById('bulkPreview');
  if (!el) return;
  const p = bulkParsed;
  if (!p) { el.innerHTML = 'No numbers parsed yet.'; return; }
  const shown = p.valid.slice(0, 20).map((v) => `<li>${esc(v.phone)}</li>`).join('');
  const more = p.valid.length > 20 ? `<li>…and ${p.valid.length - 20} more</li>` : '';
  const bad = p.invalid.length ? `<p>Invalid (skipped): ${esc(p.invalid.join(', '))}</p>` : '';
  el.innerHTML = `<p><b>${p.valid.length} valid</b> · ${p.duplicates} duplicate${p.duplicates === 1 ? '' : 's'} · ${p.invalid.length} invalid</p>`
    + (p.valid.length ? `<ul>${shown}${more}</ul>` : '<p>No valid numbers — check the format, e.g. +923106865269.</p>')
    + bad;
}

function parseBulkNumbers() {
  const raw = (document.getElementById('bulkNumbers') || {}).value || '';
  bulkParsed = parseNumbersClient(raw);
  renderBulkPreview();
  return bulkParsed;
}

function updateBulkMsgPreview() {
  const msg = (document.getElementById('bulkMessage') || {}).value || '';
  const count = document.getElementById('bulkMsgCount');
  if (count) count.textContent = msg.length + ' characters';
  const prev = document.getElementById('bulkMsgPreview');
  if (prev) prev.textContent = msg.trim() || 'Your message will appear here.';
}

// --- Campaign attachment (2026-11-21, Zaib) ------------------------------
// The file is uploaded to the board's Media library as a 'customer'
// file the moment it is chosen, so the campaign create only has to
// send its media id. Removing it clears the campaign link — the file
// itself stays in Media, reusable for the next campaign.
function renderBulkMediaPreview() {
  const box = document.getElementById('bulkMediaPreview');
  if (!box) return;
  if (!bulkMediaId) { box.style.display = 'none'; return; }
  box.style.display = '';
  const name = document.getElementById('bulkMediaName');
  if (name) name.textContent = bulkMediaName || '';
  const kind = document.getElementById('bulkMediaKind');
  if (kind) kind.textContent = (bulkMediaKind || '') + ' — goes with your message';
  const thumb = document.getElementById('bulkMediaThumb');
  if (thumb) {
    thumb.innerHTML = (bulkMediaKind === 'image' && bulkMediaUrl)
      ? `<img src="${esc(bulkMediaUrl)}" alt="">`
      : esc((bulkMediaKind || 'file').toUpperCase());
  }
}
function removeBulkMedia() {
  bulkMediaId = null; bulkMediaKind = null; bulkMediaName = null; bulkMediaUrl = null;
  const f = document.getElementById('bulkMediaFile');
  if (f) f.value = '';
  renderBulkMediaPreview();
}
async function uploadBulkMedia(file) {
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  fd.append('purpose', 'customer');
  fd.append('useFor', 'bulk campaign');
  fd.append('caption', (document.getElementById('bulkMessage') || {}).value || '');
  try {
    const d = await apiJson(api('/media'), { method: 'POST', body: fd });
    const m = d.media || {};
    bulkMediaId = m.id || null;
    bulkMediaKind = m.kind || null;
    bulkMediaName = m.originalName || m.filename || file.name;
    bulkMediaUrl = m.url || null;
    renderBulkMediaPreview();
    toast('Attached: ' + bulkMediaName);
  } catch (e) {
    toast('Attachment failed: ' + e.message);
    removeBulkMedia();
  }
}

// --- Create + start -----------------------------------------------------------
async function startBulkCampaign() {
  const consent = document.getElementById('bulkConsent');
  if (!consent || !consent.checked) { toast('Please confirm you have permission to contact these recipients first.'); return; }
  // Sender gate (also enforced on Next from step 3): Start is blocked
  // until one linked number is picked, or there is nothing to pick.
  const sendFrom = bulkSenderSelected();
  if (!sendFrom) {
    toast(bulkSenderAccounts.length ? 'Pick a sender number first.' : 'Link WhatsApp first — no number is linked yet.');
    return;
  }
  const saveAsClients = (document.getElementById('bulkSaveAsClients') || {}).checked !== false;
  const gap = bulkGapBody();
  let body;
  if (bulkSource === 'leads') {
    if (!bulkSelectedLeadIds.size) { toast('Tick at least one lead first.'); return; }
    body = { type: bulkType, kind: 'leads', leadIds: [...bulkSelectedLeadIds], sendFrom, saveAsClients, ...gap };
  } else {
    const message = (document.getElementById('bulkMessage') || {}).value.trim();
    if (!message) { toast('Write your message first.'); return; }
    if (bulkSource === 'manual') {
      const raw = (document.getElementById('bulkNumbers') || {}).value || '';
      const parsed = parseNumbersClient(raw);
      bulkParsed = parsed;
      renderBulkPreview();
      if (!parsed.valid.length) { toast('No valid numbers — check the format.'); return; }
      body = { type: bulkType, kind: 'manual', numbers: raw, message, mediaId: bulkMediaId, sendFrom, saveAsClients, ...gap };
    } else {
      if (!bulkPoolPhones.length) { toast('No claimed numbers yet — claim numbers on the Get a number card above first.'); return; }
      body = { type: bulkType, kind: 'pool', numbers: bulkPoolPhones.join('\n'), message, mediaId: bulkMediaId, sendFrom, saveAsClients, ...gap };
    }
  }
  const btn = document.getElementById('bulkStartBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Creating…'; }
  try {
    const d = await apiJson(api('/campaigns'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const campaign = d.campaign;
    const nums = document.getElementById('bulkNumbers');
    if (nums) nums.value = '';
    const msgEl = document.getElementById('bulkMessage');
    if (msgEl) msgEl.value = '';
    updateBulkMsgPreview();
    bulkParsed = null;
    bulkSelectedLeadIds.clear();
    renderBulkPreview();
    renderCampaignLeadsList();
    removeBulkMedia();
    if (bulkType === 'draft') {
      // Drafts are saved on the board only — nothing is sent and the
      // owner's phone WhatsApp NEVER opens. The draft sits in My
      // campaigns, ready to send later with "Send all now" — the bot
      // then sends it from the server at the campaign timer.
      toast(`Draft campaign saved — ${campaign.numbers.length} drafts ready.`);
      showBulkCampaigns();
    } else {
      // Send campaigns start now; the server paces sends at the
      // campaign timer (or the global Settings gap when none is set).
      try {
        await apiJson(api('/campaigns/' + encodeURIComponent(campaign.id) + '/start'), { method: 'POST' });
        toast(`Campaign started — sending to ${campaign.numbers.length} numbers.`);
      } catch (e) {
        toast('Campaign saved but could not start: ' + e.message);
      }
      showBulkCampaigns();
    }
  } catch (e) {
    toast('Campaign failed: ' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Start Campaign'; }
  }
}

// --- Sending load today (2026-12-12, Worker A) -----------------------
// Per-number sends made today against the daily cap, from
// GET /bulk-stats, plus the last logout line when one was ever
// recorded. Landing page only — the section exists there and nowhere
// else. No dummy data: an empty list says no number is linked yet.
async function loadBulkStats() {
  const list = document.getElementById('bulkLoadList');
  if (!list) return;
  try {
    const d = await apiJson(api('/bulk-stats'));
    const senders = Array.isArray(d.senders) ? d.senders : [];
    if (!senders.length) {
      list.innerHTML = '<p class="muted empty-note">No WhatsApp number linked yet.</p>';
    } else {
      list.innerHTML = '<ul>' + senders.map((s) => {
        const cap = (typeof s.cap === 'number' && s.cap > 0) ? ' / ' + s.cap : ' (no daily cap)';
        const state = s.linked ? 'linked' : 'not linked';
        return '<li>' + esc(s.phone || '') + ' — ' + (s.sentToday || 0) + ' sent today' + esc(cap) + ' · ' + esc(state) + '</li>';
      }).join('') + '</ul>';
    }
    const logoutEl = document.getElementById('bulkLastLogout');
    const lo = d.businessLastLogout;
    if (logoutEl) {
      if (lo && lo.at) {
        logoutEl.style.display = '';
        logoutEl.textContent = 'Last logout: ' + new Date(lo.at).toLocaleString()
          + (lo.reason ? ' — ' + lo.reason : '') + (lo.phone ? ' (' + lo.phone + ')' : '');
      } else {
        logoutEl.style.display = 'none';
        logoutEl.textContent = '';
      }
    }
  } catch (e) {
    list.innerHTML = '<p class="muted empty-note">Could not load sending load.</p>';
  }
}

// --- Campaign list ------------------------------------------------------------
function campaignStatusBadge(c) {
  const cls = c.status === 'done' ? 'linked' : c.status === 'running' || c.status === 'paused' ? 'waiting' : c.status === 'draft' ? 'new' : 'not-linked';
  return `<span class="badge ${cls}">${esc(String(c.status || '').toUpperCase())}</span>`;
}

// Retry-failed + failure surfacing (2026-12-11, Worker B): a campaign
// that finished 0-sent must never look like a success, and a raw
// stored error like "bad-request" must read as plain language.
function friendlySendError(err) {
  const raw = String(err || '').trim();
  if (!raw) return '';
  if (/bad-request/i.test(raw)) return 'WhatsApp refused this number';
  if (/not linked/i.test(raw)) return 'WhatsApp not linked — link it again and retry';
  if (/disconnected/i.test(raw)) return 'WhatsApp got disconnected — link it again and retry';
  if (/connection closed/i.test(raw)) return 'WhatsApp connection closed — retry';
  return raw;
}

// Counts line shared by the list card and the detail header: the
// failure count is red and bold, so a failed campaign never reads as
// a success at a glance.
function campaignCountsLine(c, total) {
  const failed = c.failedCount || 0;
  const failedHtml = failed > 0
    ? '<span class="failed-count">Failed: ' + failed + '</span>'
    : 'Failed: 0';
  return 'Sent: ' + (c.sentCount || 0) + ' · ' + failedHtml + ' · Total: ' + total;
}

// Plain outcome for a finished campaign: "0 sent, 8 failed" says
// exactly what happened, with no success styling.
function campaignOutcomeLine(c, total) {
  if (c.status !== 'done') return '';
  return '<p class="campaign-outcome">' + (c.sentCount || 0) + ' sent, ' + (c.failedCount || 0) + ' failed of ' + total + '</p>';
}

// "Retry failed" button, shown only when the campaign has failed
// numbers and is not running (list card + detail view share it).
function campaignRetryButton(c) {
  if (!(c.failedCount > 0) || c.status === 'running') return '';
  return `<button class="small" type="button" onclick="retryBulkCampaign('${esc(c.id)}')">Retry failed (${c.failedCount})</button>`;
}

function renderBulkCampaigns(list) {
  const el = document.getElementById('bulkCampaigns');
  if (!el) return;
  if (!list.length) {
    el.innerHTML = '<p class="muted empty-note">No campaigns yet.</p>';
    return;
  }
  el.innerHTML = list.map((c) => {
    const total = (c.numbers || []).length;
    const rows = (c.numbers || []).map((n) => {
      const st = String(n.status || 'pending');
      const badgeCls = st === 'sent' ? 'linked' : st === 'failed' ? 'not-linked' : st === 'draft' ? 'new' : 'waiting';
      const open = c.type === 'draft'
        ? ` <a href="${esc(waLinkClient(n.phone, c.message))}" target="_blank" rel="noopener">Open</a> <button class="small secondary" onclick="sendBulkOne('${esc(c.id)}', '${esc(n.phone)}')">Send now</button>`
        : '';
      const err = n.error ? ` <span class="muted">${esc(friendlySendError(n.error))}</span>` : '';
      // sentVia (2026-12-10): which linked number actually sent it.
      const via = n.sentVia ? ` <span class="muted">via ${esc(n.sentVia)}</span>` : '';
      return `<li>${esc(n.phone)} <span class="badge ${badgeCls}">${esc(st)}</span>${open}${via}${err}</li>`;
    }).join('');
    // Settings form (2026-12-10, Zaib): the sender can change while
    // the campaign is ready, paused or a draft — never while running.
    // The gap lives in Settings now, not per campaign.
    const editable = ['ready', 'paused', 'draft'].includes(c.status);
    const settingsForm = editable ? `<div class="campaign-settings">
      <label>Send from
        <select id="setSendFrom-${esc(c.id)}">${bulkSendFromOptionsForCampaign(c.sendFrom || 'primary')}</select>
      </label>
      <button class="small secondary" type="button" onclick="saveBulkCampaignSettings('${esc(c.id)}')">Save settings</button>
    </div>` : '';
    return `<div class="lead">
      <p><b>${esc(c.type === 'draft' ? 'Draft' : 'Send')} campaign</b> ${campaignStatusBadge(c)}
      <span class="badge new">${esc(String(c.numbers.length))} numbers</span></p>
      <p>${esc((c.message || '').slice(0, 160))}${(c.message || '').length > 160 ? '…' : ''}</p>
      ${c.mediaKind ? `<p class="meta">Attachment: ${esc(c.mediaKind)}${c.mediaName ? ' — ' + esc(c.mediaName) : ''}</p>` : ''}
      <p class="meta">Send from: ${esc(sendFromLabel(c))}</p>
      <button class="small secondary" type="button" onclick="openCampaignDetail('${esc(c.id)}')">View details</button>
      <p class="meta">${campaignCountsLine(c, total)} · ${esc(c.createdAt || '')}</p>
      ${campaignOutcomeLine(c, total)}
      <ul>${rows}</ul>
      ${settingsForm}
      ${c.status === 'running' ? `<button class="small danger" onclick="stopBulkCampaign('${esc(c.id)}')">Stop</button>` : c.status === 'paused' ? `<button class="small" onclick="startExistingBulkCampaign('${esc(c.id)}')">Continue</button>` : c.type === 'draft' ? `<button class="small" onclick="startExistingBulkCampaign('${esc(c.id)}')">Send all now</button>` : c.type === 'send' && c.status === 'ready' ? `<button class="small" onclick="startExistingBulkCampaign('${esc(c.id)}')">Start now</button>` : ''}
      ${campaignRetryButton(c)}
    </div>`;
  }).join('');
}

// --- Campaign detail view (Campaigns v2) ------------------------------
// Clicking a campaign opens its detail: name/kind/sender/timer/status/
// counts and EVERY recipient row with the EXACT message sent to them,
// status + time (sentAt) + sentVia. Draft rows keep Open/Send-now.
async function openCampaignDetail(campaignId) {
  try {
    const d = await apiJson(api('/campaigns/' + encodeURIComponent(campaignId)));
    const c = d.campaign;
    if (!c) { toast('Campaign not found.'); return; }
    renderCampaignDetail(c);
    showView('detail');
  } catch (e) {
    toast('Could not open campaign: ' + e.message);
  }
}

function campaignKindLabel(c) {
  if (c.kind === 'pool') return 'Pool numbers';
  if (c.kind === 'leads') return 'Leads campaign';
  return 'Manual numbers';
}

function campaignTimerLabel(c) {
  if (typeof c.gapValue === 'number' && c.gapValue > 0) return c.gapValue + ' ' + (c.gapUnit || 'seconds');
  if (typeof c.gapSeconds === 'number' && c.gapSeconds > 0) return c.gapSeconds + ' seconds';
  return 'Settings default (8–15 seconds)';
}

function renderCampaignDetail(c) {
  const el = document.getElementById('campaignDetail');
  if (!el) return;
  const total = (c.numbers || []).length;
  const rows = (c.numbers || []).map((n) => {
    const st = String(n.status || 'pending');
    const badgeCls = st === 'sent' ? 'linked' : st === 'failed' ? 'not-linked' : st === 'draft' ? 'new' : 'waiting';
    const who = n.clientName || n.name || n.phone || '';
    const exactMsg = n.message != null ? n.message : (c.message || '');
    const open = c.type === 'draft'
      ? ` <a href="${esc(waLinkClient(n.phone, exactMsg))}" target="_blank" rel="noopener">Open</a> <button class="small secondary" onclick="sendBulkOne('${esc(c.id)}', '${esc(n.phone)}')">Send now</button>`
      : '';
    const err = n.error ? ` <span class="muted">${esc(friendlySendError(n.error))}</span>` : '';
    const via = n.sentVia ? ` <span class="muted">via ${esc(n.sentVia)}</span>` : '';
    const at = n.sentAt ? ` <span class="muted">${esc(n.sentAt)}</span>` : '';
    return `<div class="lead"><p><b>${esc(who)}</b>${n.clientName && n.phone ? ' — ' + esc(n.phone) : ''} <span class="badge ${badgeCls}">${esc(st)}</span>${open}${via}${at}${err}</p>`
      + `<p class="msg-preview">${esc(exactMsg)}</p></div>`;
  }).join('');
  el.innerHTML = `<div class="card"><h2>${esc(c.name || ((c.type === 'draft' ? 'Draft' : 'Send') + ' campaign'))}</h2>`
    + `<p>${campaignStatusBadge(c)} <span class="badge new">${esc(campaignKindLabel(c))}</span></p>`
    + `<p class="meta">Send from: ${esc(sendFromLabel(c))}</p>`
    + `<p class="meta">Timer: ${esc(campaignTimerLabel(c))}</p>`
    + `<p class="meta">${campaignCountsLine(c, total)} · ${esc(c.createdAt || '')}</p>`
    + campaignOutcomeLine(c, total)
    + (c.message && c.kind !== 'leads' ? `<p class="msg-preview">${esc(c.message)}</p>` : '')
    + `</div>`
    + (rows || '<p class="muted empty-note">No recipients on this campaign.</p>')
    + (c.status === 'running' ? `<button class="small danger" onclick="stopBulkCampaign('${esc(c.id)}')">Stop</button>`
      : c.status === 'paused' ? `<button class="small" onclick="startExistingBulkCampaign('${esc(c.id)}')">Continue</button>`
      : c.type === 'draft' ? `<button class="small" onclick="startExistingBulkCampaign('${esc(c.id)}')">Send all now</button> <button class="small secondary" onclick="startMakeDrafts('${esc(c.id)}')">Make drafts</button>`
      : c.type === 'send' && c.status === 'ready' ? `<button class="small" onclick="startExistingBulkCampaign('${esc(c.id)}')">Start now</button>` : '')
    + campaignRetryButton(c);
}

async function loadBulkCampaigns() {
  // Campaign pages hold no list — skip the fetch (and the polling)
  // there entirely.
  if (!document.getElementById('bulkCampaigns')) return;
  try {
    const d = await apiJson(api('/campaigns'));
    const list = d.campaigns || [];
    renderBulkCampaigns(list);
    // Keep polling while a campaign is running, so counts move live.
    const running = list.some((c) => c.status === 'running');
    if (running && !bulkPollTimer) {
      bulkPollTimer = setInterval(loadBulkCampaigns, 8000);
    } else if (!running && bulkPollTimer) {
      clearInterval(bulkPollTimer);
      bulkPollTimer = null;
    }
    // Hide the "Link WhatsApp" hint once the status badge says LINKED.
    const badge = document.getElementById('statusBadge');
    const hint = document.getElementById('linkHint');
    if (badge && hint) hint.style.display = badge.classList.contains('linked') ? 'none' : '';
  } catch (e) { /* Business ID not entered yet — list stays empty */ }
}

async function saveBulkCampaignSettings(campaignId) {
  // Sender for a ready / paused / draft campaign.
  const sendFrom = (document.getElementById('setSendFrom-' + campaignId) || {}).value || 'primary';
  try {
    await apiJson(api('/campaigns/' + encodeURIComponent(campaignId) + '/settings'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sendFrom }),
    });
    toast('Campaign settings saved.');
    await loadBulkCampaigns();
  } catch (e) {
    toast('Could not save settings: ' + e.message);
  }
}

async function startExistingBulkCampaign(campaignId) {
  try {
    await apiJson(api('/campaigns/' + encodeURIComponent(campaignId) + '/start'), { method: 'POST' });
    toast('Campaign started.');
    await loadBulkCampaigns();
  } catch (e) {
    toast('Could not start: ' + e.message);
  }
}

async function retryBulkCampaign(campaignId) {
  // Retry-failed (2026-12-11, Worker B): only the failed numbers go
  // out again — sent numbers are never re-sent. Refreshes whichever
  // view is showing: the detail re-opens on the running campaign and
  // the list reloads behind it (and keeps polling while it runs).
  try {
    const d = await apiJson(api('/campaigns/' + encodeURIComponent(campaignId) + '/retry-failed'), { method: 'POST' });
    toast('Retrying ' + (d.retried || 0) + ' failed number' + (d.retried === 1 ? '' : 's') + '.');
    const detailView = document.getElementById('campaignDetailView');
    if (detailView && detailView.style.display !== 'none') await openCampaignDetail(campaignId);
    await loadBulkCampaigns();
  } catch (e) {
    toast('Could not retry: ' + e.message);
    await loadBulkCampaigns();
  }
}

async function stopBulkCampaign(campaignId) {
  // Urgent stop: the server runner notices within ~1s and pauses.
  try {
    await apiJson(api('/campaigns/' + encodeURIComponent(campaignId) + '/stop'), { method: 'POST' });
    toast('Campaign stopped — tap Continue to resume it any time.');
    await loadBulkCampaigns();
  } catch (e) {
    toast('Could not stop: ' + e.message);
    await loadBulkCampaigns();
  }
}

async function sendBulkOne(campaignId, phone) {
  try {
    await apiJson(api('/campaigns/' + encodeURIComponent(campaignId) + '/send-one'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone }),
    });
    toast('Sent to ' + phone + '.');
    await loadBulkCampaigns();
  } catch (e) {
    toast('Send failed: ' + e.message);
    await loadBulkCampaigns();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  // Which of the four Bulk pages is this? A campaign page fixes its
  // source — the seg-row lives on no page now, each campaign page
  // carries only its own source panel.
  bulkPage = (document.body && document.body.dataset && document.body.dataset.bulkPage) || 'landing';
  if (bulkPage === 'manual' || bulkPage === 'pool' || bulkPage === 'leads') {
    bulkSource = bulkPage;
    setBulkSource(bulkSource); // loads pool claims / campaign leads for that source
  }
  // Shared wizard action bar: Back / Next live here (Start Campaign
  // keeps its own onclick in the HTML). Bar state follows the step.
  const backBtn = document.getElementById('wizardBackBtn');
  if (backBtn) backBtn.addEventListener('click', () => bulkGoStep(bulkStep - 1));
  const nextBtn = document.getElementById('wizardNextBtn');
  if (nextBtn) nextBtn.addEventListener('click', () => bulkGoStep(bulkStep + 1));
  updateWizardBar();
  populateBulkSendFrom();
  loadSettingsGap();
  const senderSel = document.getElementById('bulkSendFrom');
  if (senderSel) senderSel.addEventListener('change', () => { applySenderGate(); if (bulkSource === 'leads') loadCampaignLeads(); });
  const leadsFile = document.getElementById('campaignLeadsFile');
  if (leadsFile) {
    leadsFile.addEventListener('change', () => {
      const f = leadsFile.files[0];
      leadsFile.value = '';
      if (f) uploadCampaignLeadsFile(f);
    });
  }
  const parseBtn = document.getElementById('bulkParseBtn');
  if (parseBtn) parseBtn.addEventListener('click', parseBulkNumbers);
  // Make-drafts auto-advance: when the owner presses back from
  // WhatsApp, this page becomes visible again and the next chat opens
  // by itself. Only armed while the walkthrough is running.
  document.addEventListener('visibilitychange', makeDraftsOnVisible);
  window.addEventListener('pageshow', () => makeDraftsOnReturn());
  // If the tab was reloaded mid-walkthrough (back from WhatsApp),
  // resume the walkthrough from the saved step.
  makeDraftsResumeAfterReload();
  const msg = document.getElementById('bulkMessage');
  if (msg) {
    msg.addEventListener('input', updateBulkMsgPreview);
    updateBulkMsgPreview();
  }
  const mediaInput = document.getElementById('bulkMediaFile');
  if (mediaInput) {
    mediaInput.addEventListener('change', () => {
      const f = mediaInput.files[0];
      if (!f) return;
      uploadBulkMedia(f);
    });
  }
  const fileInput = document.getElementById('bulkFile');
  if (fileInput) {
    fileInput.addEventListener('change', () => {
      const f = fileInput.files[0];
      fileInput.value = '';
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        const ta = document.getElementById('bulkNumbers');
        if (ta) {
          ta.value = (ta.value ? ta.value.replace(/\s+$/, '') + '\n' : '') + String(reader.result || '');
          parseBulkNumbers();
          toast('Numbers loaded from ' + f.name + ' — review and press Parse & Preview.');
        }
      };
      reader.onerror = () => toast('Could not read ' + f.name + '.');
      reader.readAsText(f);
    });
  }
  // Landing: the campaigns list shows by default under the cards.
  // Campaign pages hold no list — loadBulkCampaigns() no-ops there.
  if (bulkPage === 'landing') showView('campaigns');
  else loadBulkCampaigns();
});
