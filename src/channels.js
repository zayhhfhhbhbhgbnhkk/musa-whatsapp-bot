// WhatsApp channels (2026-12-12, Worker C): the bot's OWN number follows
// the business's WhatsApp channels, and new customers get the channel
// links once, after their first reply.
//
// What the bot CAN do: follow a channel from its own linked number —
// Baileys 6.7.24 (verified in the installed lib):
//   sock.newsletterMetadata(type: 'invite' | 'jid', key: string)
//     -> Promise<NewsletterMetadata | null>, NewsletterMetadata.id is
//     the channel JID.
//   sock.newsletterFollow(jid: string) -> Promise<unknown>
//   sock.newsletterUnfollow(jid: string) -> Promise<unknown>
// A channel link looks like https://whatsapp.com/channel/<invite-code>,
// so: invite code -> newsletterMetadata('invite', code).id -> follow.
//
// What the bot CANNOT do: force another person's account to follow a
// channel — that is impossible — so the link-send path
// (maybeSendChannelInvite) is also required: the customer taps the
// link and follows themselves.
//
// No live message is ever sent from this module on its own: the
// invite goes out only through a sendFn the caller supplies (the
// reply path in src/whatsapp.js). This module never requires
// src/whatsapp.js (that would be a circular import) — the DNR
// normalization below mirrors whatsapp.globalDoNotReply on purpose.
'use strict';

const DEFAULT_CHANNEL_INVITE_MESSAGE = 'Follow our channels for the latest updates:';

// Same canonical-digit rule as the global do-not-reply gate
// (whatsapp.globalDoNotReply / number-pool.normalizePoolPhone):
// a Pakistani local number becomes international form, junk drops out.
function normalizeDigits(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('03')) d = '92' + d.slice(1);
  else if (d.length === 10 && d.startsWith('3')) d = '92' + d;
  if (!d || d.length < 10 || d.length > 15) return '';
  return d;
}

// The global do-not-reply set for a business, as digit strings
// (mirrors whatsapp.globalDoNotReply — kept local to avoid a
// circular require back into src/whatsapp.js).
function doNotReplySet(business) {
  const list = (business && Array.isArray(business.doNotReply)) ? business.doNotReply : [];
  return new Set(list.map(normalizeDigits).filter(Boolean));
}

