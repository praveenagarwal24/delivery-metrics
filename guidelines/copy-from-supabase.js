'use strict';
/*
 * guidelines/copy-from-supabase.js — one-time copy of the Vercel app's Supabase data into RDS:
 * tables guidelines / guideline_versions / clients, and every image (+ thumbnail) of the
 * guideline-images bucket into guidelines.images. Safe to run again: rows are upserted, images
 * already copied are skipped, so a second run after cut-over picks up anything that came in late.
 *
 * Needs SUPABASE_URL + SUPABASE_SECRET_KEY in APP_SECRETS only for this copy (remove them after).
 * Started from /delivery-guidelines/api/admin/copy (admins only); progress at the same URL (GET).
 */
const { q } = require('./db');
const slackLib = require('./slack');

const BUCKET = 'guideline-images';
let state = { running: false };
// the project's base URL, whether the secret holds https://x.supabase.co or .../rest/v1/
const base = function (config) { return String(config.SUPABASE_URL).trim().replace(/\/+$/, '').replace(/\/(rest|storage)\/v1$/, ''); };

async function rest(config, table, from, to) {
  const r = await fetch(base(config) + '/rest/v1/' + table + '?select=*&order=' + (table === 'clients' ? 'enterprise_id' : table === 'guideline_versions' ? 'id' : 'slack_ts'), {
    headers: { apikey: config.SUPABASE_SECRET_KEY, Authorization: 'Bearer ' + config.SUPABASE_SECRET_KEY, Range: from + '-' + to, 'Range-Unit': 'items' }
  });
  if (!r.ok) throw new Error('Supabase ' + table + ' ' + r.status + ': ' + (await r.text()).slice(0, 200));
  return r.json();
}
async function allRows(config, table) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const part = await rest(config, table, from, from + 999);
    out.push.apply(out, part);
    if (part.length < 1000) break;
  }
  return out;
}
async function download(config, path) {
  const r = await fetch(base(config) + '/storage/v1/object/' + BUCKET + '/' + path.split('/').map(encodeURIComponent).join('/'), {
    headers: { apikey: config.SUPABASE_SECRET_KEY, Authorization: 'Bearer ' + config.SUPABASE_SECRET_KEY }
  });
  if (r.status === 404 || r.status === 400) return null;
  if (!r.ok) throw new Error('download ' + path + ': ' + r.status);
  return { type: r.headers.get('content-type') || 'application/octet-stream', buf: Buffer.from(await r.arrayBuffer()) };
}
const j = function (v) { return v == null ? null : JSON.stringify(v); };

