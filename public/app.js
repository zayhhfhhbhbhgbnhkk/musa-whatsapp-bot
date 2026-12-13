// Musa WhatsApp Bot Platform — dashboard logic (board design, separate pages).
// No login — the board opens on the default business (musa-social-store),
// or a saved override in localStorage. No dummy or sample data: every
// list starts empty and every field starts blank until the user adds real
// data. All buttons call a real API endpoint in server.js.
'use strict';

const $ = (id) => document.getElementById(id);
const has = (id) => !!$(id);
let statusTimer = null;
let poolTimer = null;
let poolClaimed = null; // number this business claimed from the admin pool, if any
let phoneFilledOnce = false; // the claimed number fills the phone input ONCE, on first load only

// Fill the phone input from a claimed number — ONCE, on first load,
// and only when the input is empty and not focused. The 10s refresh
// must NEVER overwrite what the user typed (2026-11-26 bug: loadPool
// wrote the claimed number into the input on every refresh, so a
// number the user deleted and re-typed was erased again within 10s).
// The flag is set on the first attempt even when the input is busy,
// so a later refresh can never come back and overwrite typing.
function fillPhoneOnce(phone) {
  if (phoneFilledOnce || !has('phone') || !phone) return;
  phoneFilledOnce = true;
  const ph = $('phone');
  if (ph.value.trim() === '' && document.activeElement !== ph) ph.value = phone;
}
let countdownTimer = null;
let countdownEndsAt = 0;
let loadedOnce = false;

// --- Burger drawer (UI v3): one burger button opens a slide-in menu -----
function openDrawer() {
  const d = $('drawer'), o = $('drawerOverlay'), b = $('burgerBtn');
  if (!d || !o) return;
  d.classList.add('open'); o.classList.add('open');
  if (b) b.setAttribute('aria-expanded', 'true');
  document.body.style.overflow = 'hidden';
}
function closeDrawer() {
  const d = $('drawer'), o = $('drawerOverlay'), b = $('burgerBtn');
  if (!d || !o) return;
  d.classList.remove('open'); o.classList.remove('open');
  if (b) b.setAttribute('aria-expanded', 'false');
  document.body.style.overflow = '';
}
function toggleDrawer() {
  const d = $('drawer');
  if (!d) return;
  if (d.classList.contains('open')) closeDrawer(); else openDrawer();
}

// --- Ripple (water-type tap effect) on buttons and links -------------------
function addRipple(e) {
  const t = e.target.closest('button, .page-link, .file-btn');
  if (!t || t.classList.contains('burger-btn') || t.classList.contains('drawer-close')) return;
  const rect = t.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height) * 2.2;
  const span = document.createElement('span');
  span.className = 'ripple';
  span.style.width = span.style.height = size + 'px';
  span.style.left = (e.clientX - rect.left - size / 2) + 'px';
  span.style.top = (e.clientY - rect.top - size / 2) + 'px';
  t.appendChild(span);
  setTimeout(() => span.remove(), 600);
}

