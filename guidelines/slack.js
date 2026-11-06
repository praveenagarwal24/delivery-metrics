'use strict';
/*
 * guidelines/slack.js — Slack -> RDS for Delivery Guidelines. Ported from the Vercel app's
 * api/slack-events.js (nandmodi/delivery-guidelines) with Supabase swapped for RDS (db.js):
 * same message parsing, client matching, thread tagging, versions and thumbnails.
 *
 * Needs SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET and SLACK_CHANNEL_ID in APP_SECRETS.
 */
const crypto = require('crypto');
const { q } = require('./db');

let sharp = null;
try { sharp = require('sharp'); } catch (e) { console.warn('[guidelines] sharp not available: no thumbnails (' + e.message + ')'); }

const userCache = new Map();

// ---------- Slack signature check ----------
function verify(config, headers, raw) {
  const ts = headers['x-slack-request-timestamp'];
  const sig = String(headers['x-slack-signature'] || '');
  if (!ts || !config.SLACK_SIGNING_SECRET || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const mine = 'v0=' + crypto.createHmac('sha256', config.SLACK_SIGNING_SECRET).update('v0:' + ts + ':' + raw).digest('hex');
  return sig.length === mine.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(mine));
}

// ---------- Text parsing: client / ent id / team / category ----------
function parse(text) {
  const t = String(text || '').replace(/\*/g, '');
  const m1 = t.match(/^\s*(?:New\s+)?Ent(?:erprise)?\s*(?:name)?\s*[-–:]\s*(.+)$/im);
  const m2 = t.match(/Ent(?:erprise)?\s*id\s*[-–:]\s*([a-z0-9]+)/i);
  const m3 = t.match(/^\s*Team\s*[-–:]\s*(.+)$/im);
  return {
    client: m1 && m1[1] ? m1[1].trim() : null,
    ent_id: m2 ? m2[1] : null,
    team: m3 && m3[1] ? m3[1].trim() : null,
    category: /New\s+Ent|Plan\s*[-–:]|Config\s*[-–:]/i.test(t) ? 'Onboarding' : 'Rule'
  };
}

// ---------- Slack helpers ----------
async function slack(config, method, params) {
  for (;;) {
    const r = await fetch('https://slack.com/api/' + method + '?' + new URLSearchParams(params), {
      headers: { Authorization: 'Bearer ' + config.SLACK_BOT_TOKEN }
    });
    if (r.status === 429) { await new Promise(function (res) { setTimeout(res, (Number(r.headers.get('retry-after')) || 30) * 1000); }); continue; }
    return r.json();
  }
}

async function userName(config, id) {
  if (!id) return null;
  if (userCache.has(id)) return userCache.get(id);
  const r = await slack(config, 'users.info', { user: id });
  const name = r.ok ? (r.user.profile.real_name || r.user.name) : id;
  userCache.set(id, name);
  return name;
}

async function putImage(config, path, contentType, buf) {
  await q(config, `INSERT INTO guidelines.images (path, content_type, data) VALUES ($1, $2, $3)
                   ON CONFLICT (path) DO UPDATE SET content_type = EXCLUDED.content_type, data = EXCLUDED.data`,
    [path, contentType || 'application/octet-stream', buf]);
}

// Card thumbnail (~20 KB)
async function makeThumb(config, path, buf, type) {
  if (!sharp || !/^image\//.test(type || '')) return;
  try {
    const t = await sharp(buf).rotate()
      .resize({ width: 400, height: 280, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 70 }).toBuffer();
    await putImage(config, path + '.thumb.webp', 'image/webp', t);
  } catch (e) { console.error('[guidelines] thumb failed', path, e.message); }
}

async function saveFiles(config, msg, existing) {
  const paths = (existing || []).slice();
  for (const f of msg.files || []) {
    if (!f.url_private_download || f.size > 10 * 1024 * 1024) continue;
    if (paths.some(function (p) { return p.includes(f.id); })) continue;          // already stored
    const res = await fetch(f.url_private_download, { headers: { Authorization: 'Bearer ' + config.SLACK_BOT_TOKEN } });
    if (!res.ok) continue;
    const path = msg.ts + '/' + f.id + '-' + String(f.name || 'file').replace(/[^\w.-]/g, '_');
    const buf = Buffer.from(await res.arrayBuffer());
    await putImage(config, path, f.mimetype, buf);
    paths.push(path);
    await makeThumb(config, path, buf, f.mimetype);
  }
  return paths;
}

// ---------- Client master list (clients table) ----------
let clientCache = { at: 0, list: [], byId: new Map() };
const norm = function (s) {
  return ' ' + String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/\./g, '').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
};

async function getClients(config) {
  if (clientCache.list.length && Date.now() - clientCache.at < 10 * 60 * 1000) return clientCache;
  const { rows } = await q(config, 'SELECT enterprise_id, name FROM guidelines.clients');
  const items = rows.map(function (c) { return Object.assign({}, c, { n: norm(c.name) }); })
    .sort(function (a, b) { return b.n.length - a.n.length; });              // longer names match first
  clientCache = { at: Date.now(), list: items, byId: new Map(items.map(function (c) { return [c.enterprise_id, c]; })) };
  return clientCache;
}
function resetClientCache() { clientCache = { at: 0, list: [], byId: new Map() }; }

