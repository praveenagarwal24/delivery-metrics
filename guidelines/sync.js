'use strict';
/*
 * guidelines/sync.js — nightly reconcile, in the container (was the GitHub Action
 * "Guidelines sync" in nandmodi/delivery-guidelines, 03:00 IST):
 *   1. enterprise list -> guidelines.clients, from ClickHouse (Metabase card 13259's SQL)
 *   2. Slack channel: messages new/edited in the last 7 days, replies in threads of the last 30
 *      (FULL: the whole channel)
 *   3. re-tag client / ent id / team on every row (no Slack calls)
 * Runs daily at 21:30 UTC (03:00 IST); /delivery-guidelines/api/admin/sync starts it by hand.
 */
const { q } = require('./db');
const slackLib = require('./slack');
const live = require('../live');

// Metabase card 13259 "Enterprise-List (NK)", copied 2026-11-07. If the card changes, update this.
const CLIENTS_SQL = `
SELECT
    ed.enterprise_id                        AS enterprise_id,
    any(coalesce(ed.name, ea.name))         AS name,
    any(ed.stage)                           AS stage
FROM eventila.enterprise_details ed
LEFT JOIN eventila.enterprise_account ea
    ON ed.enterprise_id = ea.enterprise_id
WHERE ed.stage IN ('Live', 'Onboarding')
  AND coalesce(ed.quality_check, ea.quality_check) = 1
  AND coalesce(ed.is_active, ea.is_active) = 1
  AND ed.is_test_account = 0
  AND ed.enterprise_qc = 1
  AND coalesce(ed.category, ea.category) IN ('Automobile', 'Automobiles', 'Cars')
  AND coalesce(ed.name, ea.name) != ''
GROUP BY ed.enterprise_id
ORDER BY name
SETTINGS final = 1`;

async function syncClients(config) {
  if (!live.configured(config)) { console.log('[guidelines] CLICKHOUSE_* missing: clients skipped'); return 0; }
  const j = await live.runClickHouse(config, CLIENTS_SQL);
  const idx = Object.fromEntries(j.meta.map(function (m, i) { return [m.name, i]; }));
  const clients = j.data.map(function (r) { return { id: r[idx.enterprise_id], name: r[idx.name], stage: r[idx.stage] }; })
    .filter(function (c) { return c.id && c.name; });
  for (let i = 0; i < clients.length; i += 500) {
    const part = clients.slice(i, i + 500);
    await q(config, `INSERT INTO guidelines.clients (enterprise_id, name, stage, updated_at)
        SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::timestamptz[])
        ON CONFLICT (enterprise_id) DO UPDATE SET name = EXCLUDED.name, stage = EXCLUDED.stage, updated_at = EXCLUDED.updated_at`,
      [part.map(function (c) { return c.id; }), part.map(function (c) { return c.name; }),
        part.map(function (c) { return c.stage; }), part.map(function () { return new Date().toISOString(); })]);
  }
  slackLib.resetClientCache();
  console.log('[guidelines] clients: ' + clients.length);
  return clients.length;
}

const SKIP = new Set(['channel_join', 'channel_leave', 'bot_message', 'channel_topic', 'channel_purpose']);
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
const keep = function (m) { return !SKIP.has(m.subtype) && m.subtype !== 'tombstone'; };

async function all(config, method, params, key) {
  const out = []; let cursor;
  do {
    const j = await slackLib.slack(config, method, Object.assign({}, params, { limit: 200 }, cursor ? { cursor: cursor } : {}));
    if (!j.ok) throw new Error(method + ': ' + j.error);
    out.push.apply(out, j[key]);
    cursor = j.response_metadata && j.response_metadata.next_cursor;
    await sleep(1200);
  } while (cursor);
  return out;
}

let running = null;
let lastRun = null;