function businessId() {
  // Default business (2026-12-11, Zaib): the board opens on
  // 'musa-social-store' unless a saved override exists. There is no
  // Business ID input anywhere on the board any more.
  return localStorage.getItem('musa-business-id') || 'musa-social-store';
}
function setBusinessId(id) {
  if (id) localStorage.setItem('musa-business-id', id);
}
function api(p) {
  return '/api/business/' + encodeURIComponent(businessId()) + p;
}
function toast(msg) {
  const t = $('toast');
  if (!t) { alert(msg); return; }
  t.textContent = msg; t.style.display = 'block';
  clearTimeout(t._h); t._h = setTimeout(() => { t.style.display = 'none'; }, 3200);
}
async function apiJson(url, opts) {
  const r = await fetch(url, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || ('Request failed: ' + r.status));
  return d;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// --- Home: animated count-up + relative time (Musa reskin, 2026-12-13) ----
// Count-up only re-animates when the value actually changed, so the
// 15s status refresh does not re-animate every time. Reduced-motion
// users get the final number immediately.
const _lastCount = {}; // id -> last shown number
function countUp(id, value) {
  const el = $(id);
  if (!el) return;
  const target = Math.max(0, Math.floor(Number(value) || 0));
  if (_lastCount[id] === target) { el.textContent = target.toLocaleString('en-US'); return; }
  const from = _lastCount[id] || 0;
  _lastCount[id] = target;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    el.textContent = target.toLocaleString('en-US'); return;
  }
  const start = performance.now(), dur = 700;
  const tick = (now) => {
    const p = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = Math.round(from + (target - from) * eased).toLocaleString('en-US');
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function relTime(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' hr ago';
  return Math.floor(s / 86400) + 'd ago';
}
// Recent Activity on Home: REAL campaigns from /campaigns (newest
// first). The token-gated /activity feed is not available on Home, so
// campaigns are the honest activity source here. Empty => honest
// empty state, never sample rows.
async function loadRecentActivity() {
  if (!has('recentActivityList')) return;
  const el = $('recentActivityList');
  try {
    const d = await apiJson(api('/campaigns'));
    const list = (Array.isArray(d.campaigns) ? d.campaigns : []).slice(0, 4);
    if (!list.length) {
      el.innerHTML = '<p class="musa-empty">No activity yet — send your first campaign to see it here.</p>';
      return;
    }
    el.innerHTML = list.map((c) => {
      const sent = typeof c.sentCount === 'number' ? c.sentCount : (Array.isArray(c.numbers) ? c.numbers.length : 0);
      const name = String(c.name || c.type || 'Campaign');
      const tone = c.type === 'draft' ? 'blue' : '';
      return '<div class="musa-activity-row"><span class="musa-activity-ic ' + tone + '" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg></span>'
        + '<div class="musa-activity-body"><b>' + esc(name) + '</b><span>' + esc(String(c.status || 'sent')) + (sent ? ' · ' + sent + ' message' + (sent === 1 ? '' : 's') : '') + '</span></div>'
        + '<span class="musa-activity-time">' + esc(relTime(c.createdAt)) + '</span></div>';
    }).join('');
  } catch (e) {
    el.innerHTML = '<p class="musa-empty">Activity could not be loaded.</p>';
  }
}

// --- Pairing code: REAL code from Baileys, 60-second countdown, live polling ---
function stopCountdown() {
  if (countdownTimer) clearInterval(countdownTimer);
  countdownTimer = null;
  if (has('pairingCountdown')) $('pairingCountdown').textContent = '';
}
function startCountdown(seconds) {
  stopCountdown();
  countdownEndsAt = Date.now() + seconds * 1000;
  const tick = () => {
    if (!has('pairingCountdown')) { stopCountdown(); return; }
    const left = Math.max(0, Math.ceil((countdownEndsAt - Date.now()) / 1000));
    $('pairingCountdown').textContent = left > 0 ? `This code expires in ${left} seconds — enter it on your phone now.` : 'Code expired — get a new code.';
    if (left <= 0) { stopCountdown(); if (has('pairingCode')) $('pairingCode').textContent = '— — — —'; }
  };
  tick();
  countdownTimer = setInterval(tick, 1000);
}

// --- Per-number pairing limit note (Connect card ONLY, never a global banner) ---
// Shown only when WhatsApp rate-limits THIS phone; cleared the moment the
// user types a different number, so another number can still link.
function showLimitNote(phone, msg) {
  if (!has('pairingLimitNote')) return;
  const n = $('pairingLimitNote');
  n.textContent = 'For number ' + phone + ': ' + msg + ' This limit is on this number only — a different number can still link.';
  n.dataset.phone = phone;
  n.hidden = false;
}
function hideLimitNote() {
  if (!has('pairingLimitNote')) return;
  $('pairingLimitNote').hidden = true;
  $('pairingLimitNote').dataset.phone = '';
}

async function getCode() {
  if (!has('phone')) return;
  const phone = $('phone').value.trim();
  if (!phone) { toast('Please enter your WhatsApp number first.'); return; }
  const btn = $('pairBtn'); btn.disabled = true; btn.textContent = 'Getting code…';
  try {
    // Real endpoint: the server calls Baileys requestPairingCode() for THIS number.
    // If Baileys fails, the server returns a real error — no fake code is shown.
    // Use api() so an empty Business ID can never build "/api/business//..." (404).
    const d = await apiJson(api('/pairing-code'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone }) });
    if (!d.pairingCode) throw new Error('The server did not return a code — please try again.');
    // The code shows as 6 boxes, like the reference design.
    const codeEl = $('pairingCode');
    const code = String(d.pairingCode || '');
    codeEl.innerHTML = /^[0-9]{6}$/.test(code)
      ? code.split('').map((c) => `<span>${esc(c)}</span>`).join('')
      : esc(code);
    hideLimitNote();
    if (has('pairingHelp')) $('pairingHelp').textContent = d.instructions || '';
    startCountdown(d.expiresInSeconds || 60);
    toast('Pairing code received — enter it on your phone now.');
    refreshStatus();
  } catch (e) {
    if (/limit|429|temporarily|rate/i.test(e.message || '')) showLimitNote(phone, e.message);
    toast('Error: ' + e.message);
  }
  finally { btn.disabled = false; btn.textContent = 'Get pairing code'; }
}

// --- Get numbers from the admin pool (Bulk page only) ---
// The pool shows ONE count ("Available numbers: N") and ONE "Get
// numbers" button with a quantity — never a Claim button per number.
// Claiming is NOT linking: it only reserves the number(s) for this
// business. The user still links them on the Connect page with
// "Get pairing code". Claimed numbers live in the "Your claimed
// numbers" area below, with Use / Release.
async function loadPool() {
  if (!has('poolAvailableCount')) return;
  try {
    const avail = await apiJson('/api/pool/available');
    const list = Array.isArray(avail) ? avail : (avail.numbers || avail.available || avail.pool || []);
    $('poolAvailableCount').textContent = String(list.length);
    // Numbers this business already claimed (it may hold several).
    let claimedPhones = [];
    try {
      const c = await apiJson(api('/pool/claim'));
      claimedPhones = Array.isArray(c.claimedPhones) ? c.claimedPhones : (c.claimedPhone ? [c.claimedPhone] : []);
      if (claimedPhones.length === 1 && typeof claimedPhones[0] === 'object') claimedPhones = [claimedPhones[0].phone || null].filter(Boolean);
    } catch (e) { /* no claim yet — the count still shows */ }
    poolClaimed = claimedPhones[0] || null;
    const note = $('poolNote');
    if (note) {
      note.textContent = claimedPhones.length
        ? 'You claimed ' + claimedPhones.join(', ') + ' — link ' + (claimedPhones.length > 1 ? 'them' : 'it') + ' on the Connect page.'
        : '';
    }
  } catch (e) { /* pool could not be loaded — count stays as it was, no toast spam */ }
}

// Claim N numbers at once. The server never hands out a number twice —
// a claimed number leaves the available pool for every business.
async function claimPoolMany() {
  if (!has('poolAvailableCount')) return;
  const input = $('poolClaimCount');
  let count = Math.round(Number(input ? input.value : 1));
  if (!Number.isFinite(count) || count < 1) count = 1;
  const btn = $('poolClaimManyBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Getting numbers…'; }
  try {
    const d = await apiJson(api('/pool/claim-many'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count }),
    });
    const claimed = d.claimedPhones || d.claimed || [];
    toast(claimed.length ? 'Got ' + claimed.length + ' number' + (claimed.length === 1 ? '' : 's') + ' — link ' + (claimed.length === 1 ? 'it' : 'them') + ' on the Connect page.' : 'Numbers claimed.');
    loadPool();
    loadClaims();
  } catch (e) { toast(e.message); }
  finally { if (btn) { btn.disabled = false; btn.textContent = 'Get numbers'; } }
}

