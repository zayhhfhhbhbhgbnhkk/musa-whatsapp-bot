// Board-leads import (Campaigns v2, 2026-12-11) — read-only bridge to the
// Musa leads board (zayhhfhhbhbhgbnhkk/musa-leads-board, GitHub Pages).
// The board is NEVER edited from here. Its data file is
// { updated, leads: [{ id, name, place, country, status, type, phone,
//   wa, round, channel }] } and the per-lead message lives ONLY in the
// `wa` field: a wa.me/<digits>?text=<URL-encoded pitch> URL.
// Verified 11 Dec: the live board does NOT serve leads.json (404 on
// GitHub Pages and on raw.githubusercontent.com) — the deployed page
// embeds the data inline as `var LEADS = [...]`, so the fetch tries
// JSON first and falls back to parsing the embedded array.
'use strict';

const RAW_GITHUB_URL = 'https://raw.githubusercontent.com/zayhhfhhbhbhgbnhkk/musa-leads-board/main/leads.json';
const PAGES_JSON_URL = 'https://zayhhfhhbhbhgbnhkk.github.io/musa-leads-board/leads.json';
const PAGES_URL = 'https://zayhhfhhbhbhgbnhkk.github.io/musa-leads-board/';

// Decode the per-lead message out of a board wa.me URL: the `text`
// query param, URL-decoded ('+' decodes as a space via URLSearchParams).
// Returns '' when the URL has no usable text param.
function extractMessageFromWa(wa) {
  if (!wa || typeof wa !== 'string') return '';
  try {
    const u = new URL(wa);
    const text = u.searchParams.get('text');
    return text ? String(text) : '';
  } catch (_) {
    return '';
  }
}

// Normalize a board phone to digits only (no '+' prefix), or '' when
// it has too few digits to be a real number.
function normalizeBoardPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 7 ? digits : '';
}

// Parse board data (the parsed leads.json object {updated, leads:[...]}
// or a bare array of lead objects) into importable WhatsApp leads.
// Only entries with a usable phone AND a non-empty message AND
// (channel 'whatsapp' OR no channel but a wa link) are included.
// Returns { leads, skipped, errors } — errors capped at 10, one short
// reason string per skipped entry.
function parseBoardLeads(data) {
  const out = { leads: [], skipped: 0, errors: [] };
  const pushError = (reason) => {
    out.skipped += 1;
    if (out.errors.length < 10) out.errors.push(reason);
  };
  let entries = null;
  if (Array.isArray(data)) entries = data;
  else if (data && Array.isArray(data.leads)) entries = data.leads;
  else {
    out.errors.push('Board data has no leads list');
    return out;
  }
  const seenPhones = new Set();
  for (const entry of entries) {
    const e = entry || {};
    const channel = e.channel === undefined || e.channel === null ? null : String(e.channel);
    const hasWa = typeof e.wa === 'string' && e.wa.length > 0;
    if (channel !== null && channel !== 'whatsapp') {
      pushError(`Lead ${e.id ?? '?'} skipped: channel '${channel}' is not whatsapp`);
      continue;
    }
    if (channel === null && !hasWa) {
      pushError(`Lead ${e.id ?? '?'} skipped: no channel and no WhatsApp link`);
      continue;
    }
    const phone = normalizeBoardPhone(e.phone);
    if (!phone) {
      pushError(`Lead ${e.id ?? '?'} skipped: no usable phone number`);
      continue;
    }
    const message = extractMessageFromWa(e.wa);
    if (!message) {
      pushError(`Lead ${e.id ?? '?'} skipped: no message in WhatsApp link`);
      continue;
    }
    if (seenPhones.has(phone)) {
      pushError(`Lead ${e.id ?? '?'} skipped: duplicate phone ${phone}`);
      continue;
    }
    seenPhones.add(phone);
    out.leads.push({
      boardId: e.id === undefined || e.id === null ? null : e.id,
      name: String(e.name || ''),
      phone,
      message,
      country: String(e.country || ''),
      place: String(e.place || ''),
      type: String(e.type || ''),
      status: String(e.status || ''),
      channel: channel === null ? 'whatsapp' : channel,
    });
  }
  return out;
}

// Extract the JSON array assigned to `var LEADS = [...]` (also accepts
// let/const) from a page's HTML. Bracket-balanced scan that understands
// strings and escapes, so brackets inside message strings do not end
// the scan early. Returns the parsed array, or null when not found.
function extractEmbeddedLeads(html) {
  const src = String(html || '');
  const m = /(?:var|let|const)\s+LEADS\s*=\s*\[/.exec(src);
  if (!m) return null;
  let i = m.index + m[0].length - 1; // at the opening '['
  let depth = 0;
  let inString = null;
  let escaped = false;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inString = ch; continue; }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(src.slice(m.index + m[0].length - 1, i + 1));
          return Array.isArray(parsed) ? parsed : null;
        } catch (_) {
          return null;
        }
      }
    }
  }
  return null;
}

// Fetch with a 15s timeout (AbortController).
async function fetchWithTimeout(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Fetch the board's leads, trying in order: raw GitHub leads.json,
// GitHub Pages leads.json, then the deployed page's embedded LEADS
// array. Returns { ...parseBoardLeads result, source } where source is
// 'raw-github' | 'github-pages-json' | 'github-pages-embedded'.
// Throws naming every attempted source when all three fail.
async function fetchBoardLeads() {
  const failures = [];
  // 1 + 2 — the JSON file, two hosts.
  for (const [url, source] of [[RAW_GITHUB_URL, 'raw-github'], [PAGES_JSON_URL, 'github-pages-json']]) {
    try {
      const res = await fetchWithTimeout(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { ...parseBoardLeads(data), source };
    } catch (e) {
      failures.push(`${source}: ${(e && e.message) || e}`);
    }
  }
  // 3 — the deployed page embeds the leads inline.
  try {
    const res = await fetchWithTimeout(PAGES_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const embedded = extractEmbeddedLeads(html);
    if (!embedded) throw new Error('no embedded LEADS array found in the page');
    return { ...parseBoardLeads(embedded), source: 'github-pages-embedded' };
  } catch (e) {
    failures.push(`github-pages-embedded: ${(e && e.message) || e}`);
  }
  throw new Error('Could not load board leads — ' + failures.join('; '));
}

module.exports = { parseBoardLeads, extractMessageFromWa, fetchBoardLeads };