async function run(config) {
  const s = state;
  s.step = 'clients';
  const clients = await allRows(config, 'clients');
  for (const c of clients) {
    await q(config, `INSERT INTO guidelines.clients (enterprise_id, name, stage, updated_at) VALUES ($1,$2,$3,coalesce($4, now()))
      ON CONFLICT (enterprise_id) DO UPDATE SET name = EXCLUDED.name, stage = EXCLUDED.stage, updated_at = EXCLUDED.updated_at`,
      [c.enterprise_id, c.name, c.stage == null ? null : c.stage, c.updated_at || null]);
  }
  s.clients = clients.length;

  s.step = 'guidelines';
  const rows = await allRows(config, 'guidelines');
  for (const r of rows) {
    await q(config, `INSERT INTO guidelines.guidelines
        (slack_ts, thread_ts, channel_id, text, client, ent_id, team, category, author_id, author_name,
         images, permalink, posted_at, edited_at, is_deleted, updated_at, raw)
      VALUES ($1,$2,$3,coalesce($4,''),$5,$6,$7,$8,$9,$10,coalesce($11::jsonb,'[]'),$12,$13,$14,coalesce($15,false),coalesce($16,now()),$17)
      ON CONFLICT (slack_ts) DO UPDATE SET thread_ts = EXCLUDED.thread_ts, channel_id = EXCLUDED.channel_id, text = EXCLUDED.text,
        client = EXCLUDED.client, ent_id = EXCLUDED.ent_id, team = EXCLUDED.team, category = EXCLUDED.category,
        author_id = EXCLUDED.author_id, author_name = EXCLUDED.author_name, images = EXCLUDED.images, permalink = EXCLUDED.permalink,
        posted_at = EXCLUDED.posted_at, edited_at = EXCLUDED.edited_at, is_deleted = EXCLUDED.is_deleted,
        updated_at = EXCLUDED.updated_at, raw = EXCLUDED.raw`,
      [r.slack_ts, r.thread_ts || null, r.channel_id || null, r.text, r.client || null, r.ent_id || null, r.team || null,
        r.category || null, r.author_id || null, r.author_name || null, j(r.images || []), r.permalink || null,
        r.posted_at || null, r.edited_at || null, r.is_deleted, r.updated_at || null, j(r.raw)]);
  }
  s.guidelines = rows.length;

  s.step = 'versions';
  const versions = await allRows(config, 'guideline_versions');
  for (const v of versions) {
    await q(config, `INSERT INTO guidelines.guideline_versions (id, slack_ts, text, edited_at, created_at)
      VALUES ($1,$2,$3,$4,coalesce($5, now())) ON CONFLICT (id) DO NOTHING`,
      [v.id, v.slack_ts, v.text == null ? null : v.text, v.edited_at || null, v.created_at || null]);
  }
  await q(config, `SELECT setval(pg_get_serial_sequence('guidelines.guideline_versions','id'), greatest(coalesce((SELECT max(id) FROM guidelines.guideline_versions), 0), 1))`);
  s.versions = versions.length;

  s.step = 'images';
  const paths = [];
  rows.forEach(function (r) { (r.images || []).forEach(function (p) { paths.push(p, p + '.thumb.webp'); }); });
  const have = new Set((await q(config, 'SELECT path FROM guidelines.images')).rows.map(function (x) { return x.path; }));
  s.images = { wanted: paths.length, copied: 0, already: 0, missing: [] };
  for (const p of paths) {
    if (have.has(p)) { s.images.already++; continue; }
    const f = await download(config, p);
    if (!f) { if (!p.endsWith('.thumb.webp')) s.images.missing.push(p); continue; }
    await slackLib.putImage(config, p, f.type, f.buf);
    s.images.copied++;
  }

  s.step = 'check';
  const c = (await q(config, `SELECT (SELECT count(*) FROM guidelines.guidelines) g, (SELECT count(*) FROM guidelines.guideline_versions) v,
    (SELECT count(*) FROM guidelines.clients) c, (SELECT count(*) FROM guidelines.images WHERE path NOT LIKE '%.thumb.webp') i,
    (SELECT count(*) FROM guidelines.images WHERE path LIKE '%.thumb.webp') t`)).rows[0];
  s.rds = { guidelines: +c.g, versions: +c.v, clients: +c.c, images: +c.i, thumbs: +c.t };
  s.match = s.rds.guidelines >= s.guidelines && s.rds.versions >= s.versions && s.rds.clients >= s.clients && s.images.missing.length === 0;
}

function start(config) {
  if (state.running) return state;
  if (!config.SUPABASE_URL || !config.SUPABASE_SECRET_KEY) return { error: 'SUPABASE_URL / SUPABASE_SECRET_KEY are not in APP_SECRETS' };
  state = { running: true, started: new Date().toISOString() };
  run(config)
    .then(function () { state.ok = true; })
    .catch(function (e) { state.ok = false; state.error = e.message; console.error('[guidelines] copy failed: ' + e.message); })
    .finally(function () { state.running = false; state.finished = new Date().toISOString(); console.log('[guidelines] copy ' + JSON.stringify(state)); });
  return state;
}

module.exports = { start: start, status: function () { return state; } };