// --- Claimed numbers (Bulk page Get-numbers area: list + Use + Release) ---
// Every number this business claimed, each with "Use this number"
// (fills the Connect phone input — see useClaimedNumber) and "Release"
// (returns just that number to the pool). This refreshes every 10s
// like the pool count, but it NEVER touches the phone input value —
// the fill-once guard in fillPhoneOnce owns that, once, on first load.
async function loadClaims() {
  if (!has('claimList')) return;
  const el = $('claimList');
  try {
    const c = await apiJson(api('/pool/claim'));
    const claimedPhones = Array.isArray(c.claimedPhones) ? c.claimedPhones : (c.claimedPhone ? [c.claimedPhone] : []);
    poolClaimed = claimedPhones[0] || null;
    // First load only, empty + unfocused input only — never on refresh.
    if (poolClaimed) fillPhoneOnce(poolClaimed);
    if (!claimedPhones.length) {
      el.innerHTML = '<p class="muted empty-note">No claimed numbers yet — use Get numbers above to claim one.</p>';
      return;
    }
    el.innerHTML = claimedPhones.map((phone) => {
      if (!phone) return '';
      return '<div class="pool-row"><b>' + esc(phone) + '</b>' +
        '<button class="small" type="button" onclick="useClaimedNumber(\'' + esc(phone) + '\')">Use this number</button>' +
        '<button class="small danger" type="button" onclick="releasePoolNumber(\'' + esc(phone) + '\')">Release</button></div>';
    }).join('');
  } catch (e) { /* claims could not be loaded — list stays as it was, no toast spam */ }
}

// "Use this number": the ONLY tap that fills the phone input from a
// claim. Filling the input fires no input event, so clear a limit note
// left over from a different number by hand.
function useClaimedNumber(phone) {
  if (!phone) return;
  // On the Connect page, fill the phone input directly. From anywhere
  // else (the Bulk page, where the claims live now), save the number
  // and go to Connect — Connect fills it once on load, then clears
  // the key, so a later visit never refills it.
  if (has('phone')) {
    $('phone').value = phone;
    const n = $('pairingLimitNote');
    if (n && !n.hidden && n.dataset.phone && n.dataset.phone !== phone) hideLimitNote();
    $('phone').focus();
    toast('Number filled — tap "Get pairing code" to link it.');
    return;
  }
  localStorage.setItem('musa-use-number', phone);
  location.href = '/connect.html';
}

// Release ONE of this business's own claimed numbers. The server
// refuses a number claimed by another business, and a number that is
// live-linked right now (disconnect it first, then release it).
// Disconnecting never auto-releases — the claim stays until the user
// taps Release here. After a release the phone input is left exactly
// as the user left it: nothing refills the old number.
async function releasePoolNumber(phone) {
  if (!has('claimList')) return;
  if (!confirm('Release ' + phone + ' back to the pool? You can claim a number again afterwards.')) return;
  try {
    await apiJson(api('/pool/claim/release'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone }),
    });
    toast('Number released — it is back in the pool.');
    loadClaims();
  } catch (e) { toast(e.message); }
}