async function run(config, full) {
  const t0 = Date.now(), CH = config.SLACK_CHANNEL_ID;
  const out = { started: new Date(t0).toISOString(), full: !!full };
  out.clients = await syncClients(config);

  if (!config.SLACK_BOT_TOKEN || !CH) { out.slack = 'SLACK_BOT_TOKEN / SLACK_CHANNEL_ID missing: skipped'; return out; }
  const now = Date.now() / 1000, DAY = 86400;
  const CHANGE_FROM = now - 7 * DAY;     // save only messages new/edited in the last 7 days
  const THREAD_FROM = now - 30 * DAY;    // check replies in parents of the last 30 days
  const recent = function (m) { return full || Number(m.ts) > CHANGE_FROM || Number((m.edited && m.edited.ts) || 0) > CHANGE_FROM; };

  const parents = (await all(config, 'conversations.history', Object.assign({ channel: CH }, full ? {} : { oldest: String(THREAD_FROM) }), 'messages')).filter(keep);
  let done = 0, failed = 0, threads = 0;
  const save = async function (m) {
    try { await slackLib.upsertMessage(config, m, CH); done++; } catch (e) { failed++; console.error('[guidelines] sync', m.ts, e.message); }
  };
  for (const p of parents.reverse()) {                       // oldest first
    if (recent(p)) await save(p);
    if (p.reply_count > 0 && (full || Number(p.latest_reply || 0) > CHANGE_FROM)) {
      threads++;
      const replies = (await all(config, 'conversations.replies', { channel: CH, ts: p.ts }, 'messages'))
        .filter(function (m) { return m.ts !== p.ts && keep(m) && recent(m); });
      for (const r of replies) await save(r);
    }
  }
  Object.assign(out, { parents: parents.length, saved: done, threads: threads, failed: failed });

  // re-tag client / ent id / team (inside RDS only)
  const rows = (await q(config, 'SELECT slack_ts, thread_ts, text, client, ent_id, team FROM guidelines.guidelines')).rows;
  const byTs = new Map(rows.map(function (r) { return [r.slack_ts, r]; }));
  rows.sort(function (a, b) { return (a.thread_ts ? 1 : 0) - (b.thread_ts ? 1 : 0); });   // parents first
  let retagged = 0;
  for (const r of rows) {
    const p = slackLib.parse(r.text);
    let { client, ent_id } = await slackLib.resolveClient(config, r.text, p.client, p.ent_id);
    let team = p.team != null ? p.team : null;
    const par = r.thread_ts && byTs.get(r.thread_ts);
    if (par && !client) { client = par.client; ent_id = ent_id || par.ent_id; }
    if (par && !team) team = par.team;
    client = client != null ? client : null; ent_id = ent_id != null ? ent_id : null;
    if (client !== r.client || ent_id !== r.ent_id || team !== r.team) {
      await q(config, 'UPDATE guidelines.guidelines SET client = $1, ent_id = $2, team = $3 WHERE slack_ts = $4', [client, ent_id, team, r.slack_ts]);
      Object.assign(r, { client: client, ent_id: ent_id, team: team }); retagged++;
    }
  }
  out.retagged = retagged; out.rows = rows.length; out.seconds = Math.round((Date.now() - t0) / 1000);
  return out;
}

function start(config, full) {
  if (running) return running;
  running = run(config, full)
    .then(function (r) { lastRun = Object.assign({ ok: true }, r); console.log('[guidelines] sync done ' + JSON.stringify(lastRun)); return lastRun; })
    .catch(function (e) { lastRun = { ok: false, error: e.message, at: new Date().toISOString() }; console.error('[guidelines] sync failed: ' + e.message); return lastRun; })
    .finally(function () { running = null; });
  return running;
}

// daily at 21:30 UTC = 03:00 IST
function schedule(config) {
  const next = new Date(); next.setUTCHours(21, 30, 0, 0);
  if (next <= new Date()) next.setUTCDate(next.getUTCDate() + 1);
  setTimeout(function () { start(config, false); schedule(config); }, next - Date.now()).unref();
}

module.exports = { start: start, schedule: schedule, status: function () { return { running: !!running, lastRun: lastRun }; }, syncClients: syncClients };