// If the name isn't in the list, cut the "Ent -" line at Hindi connector words
const CUT = /\s(?:me|mai|mein|main|ke|ka|ki|ko|jo|joh|se|par|pe|wale|wali)(?:\s.*)?$|\s*[,(:].*$/i;

async function resolveClient(config, text, entLine, entId) {
  const { list, byId } = await getClients(config);
  if (entId && byId.has(entId)) { const c = byId.get(entId); return { client: c.name, ent_id: c.enterprise_id }; }
  const hay = norm(entLine || text);
  const minLen = entLine ? 3 : 6;                            // skip short names in the full text
  const hit = list.find(function (c) { return c.n.length - 2 >= minLen && hay.includes(c.n); });
  if (hit) return { client: hit.name, ent_id: hit.enterprise_id };
  return { client: entLine ? entLine.replace(CUT, '').trim() || null : null, ent_id: entId || null };
}

const tsToDate = function (ts) { return ts ? new Date(Number(ts) * 1000).toISOString() : null; };

// Thread reply without Ent/Team: take them from the parent
async function parentTags(config, channel, threadTs) {
  const { rows } = await q(config, 'SELECT client, ent_id, team FROM guidelines.guidelines WHERE slack_ts = $1', [threadTs]);
  if (rows[0]) return rows[0];
  const r = await slack(config, 'conversations.replies', { channel: channel, ts: threadTs, limit: 1 });
  return r.ok && r.messages && r.messages[0] ? parse(r.messages[0].text) : {};
}

// ---------- Core: save one message (new or edited) ----------
async function upsertMessage(config, msg, channel) {
  const old = (await q(config, 'SELECT text, images, edited_at, permalink FROM guidelines.guidelines WHERE slack_ts = $1', [msg.ts])).rows[0];

  const images = await saveFiles(config, msg, old ? old.images : []);
  const link = old && old.permalink ? { ok: true, permalink: old.permalink }
    : await slack(config, 'chat.getPermalink', { channel: channel, message_ts: msg.ts });

  const row = Object.assign({
    slack_ts: msg.ts,
    thread_ts: msg.thread_ts && msg.thread_ts !== msg.ts ? msg.thread_ts : null,
    channel_id: channel,
    text: msg.text || ''
  }, parse(msg.text), {
    author_id: msg.user || null,
    author_name: await userName(config, msg.user),
    images: images,
    permalink: link.ok ? link.permalink : null,
    posted_at: tsToDate(msg.ts),
    edited_at: tsToDate(msg.edited && msg.edited.ts),
    is_deleted: false,
    updated_at: new Date().toISOString(),
    raw: msg
  });

  Object.assign(row, await resolveClient(config, row.text, row.client, row.ent_id));

  if (row.thread_ts && (!row.client || !row.team)) {
    const p = await parentTags(config, channel, row.thread_ts);
    if (!row.client) { row.client = p.client || null; row.ent_id = row.ent_id || p.ent_id || null; }
    if (!row.team) row.team = p.team || null;
  }

  await q(config, `INSERT INTO guidelines.guidelines
      (slack_ts, thread_ts, channel_id, text, client, ent_id, team, category, author_id, author_name,
       images, permalink, posted_at, edited_at, is_deleted, updated_at, raw)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
    ON CONFLICT (slack_ts) DO UPDATE SET thread_ts = EXCLUDED.thread_ts, channel_id = EXCLUDED.channel_id,
      text = EXCLUDED.text, client = EXCLUDED.client, ent_id = EXCLUDED.ent_id, team = EXCLUDED.team,
      category = EXCLUDED.category, author_id = EXCLUDED.author_id, author_name = EXCLUDED.author_name,
      images = EXCLUDED.images, permalink = EXCLUDED.permalink, posted_at = EXCLUDED.posted_at,
      edited_at = EXCLUDED.edited_at, is_deleted = EXCLUDED.is_deleted, updated_at = EXCLUDED.updated_at, raw = EXCLUDED.raw`,
    [row.slack_ts, row.thread_ts, row.channel_id, row.text, row.client, row.ent_id, row.team, row.category,
      row.author_id, row.author_name, JSON.stringify(row.images), row.permalink, row.posted_at, row.edited_at,
      row.is_deleted, row.updated_at, JSON.stringify(row.raw)]);

  // text changed: keep the old version
  if (old && old.text !== row.text) {
    await q(config, 'INSERT INTO guidelines.guideline_versions (slack_ts, text, edited_at) VALUES ($1, $2, $3)',
      [msg.ts, old.text, old.edited_at]);
  }
}

async function handle(config, ev) {
  if (ev.type !== 'message' || ev.channel !== config.SLACK_CHANNEL_ID) return;
  if (ev.subtype === 'message_deleted') {
    await q(config, 'UPDATE guidelines.guidelines SET is_deleted = true, updated_at = now() WHERE slack_ts = $1', [ev.deleted_ts]);
    return;
  }
  if (ev.subtype === 'message_changed') {
    if (ev.message && ev.message.subtype === 'tombstone') return;          // thread parent deleted
    return upsertMessage(config, ev.message, ev.channel);
  }
  if (!ev.subtype || ev.subtype === 'file_share' || ev.subtype === 'thread_broadcast') {
    return upsertMessage(config, ev, ev.channel);
  }
  // channel_join, bot_message etc.: ignored
}

module.exports = { verify: verify, parse: parse, slack: slack, resolveClient: resolveClient, resetClientCache: resetClientCache, upsertMessage: upsertMessage, handle: handle, putImage: putImage };