async function refreshStatus() {
  try {
    const d = await apiJson(api('/status'));
    const biz = d.business || {};
    // LINKED means ANY account is linked — never the primary only.
    const accounts = Array.isArray(d.accounts) ? d.accounts : (Array.isArray(d.linkedNumbers) ? d.linkedNumbers : []);
    const linkedPhones = accounts.filter((a) => a && a.linked === true).map((a) => a.phone).filter(Boolean);
    const linked = linkedPhones.length > 0 || d.linked === true;
    // A restoring socket is honestly "connecting", not "not linked" — the
    // server auto-reconnects it after a restart, which takes seconds.
    const connecting = !linked && (d.whatsappStatus === 'connecting' || d.whatsappStatus === 'disconnected');
    if (has('statusBadge')) {
      const badge = $('statusBadge');
      // P1 UI clarity: no bullet text prefix — the badge already shows
      // its dot from .badge::before in style.css; the text character
      // was a second, misaligned dot.
      badge.textContent = linked ? 'LINKED' : (d.whatsappStatus === 'waiting-pairing' ? 'WAITING — enter the code' : (connecting ? 'CONNECTING…' : 'NOT LINKED'));
      badge.className = 'badge ' + (linked ? 'linked' : (d.whatsappStatus === 'waiting-pairing' || connecting ? 'waiting' : 'not-linked'));
    }
    if (has('statusDetail')) {
      $('statusDetail').textContent = linked
        ? (linkedPhones.length ? 'Linked: ' + linkedPhones.join(', ') : `WhatsApp is linked${biz.linkedAt ? ' — ' + new Date(biz.linkedAt).toLocaleString() : ''}.`)
        : 'WhatsApp is not linked yet.';
    }
    // --- Linked numbers list (Connect page): EVERY linked account,
    // each with its own live status and its own Disconnect button.
    // Rendered on every status refresh — it never touches the phone
    // input, only the list.
    if (has('linkedList')) {
      const list = Array.isArray(d.linkedNumbers) ? d.linkedNumbers : (Array.isArray(d.accounts) ? d.accounts : []);
      const el = $('linkedList');
      if (has('linkedHeading')) $('linkedHeading').textContent = 'Linked devices (' + list.length + ')';
      if (!list.length) {
        el.innerHTML = '<p class="muted empty-note">No numbers linked yet — link one below.</p>';
      } else {
        el.innerHTML = list.map((a) => {
          const phone = (a && a.phone) || '';
          if (!phone) return '';
          const isLinked = a.linked === true;
          const status = isLinked ? 'LINKED'
            : (a.whatsappStatus === 'waiting-pairing' ? 'WAITING'
            : String(a.whatsappStatus || 'not-linked').toUpperCase());
          return '<div class="pool-row"><b>' + esc(phone) + '</b>' +
            '<span class="badge ' + (isLinked ? 'linked' : 'not-linked') + '">' + esc(status) + '</span>' +
            (isLinked ? '<button class="small danger" type="button" onclick="disconnectNumber(\'' + esc(phone) + '\')">Disconnect</button>' : '') +
            // Permanent remove (2026-12-10, Part 2): every listed account
            // gets one — the list only ever holds stored-linked accounts,
            // so a Remove here always means a real logout. A stored-linked
            // account with a dead socket shows no Disconnect button, but
            // still gets Remove: that is how a dead stored link is cleared.
            '<button class="small danger" type="button" onclick="removeAccountNumber(\'' + esc(phone) + '\')">Remove</button>' +
            '</div>';
        }).join('');
      }
    }
    if (linked) stopCountdown();
    // --- Home stats + setup steps (only when those ids exist; every refresh) ---
    // Stats are live: leads count, media count, prompt Set / Not set. A setup
    // step gets class "done" (green check + strikethrough) once it is done.
    // Messages Sent = real bot replies in the recent activity window
    // (status.totals.replies) + real campaign messages reached
    // (status.campaigns.reached, stored). There is NO server-uptime
    // source, so the 4th card is the live Bot Status (Active/Offline)
    // from this same status response — never an invented percentage.
    if (has('leadsCount') || has('mediaCount') || has('promptState') || has('setupStep1') || has('homeStatusTitle') || has('messagesSentCount') || has('botStatusValue')) {
      const mediaLen = (biz.media || []).length;
      const promptSet = !!(biz.prompt && biz.prompt.trim());
      if (has('mediaCount')) countUp('mediaCount', mediaLen);
      if (has('messagesSentCount')) countUp('messagesSentCount', (d.totals && d.totals.replies ? d.totals.replies : 0) + (d.campaigns && d.campaigns.reached ? d.campaigns.reached : 0));
      if (has('botStatusValue')) $('botStatusValue').textContent = linked ? 'Active' : 'Offline';
      if (has('botStatusState')) $('botStatusState').textContent = linked ? 'Active' : 'Offline';
      if (has('botStatusDetail')) $('botStatusDetail').textContent = linked ? 'Your Bot is Active — ready to respond to customers.' : 'Your bot is offline — link WhatsApp on the Connect page to start replying.';
      if (has('homeLiveDot')) {
        $('homeLiveDot').classList.toggle('off', !linked);
        if (has('homeLiveDotText')) $('homeLiveDotText').textContent = linked ? 'Connected Successfully!' : 'Not Connected';
      }
      if (has('homeDeviceLine')) $('homeDeviceLine').textContent = linkedPhones.length ? 'Linked: ' + linkedPhones.join(', ') : '';
      if (has('promptState')) $('promptState').textContent = promptSet ? 'Set' : 'Not set';
      if (has('setupStep1')) $('setupStep1').classList.toggle('done', linked);
      if (has('setupStep2')) $('setupStep2').classList.toggle('done', promptSet);
      if (has('setupStep3')) $('setupStep3').classList.toggle('done', mediaLen > 0);
      if (has('homeStatusTitle')) $('homeStatusTitle').textContent = linked ? 'WhatsApp is linked' : (d.whatsappStatus === 'waiting-pairing' ? 'Waiting — enter the code' : (connecting ? 'Connecting to WhatsApp…' : 'WhatsApp is not linked yet'));
      if (has('homeStatusText')) $('homeStatusText').textContent = linked ? 'Your bot is replying to customers automatically.' : 'WhatsApp is not linked yet.';
      if (has('welcomeStatus')) $('welcomeStatus').textContent = linked ? 'WhatsApp Status: Connected' : 'WhatsApp is not linked yet.';
      if (has('leadsCount')) {
        apiJson(api('/leads')).then((ld) => { if (has('leadsCount')) countUp('leadsCount', (ld.leads || []).length); }).catch(() => {});
      }
    }
    // Fill the form from saved settings ONLY on first load — never overwrite
    // what the user is typing during auto-refresh. The phone goes
    // through fillPhoneOnce: once, empty + unfocused input only.
    if (!loadedOnce) {
      loadedOnce = true;
      if (has('name') && biz.name) $('name').value = biz.name;
      // A claimed pool number wins over the saved phone — never
      // overwrite it with an older saved number on first load.
      if (has('phone') && biz.phone && !poolClaimed) fillPhoneOnce(biz.phone);
      if (has('prompt') && biz.prompt) { $('prompt').value = biz.prompt; updatePromptCount(); if (has('savedPrompt')) { $('savedPrompt').textContent = biz.prompt; $('savedPromptWrap').style.display = ''; } }
      if (has('mediaList') && biz.media) renderMedia(biz.media);
      if (has('leads')) loadLeads();
    }
  } catch (e) { if (!loadedOnce) toast('Status could not be loaded: ' + e.message); }
}

async function disconnectNumber(phone) {
  if (!phone) return;
  if (!confirm('Disconnect ' + phone + '? The bot will stop replying from this number. Other linked numbers keep working.')) return;
  try {
    await apiJson(api('/disconnect'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone }) });
    stopCountdown(); if (has('pairingCode')) $('pairingCode').textContent = '— — — —';
    toast('Number disconnected.');
    // The claim is NOT auto-released on disconnect — the user releases
    // it explicitly with the Release button next to the claim.
    refreshStatus(); loadClaims();
  } catch (e) { toast('Disconnect failed: ' + e.message); }
}

