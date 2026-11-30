'use strict';
/* throughput_slack.js — Slack DMs for /throughput from the "Delivery Throughput" bot.
 *
 * Token: APP_SECRETS.THROUGHPUT_SLACK_BOT_TOKEN (scopes chat:write, users:read, users:read.email). Not SLACK_BOT_TOKEN:
 * that one is the Delivery Guidelines bot. A person is found by their work email; @spyne.co.in and @spyne.ai are
 * both tried, since the roster and Slack do not always use the same one.
 */
const API = 'https://slack.com/api/';
const HIT_MS = 6 * 3600000, MISS_MS = 3600000;
const ids = new Map();   // email -> { id, at } (id null: not on Slack)

function configured(config) { return !!config.THROUGHPUT_SLACK_BOT_TOKEN; }

async function call(config, method, body, form) {
  const r = await fetch(API + method, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + config.THROUGHPUT_SLACK_BOT_TOKEN, 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8' },
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  const j = await r.json().catch(function () { return { ok: false, error: 'http ' + r.status }; });
  return j;
}

function variants(email) {
  const e = String(email || '').trim().toLowerCase(); if (!e) return [];
  const m = e.match(/^(.+)@spyne\.(co\.in|ai)$/);
  return m ? [e, m[1] + '@spyne.' + (m[2] === 'ai' ? 'co.in' : 'ai')] : [e];
}

// Slack user id for a work email, or null when nobody on Slack has it.
async function userId(config, email) {
  const key = String(email || '').toLowerCase();
  const c = ids.get(key);
  if (c && Date.now() - c.at < (c.id ? HIT_MS : MISS_MS)) return c.id;
  let id = null;
  for (const e of variants(key)) {
    const j = await call(config, 'users.lookupByEmail', { email: e }, true);
    if (j.ok && j.user && !j.user.deleted) { id = j.user.id; break; }
    if (!j.ok && j.error !== 'users_not_found') throw new Error('Slack users.lookupByEmail: ' + j.error);
  }
  ids.set(key, { id: id, at: Date.now() });
  return id;
}

// One DM: text (Slack mrkdwn) and an optional button that opens a link. Returns false when the person is not on Slack.
async function dm(config, email, text, button) {
  const id = await userId(config, email);
  if (!id) return false;
  // verbatim: an @name inside a quoted remark stays plain text (Slack would otherwise turn it into a mention)
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: text, verbatim: true } }];
  if (button) blocks.push({ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: button.text }, url: button.url }] });
  const j = await call(config, 'chat.postMessage', { channel: id, text: text.replace(/[*_]/g, ''), blocks: blocks, unfurl_links: false, link_names: false, parse: 'none' });
  if (!j.ok) throw new Error('Slack chat.postMessage: ' + j.error);
  return true;
}

module.exports = { configured: configured, dm: dm, userId: userId };