// Parse a WhatsApp channel link into its invite code, or null.
// Accepts whatsapp.com/channel/<code> and chat.whatsapp.com/channel/<code>
// (with or without scheme / www. / trailing slash / query / fragment).
function parseChannelLink(link) {
  if (!link || typeof link !== 'string') return null;
  const s = link.trim();
  if (!s) return null;
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?(?:chat\.)?whatsapp\.com\/channel\/([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/i);
  return m ? m[1] : null;
}

// Resolve a channel link to its channel JID via a live socket.
// Returns the JID string, or null on any failure (never throws).
async function resolveChannelJid(sock, link) {
  const code = parseChannelLink(link);
  if (!code) return null;
  if (!sock || typeof sock.newsletterMetadata !== 'function') return null;
  try {
    const meta = await sock.newsletterMetadata('invite', code);
    const jid = meta && meta.id ? String(meta.id) : null;
    if (!jid) console.error('Channel resolve returned no id for invite', code);
    return jid;
  } catch (e) {
    console.error('Channel resolve failed for invite', code, (e && e.message) || e);
    return null;
  }
}

// Follow one channel JID with a live socket.
// { ok: true } on success; { ok: false, reason } otherwise.
// reason 'no-follow-api' when the socket has no newsletterFollow
// (an older Baileys / a fake socket in tests) — the caller can still
// send the link, since following is best-effort.
async function followChannel(sock, jid) {
  if (!jid) return { ok: false, reason: 'no-jid' };
  if (!sock || typeof sock.newsletterFollow !== 'function') return { ok: false, reason: 'no-follow-api' };
  try {
    await sock.newsletterFollow(jid);
    return { ok: true };
  } catch (e) {
    console.error('Channel follow failed for', jid, (e && e.message) || e);
    return { ok: false, reason: 'follow-failed' };
  }
}

// Follow every stored channel (with a resolved jid) on one socket.
// Per-channel try/catch inside followChannel — one failure never
// stops the rest. Logs one line per channel.
async function followAllChannels(business, sock) {
  const channels = (business && Array.isArray(business.channels)) ? business.channels : [];
  const results = [];
  for (const ch of channels) {
    if (!ch || !ch.jid) continue;
    const r = await followChannel(sock, ch.jid);
    console.log('Channel follow:', ch.name || ch.jid, ch.jid, r.ok ? 'ok' : 'failed');
    results.push({ id: ch.id || null, name: ch.name || '', jid: ch.jid, ok: r.ok, reason: r.ok ? null : r.reason });
  }
  return results;
}

// The invite text: the admin's message, then each channel link on
// its own line. Blank admin text falls back to the default.
function buildChannelInviteMessage(business) {
  const intro = (business && typeof business.channelInviteMessage === 'string' && business.channelInviteMessage.trim())
    ? business.channelInviteMessage.trim()
    : DEFAULT_CHANNEL_INVITE_MESSAGE;
  const channels = (business && Array.isArray(business.channels)) ? business.channels : [];
  const links = channels.map((c) => c && c.link).filter((l) => typeof l === 'string' && l.trim());
  return [intro].concat(links).join('\n');
}

// Send the channel invite to one person, ONCE, via sendFn(text).
// sendFn is the caller's own send path (the reply path) — this
// function never sends on its own.
//   - skips when the business has no channels (nothing to invite to);
//   - skips when personDigits was already sent the invite
//     (business.channelSentTo — caller saves the business after a
//     send, see the return value);
//   - skips when the person is on the global do-not-reply list —
//     matched the same way the reply gate matches: the digits passed
//     in, plus, for a @lid sender, the raw LID digits AND the mapped
//     phone (business.lidToPhone).
// Returns { sent: true } when sendFn ran, else
// { sent: false, reason: 'no-channels' | 'already-sent' |
// 'do-not-reply' | 'send-failed' }. On a send, the caller must save
// the business (channelSentTo was marked on it).
async function maybeSendChannelInvite(business, sock, personJid, personDigits, sendFn) {
  const channels = (business && Array.isArray(business.channels)) ? business.channels : [];
  const links = channels.map((c) => c && c.link).filter((l) => typeof l === 'string' && l.trim());
  if (!links.length) return { sent: false, reason: 'no-channels' };
  const digits = normalizeDigits(personDigits);
  if (!digits) return { sent: false, reason: 'no-digits' };
  if (business.channelSentTo && business.channelSentTo[digits] === true) {
    return { sent: false, reason: 'already-sent' };
  }
  // DNR gate, mirroring handleIncoming: a @lid sender matches by its
  // mapped phone digits AND its raw LID digits; a @s.whatsapp.net
  // sender matches by its own digits.
  const blocked = doNotReplySet(business);
  const identities = [digits];
  if (personJid && String(personJid).endsWith('@lid')) {
    const lidUser = String(personJid).split('@')[0].replace(/\D/g, '');
    if (lidUser) identities.push(lidUser);
    const mapped = business.lidToPhone && business.lidToPhone[lidUser];
    const mappedDigits = normalizeDigits(mapped);
    if (mappedDigits) identities.push(mappedDigits);
  }
  if (identities.some((idn) => idn && blocked.has(idn))) {
    return { sent: false, reason: 'do-not-reply' };
  }
  const message = buildChannelInviteMessage(business);
  try {
    await sendFn(message);
  } catch (e) {
    console.error('Channel invite send failed for', digits, (e && e.message) || e);
    return { sent: false, reason: 'send-failed' };
  }
  business.channelSentTo = (business.channelSentTo && typeof business.channelSentTo === 'object') ? business.channelSentTo : {};
  business.channelSentTo[digits] = true;
  return { sent: true };
}

module.exports = {
  DEFAULT_CHANNEL_INVITE_MESSAGE,
  parseChannelLink,
  resolveChannelJid,
  followChannel,
  followAllChannels,
  buildChannelInviteMessage,
  maybeSendChannelInvite,
};