// Permanent remove (2026-12-10, Part 2): logs the number out for good,
// wipes its saved login and deletes it from the list — unlike
// Disconnect, which is temporary and keeps the entry. The number can
// be linked again later with a fresh pairing code. Removing also
// auto-releases the number's pool claim, so the claim list refreshes
// too (loadClaims).
async function removeAccountNumber(phone) {
  if (!phone) return;
  if (!confirm('Remove ' + phone + ' permanently? This logs the number out, wipes its saved login and removes it from this list. You can link the number again later with a fresh pairing code.')) return;
  try {
    await apiJson(api('/accounts/' + encodeURIComponent(phone) + '/remove'), { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    stopCountdown(); if (has('pairingCode')) $('pairingCode').textContent = '— — — —';
    toast('Number removed.');
    refreshStatus(); loadClaims();
  } catch (e) { toast('Remove failed: ' + e.message); }
}

// --- Business Prompt / Plan ---
// Live character counter under the prompt textarea: "<N> / 8000 characters..."
function updatePromptCount() {
  if (!has('promptCount') || !has('prompt')) return;
  const len = $('prompt').value.length;
  $('promptCount').textContent = len + ' / 8000';
}
async function savePrompt() {
  try {
    const d = await apiJson(api('/settings'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: has('name') ? $('name').value : undefined, prompt: $('prompt').value }) });
    if (has('savedPrompt')) { $('savedPrompt').textContent = d.business.prompt || '(empty)'; $('savedPromptWrap').style.display = ''; }
    toast('Prompt saved.');
  } catch (e) { toast('Save failed: ' + e.message); }
}

// --- Settings page (2026-12-11): business name, reply delay, bulk
// gap and alert WhatsApp number — loaded from /status, saved to
// /settings. Guarded by has('settingsName'), so it only runs on the
// Settings page.
function fillDelayFields(seconds, valueId, unitId) {
  const input = $(valueId), unit = $(unitId);
  if (!input || !unit) return;
  const v = (typeof seconds === 'number' && Number.isFinite(seconds)) ? Math.min(600, Math.max(0, Math.round(seconds))) : 0;
  if (v >= 60 && v % 60 === 0) { unit.value = 'minutes'; input.value = String(v / 60); }
  else { unit.value = 'seconds'; input.value = String(v); }
}
function readDelayFields(valueId, unitId, min, max) {
  const input = $(valueId), unit = $(unitId);
  let seconds = Math.round(Number(input ? input.value : ''));
  if (!Number.isFinite(seconds)) seconds = 0;
  if (unit && unit.value === 'minutes') seconds *= 60;
  return Math.min(max, Math.max(min, seconds));
}
async function loadSettings() {
  if (!has('settingsName')) return;
  try {
    const d = await apiJson(api('/status'));
    const b = d.business || {};
    $('settingsName').value = b.name || '';
    fillDelayFields(b.replyDelaySeconds, 'settingsReplyDelayValue', 'settingsReplyDelayUnit');
    // Bulk gap: empty = default 8–15s pacing (null on the server).
    const gap = b.bulkGapSeconds;
    const gv = $('settingsBulkGapValue'), gu = $('settingsBulkGapUnit');
    if (gv && gu) {
      if (typeof gap === 'number' && gap > 0) {
        if (gap >= 60 && gap % 60 === 0) { gu.value = 'minutes'; gv.value = String(gap / 60); }
        else { gu.value = 'seconds'; gv.value = String(gap); }
      } else { gu.value = 'seconds'; gv.value = ''; }
    }
    // Bulk safety: daily cap / rest after / rest seconds, with the
    // server defaults (50 / 10 / 90) when the business has none yet.
    const capEl = $('settingsBulkDailyCap');
    if (capEl) capEl.value = String(typeof b.bulkDailyCap === 'number' ? b.bulkDailyCap : 50);
    const restAfterEl = $('settingsBulkRestAfter');
    if (restAfterEl) restAfterEl.value = String(typeof b.bulkRestAfter === 'number' ? b.bulkRestAfter : 10);
    const restSecsEl = $('settingsBulkRestSeconds');
    if (restSecsEl) restSecsEl.value = String(typeof b.bulkRestSeconds === 'number' ? b.bulkRestSeconds : 90);
    if (has('settingsLeadWhatsapp')) $('settingsLeadWhatsapp').value = b.leadWhatsapp || '';
    // Channel invite message (2026-12-12): the text sent with the
    // channel links after a new customer's first reply.
    if (has('settingsChannelInviteMessage')) $('settingsChannelInviteMessage').value = b.channelInviteMessage || '';
    renderDoNotReply(b.doNotReply);
  } catch (e) { /* settings could not be loaded — fields stay blank */ }
}
async function saveSettings() {
  if (!has('settingsName')) return;
  const btn = $('settingsSaveBtn');
  const status = $('settingsSaveStatus');
  // Bulk gap: empty keeps the default pacing; a number is clamped 5s–60min.
  const gapRaw = ($('settingsBulkGapValue').value || '').trim();
  let bulkGapSeconds = null;
  if (gapRaw !== '') {
    let g = Math.round(Number(gapRaw));
    if (Number.isFinite(g)) {
      if ($('settingsBulkGapUnit').value === 'minutes') g *= 60;
      bulkGapSeconds = Math.min(3600, Math.max(5, g));
    }
  }
  // Bulk safety: daily cap 0–500 (0 = no cap), rest after 0–100
  // (0 = no rest), rest seconds 30–600. Empty falls back to the
  // server defaults (50 / 10 / 90).
  const clampNum = (id, min, max, fallback) => {
    const el = $(id);
    if (!el) return fallback;
    const raw = String(el.value || '').trim();
    if (raw === '') return fallback;
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  const bulkDailyCap = clampNum('settingsBulkDailyCap', 0, 500, 50);
  const bulkRestAfter = clampNum('settingsBulkRestAfter', 0, 100, 10);
  const bulkRestSeconds = clampNum('settingsBulkRestSeconds', 30, 600, 90);
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    await apiJson(api('/settings'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: $('settingsName').value,
        replyDelaySeconds: readDelayFields('settingsReplyDelayValue', 'settingsReplyDelayUnit', 0, 600),
        bulkGapSeconds,
        bulkDailyCap,
        bulkRestAfter,
        bulkRestSeconds,
        leadWhatsapp: $('settingsLeadWhatsapp').value,
        channelInviteMessage: has('settingsChannelInviteMessage') ? $('settingsChannelInviteMessage').value : undefined,
      }),
    });
    if (status) status.textContent = 'Saved.';
    toast('Settings saved.');
  } catch (e) {
    if (status) status.textContent = 'Could not save: ' + e.message;
    toast('Save failed: ' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Save settings'; }
  }
}

// --- Do not reply (Settings, global list) -----------------------------
// ONE shared list for the whole business (2026-12-11, Zaib): once a
// number is on it, no linked account replies to it, whichever number
// the message arrives on. Add/remove saves the whole list at once to
// /do-not-reply. Digits only, client-side.
let doNotReplyList = []; // [digits, ...]
function renderDoNotReply(list) {
  doNotReplyList = (Array.isArray(list) ? list : []).map((x) => String(x).replace(/\D/g, '')).filter(Boolean);
  const wrap = $('doNotReplyList');
  if (!wrap) return;
  // Wire the add controls once: they live in settings.html, outside
  // this container, so re-rendering the list never rebinds them.
  const btn = $('doNotReplyAddBtn');
  if (btn && !btn.dataset.dnrBound) {
    btn.dataset.dnrBound = '1';
    btn.addEventListener('click', dnrAdd);
    const input = $('doNotReplyAddInput');
    if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); dnrAdd(); } });
  }
  if (!doNotReplyList.length) {
    wrap.innerHTML = '<p class="muted">No numbers listed — the bot replies to everyone.</p>';
    return;
  }
  wrap.innerHTML = '<ul>' + doNotReplyList.map((n, i) => '<li>' + esc(n) + ' <button class="small secondary" type="button" onclick="dnrRemove(' + i + ')">Remove</button></li>').join('') + '</ul>';
}
function dnrAdd() {
  const input = $('doNotReplyAddInput');
  const digits = input ? String(input.value || '').replace(/\D/g, '') : '';
  if (!digits) { toast('Enter a phone number or LID first.'); return; }
  if (doNotReplyList.includes(digits)) { toast('That number is already listed.'); return; }
  doNotReplyList.push(digits);
  if (input) input.value = '';
  renderDoNotReply(doNotReplyList);
  saveDoNotReply();
}
function dnrRemove(idx) {
  doNotReplyList.splice(idx, 1);
  renderDoNotReply(doNotReplyList);
  saveDoNotReply();
}
async function saveDoNotReply() {
  try {
    const d = await apiJson(api('/do-not-reply'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ numbers: doNotReplyList }),
    });
    if (Array.isArray(d.doNotReply)) doNotReplyList = d.doNotReply.map((x) => String(x).replace(/\D/g, '')).filter(Boolean);
    renderDoNotReply(doNotReplyList);
    toast('Do-not-reply list saved.');
  } catch (e) { toast('Could not save: ' + e.message); }
}

// --- Clients (Campaigns v2) ------------------------------------------------
// Clients are saved automatically when a campaign sends (when "Save
// numbers as Clients" is on). Newest first; honest empty state.
async function loadClients() {
  if (!has('clientsList')) return;
  const el = $('clientsList');
  try {
    const d = await apiJson(api('/clients'));
    const list = Array.isArray(d.clients) ? d.clients.slice() : [];
    // Newest first by sent time (server order is kept when no time).
    list.sort((a, b) => String(b.sentAt || '') < String(a.sentAt || '') ? -1 : String(b.sentAt || '') > String(a.sentAt || '') ? 1 : 0);
    if (!list.length) {
      el.innerHTML = '<p class="muted empty-note">No clients yet — clients are saved automatically when a campaign sends.</p>';
      return;
    }
    el.innerHTML = list.map((c) => '<div class="lead"><p><b>' + esc(c.name || '(no name)') + '</b> — ' + esc(c.phone || '')
      + (c.campaignName ? ' <span class="badge new">' + esc(c.campaignName) + '</span>' : '') + '</p>'
      + (c.message ? '<p class="msg-preview">' + esc(c.message) + '</p>' : '')
      + '<p class="meta">' + esc(c.sentAt || '') + '</p></div>').join('');
  } catch (e) { /* clients could not be loaded — empty state stays */ }
}

// --- Media ---
// Kind filter (2026-11-21, Zaib — reference design Photo / Video / Voice).
let mediaFilter = 'all';
let lastMediaList = [];
function setMediaFilter(kind) {
  mediaFilter = kind;
  document.querySelectorAll('.seg-tabs button').forEach((b) => {
    b.classList.toggle('active', b.id === 'mediaFilter' + kind[0].toUpperCase() + kind.slice(1));
  });
  const f = $('mediaFile');
  if (f) f.accept = kind === 'all' ? 'image/*,video/*,audio/*' : kind + '/*';
  renderMedia(lastMediaList);
}
async function loadMedia() {
  if (!has('mediaList')) return;
  try {
    const d = await apiJson(api('/media'));
    lastMediaList = d.media || [];
    renderMedia(lastMediaList);
  } catch (e) { /* Business ID not entered yet — list stays empty */ }
}
function renderMedia(list) {
  const el = $('mediaList');
  if (!el) return;
  const shown = mediaFilter === 'all' ? list : list.filter((m) => m.kind === mediaFilter);
  if (!shown.length) { el.innerHTML = '<p class="muted empty-note">No media yet.</p>'; return; }
  el.innerHTML = shown.map((m) => {
    const preview = m.kind === 'image' ? `<img src="${esc(m.url)}" alt="">`
      : m.kind === 'video' ? `<video src="${esc(m.url)}" controls></video>`
      : `<audio src="${esc(m.url)}" controls></audio>`;
    return `<div class="media-item"><b>${esc(m.originalName)}</b> <span class="badge new">${esc(m.kind)}</span>
      <span class="badge ${m.purpose === 'customer' ? 'linked' : 'waiting'}">${m.purpose === 'customer' ? 'Customer file' : 'Brain knowledge'}</span>
      ${preview}
      ${m.caption ? `<p>Caption: ${esc(m.caption)}</p>` : ''}
      ${m.ownerNote ? `<p>For: ${esc(m.ownerNote)}</p>` : ''}
      <p class="muted">Send this when the customer asks about: <b>${esc(m.useFor || '—')}</b></p>
      ${m.description ? `<p class="muted">AI saw: ${esc(m.description)}</p>` : ''}
      <button class="small secondary" onclick="describeMedia('${esc(m.id)}')">Describe</button>
      ${m.purpose === 'customer'
        ? `<button class="small secondary" onclick="setMediaPurpose('${esc(m.id)}', 'knowledge')">Make knowledge-only</button>`
        : `<button class="small secondary" onclick="setMediaPurpose('${esc(m.id)}', 'customer')">Make customer file</button>`}
      <button class="small danger" onclick="deleteMedia('${esc(m.id)}')">Delete</button></div>`;
  }).join('');
}
// Ask the brain to analyse one uploaded file (Gemini vision). Without
// an AI key the server says so honestly — nothing is faked.
async function describeMedia(id) {
  toast('Analyzing this file…');
  try {
    const d = await apiJson(api('/media/' + encodeURIComponent(id) + '/describe'), { method: 'POST' });
    toast('Brain: ' + (d.description || '').slice(0, 120));
    loadMedia();
  } catch (e) { toast('Describe failed: ' + e.message); }
}
async function setMediaPurpose(id, purpose) {
  try {
    await apiJson(api('/media/' + encodeURIComponent(id) + '/purpose'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose }),
    });
    toast(purpose === 'customer' ? 'This file can now be sent to customers when it fits.' : 'This file is brain knowledge only now — it will never be sent to a customer.');
    loadMedia();
  } catch (e) { toast('Could not change purpose: ' + e.message); }
}
async function uploadMedia() {
  const f = $('mediaFile').files[0];
  if (!f) { toast('Please choose a file first.'); return; }
  const fd = new FormData(); fd.append('file', f);
  fd.append('caption', $('mediaCaption').value); fd.append('useFor', $('mediaUseFor').value);
  // "Kis ke liye hai" — the owner's own words about the file, stored
  // on the media item and used by describe + the brain's knowledge.
  fd.append('ownerNote', $('mediaOwnerNote').value);
  // Purpose: knowledge (default, brain-only) or customer (sendable).
  const purposeEl = $('mediaPurpose');
  fd.append('purpose', purposeEl && purposeEl.value === 'customer' ? 'customer' : 'knowledge');
  try {
    const d = await apiJson(api('/media'), { method: 'POST', body: fd });
    toast('Uploaded: ' + (d.media.originalName || ''));
    $('mediaFile').value = ''; $('mediaCaption').value = ''; $('mediaUseFor').value = ''; $('mediaOwnerNote').value = '';
    loadMedia();
  } catch (e) { toast('Upload failed: ' + e.message); }
}
async function deleteMedia(id) {
  try {
    await apiJson(api('/media/' + encodeURIComponent(id)), { method: 'DELETE' });
    toast('Media deleted.'); loadMedia();
  } catch (e) { toast('Delete failed: ' + e.message); }
}

// Add a lead manually — blank fields, real data only. No dummy defaults.
async function sendTestLead() {
  const customerName = $('testName').value.trim();
  const customerNumber = $('testNumber').value.trim();
  const wants = $('testWants').value.trim();
  if (!customerName || !customerNumber || !wants) { toast('For a lead, please enter a name, a number and what they want — all three.'); return; }
  const body = { customerName, customerNumber, address: $('testAddress').value.trim(), wants, source: 'dashboard-manual' };
  try {
    await apiJson(api('/leads'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    toast('Lead saved — see it on the Leads page.');
    $('testName').value = ''; $('testNumber').value = ''; $('testAddress').value = ''; $('testWants').value = '';
    loadLeads();
  } catch (e) { toast('Lead could not be created: ' + e.message); }
}

// --- Leads ---
async function loadLeads() {
  if (!has('leads')) return;
  try {
    const d = await apiJson(api('/leads'));
    const el = $('leads');
    const list = d.leads || [];
    if (has('leadsTotalCount')) $('leadsTotalCount').textContent = String(list.length);
    if (!list.length) { el.innerHTML = '<p class="muted empty-note">No leads yet.</p>'; return; }
    el.innerHTML = list.map((l) => {
      const log = (l.forwardLog || []).map((x) => `${x.channel}: ${x.ok ? 'sent' : x.skipped ? 'skipped — ' + (x.reason || '') : 'failed — ' + (x.error || '')}`).join(' | ');
      // The number shown is the REAL phone only. A LID (numberIsLid)
      // is never a phone number — it shows as "number not known"
      // until the real number is added with "Add number".
      const num = String(l.customerNumber || '').trim();
      const isRealPhone = /^\+/.test(num) || (num !== '' && l.numberIsLid !== true);
      const numberHtml = isRealPhone ? esc(num) : '<span class="muted">number not known</span>';
      const needsNumber = l.numberIsLid === true && !isRealPhone;
      return `<div class="lead">
        <p><b>${esc(l.customerName || '(no name given)')}</b> — ${numberHtml}
        <span class="badge ${l.status === 'confirmed' ? 'confirmed' : 'new'}">${esc((l.status || 'new').toUpperCase())}</span></p>
        <p>Wants: ${esc(l.wants || '')}</p>
        ${l.email ? `<p>Email: ${esc(l.email)}</p>` : ''}
        <p>Address: ${esc(l.address || '(not given)')}</p>
        <p class="meta">${esc(l.createdAt || '')} · WhatsApp: ${l.forwardedWhatsapp ? 'sent' : 'not sent'}</p>
        ${log ? `<p class="meta">${esc(log)}</p>` : ''}
        ${needsNumber ? `<button class="small secondary" onclick="addLeadPhone('${esc(l.id)}', '${esc(l.rawJid || '')}')">Add number</button>` : ''}
      </div>`;
    }).join('');
    filterLeadList();
  } catch (e) { /* Business ID not entered yet — list stays empty */ }
}
// Search box on the Leads page (2026-11-21, Zaib — reference design):
// filters the rendered cards by name, number, want or address.
function filterLeadList() {
  const q = (has('leadSearch') ? $('leadSearch').value : '').trim().toLowerCase();
  document.querySelectorAll('#leads .lead').forEach((el) => {
    el.style.display = !q || el.textContent.toLowerCase().includes(q) ? '' : 'none';
  });
}
// Map a LID lead to its real phone number: ask for the number, POST
// it to /lid-phone, then reload the leads. The lid comes from the
// lead's rawJid (digits only — never shown as a phone number).
async function addLeadPhone(leadId, rawJid) {
  const phone = (prompt('Enter the customer\'s real WhatsApp number (with country code):') || '').trim();
  if (!phone) return;
  const lid = String(rawJid || '').replace(/\D/g, '');
  if (!lid) { toast('Could not find this lead\'s ID — please try again.'); return; }
  try {
    await apiJson(api('/lid-phone'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lid, phone }),
    });
    toast('Number saved for this lead.');
    loadLeads();
  } catch (e) { toast('Could not save the number: ' + e.message); }
}

function startAutoRefresh() {
  if (statusTimer) clearInterval(statusTimer);
  // Live status: every 15s.
  statusTimer = setInterval(() => { refreshStatus(); }, 15000);
  // Pool list (Bulk page) / claimed list (Connect page): every 10s,
  // alongside the status timer. The refresh re-renders the LIST only —
  // it must never touch the phone input value after the first fill.
  if (poolTimer) clearInterval(poolTimer);
  poolTimer = null;
  if (has('poolAvailableCount')) poolTimer = setInterval(() => { loadPool(); }, 10000);
  else if (has('claimList')) poolTimer = setInterval(() => { loadClaims(); }, 10000);
}

// --- Page init: Business ID carries across pages, no login ---
document.addEventListener('DOMContentLoaded', () => {
  // Brand mark (2026-11-22, Zaib): the Brain character next to the
  // brand name in the top bar, on every page — the reference design
  // has the character as the brand mark.
  const brand = document.querySelector('.brand-name');
  if (brand && !brand.querySelector('.brand-logo')) {
    const img = document.createElement('img');
    img.src = '/brain-character.png'; img.alt = ''; img.className = 'brand-logo';
    brand.prepend(img);
  }
  // Burger drawer wiring (UI v3) — closes on item tap, outside tap, or X.
  const burger = $('burgerBtn');
  if (burger) burger.addEventListener('click', toggleDrawer);
  const dClose = $('drawerClose');
  if (dClose) dClose.addEventListener('click', closeDrawer);
  const dOverlay = $('drawerOverlay');
  if (dOverlay) dOverlay.addEventListener('click', closeDrawer);
  document.querySelectorAll('.drawer-nav a').forEach((a) => a.addEventListener('click', closeDrawer));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });
  // Ripple on every tap.
  document.addEventListener('pointerdown', addRipple);
  // A ?business= link (e.g. from the Admin panel) selects that business.
  const params = new URLSearchParams(location.search);
  const fromUrl = params.get('business');
  if (fromUrl) localStorage.setItem('musa-business-id', fromUrl);
  // "Use this number" from the Bulk page: fill the Connect phone input
  // once, then clear the key so a later visit never refills it.
  const useNum = localStorage.getItem('musa-use-number');
  if (useNum) { localStorage.removeItem('musa-use-number'); fillPhoneOnce(useNum); }
  // Typing a different phone clears that number's limit note instantly.
  const ph = $('phone');
  if (ph) ph.addEventListener('input', () => {
    const n = $('pairingLimitNote');
    if (n && !n.hidden && n.dataset.phone && ph.value.trim() !== n.dataset.phone) hideLimitNote();
  });
  // Prompt character counter: live on input, and once on page load.
  if (has('prompt')) {
    $('prompt').addEventListener('input', updatePromptCount);
    updatePromptCount();
  }
  // Home: Refresh button re-checks status + activity on tap.
  const hr = $('homeRefreshBtn');
  if (hr) hr.addEventListener('click', () => { refreshStatus(); loadRecentActivity(); });
  if (has('recentActivityList')) loadRecentActivity();
  if (has('claimList')) loadClaims();
  refreshStatus();
  if (has('poolAvailableCount')) loadPool();
  if (has('mediaList')) loadMedia();
  if (has('leads')) loadLeads();
  if (has('settingsName')) loadSettings();
  if (has('clientsList')) loadClients();
  startAutoRefresh();
});
