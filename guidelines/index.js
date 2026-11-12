'use strict';
/*
 * guidelines/index.js — Delivery Guidelines at /delivery-guidelines (moved from
 * delivery-guidelines.vercel.app, 2026-11-07). Data on RDS (db.js), Slack webhook + nightly sync
 * in this container (slack.js, sync.js). server.js mounts:
 *   mountPublic  before the sign-in gate: the Slack webhook (checked by Slack's signature)
 *   mountPrivate after it: the page, its API, images, live updates, admin actions
 * Sign-in: any @spyne.ai or @spyne.co.in account may use this page (server.js gives
 * @spyne.co.in / not-allow-listed users a session limited to /delivery-guidelines).
 */
const path = require('path');
const express = require('express');
const store = require('./db');
const slackLib = require('./slack');
const sync = require('./sync');
const copy = require('./copy-from-supabase');

const BASE = '/delivery-guidelines';
const PAGE = path.join(__dirname, 'public', 'index.html');

// ---------- live updates: Server-Sent Events, one stream per open page ----------
const streams = new Set();
function notify() {
  for (const res of streams) { try { res.write('event: changed\ndata: {}\n\n'); } catch (e) { streams.delete(res); } }
}

function isAdmin(config, req) {
  const admins = String(config.GUIDELINES_ADMINS || config.ADMIN_EMAILS || 'kishor@spyne.ai').toLowerCase().split(',').map(function (s) { return s.trim(); });
  return admins.indexOf(String(req.session.user.email).toLowerCase()) >= 0;
}

function mountPublic(app, config) {
  // Slack Events API. Slack needs a 200 within 3 s: answer, then save in the background.
  app.post(BASE + '/api/slack-events', express.text({ type: '*/*', limit: '2mb' }), function (req, res) {
    const raw = typeof req.body === 'string' ? req.body : '';
    if (!slackLib.verify(config, req.headers, raw)) return res.status(401).send('bad signature');
    let body;
    try { body = JSON.parse(raw); } catch (e) { return res.status(400).send('bad json'); }
    if (body.type === 'url_verification') return res.type('text/plain').send(body.challenge);
    res.send('ok');
    if (body.type === 'event_callback' && store.configured(config)) {
      slackLib.handle(config, body.event).then(notify).catch(function (e) { console.error('[guidelines] slack event failed', e.message); });
    }
  });
  app.get(BASE + '/api/slack-events', function (req, res) { res.send('Slack guidelines webhook is running'); });
}

function mountPrivate(app, config) {
  app.get([BASE, BASE + '/'], function (req, res) { res.set('Cache-Control', 'no-store'); res.sendFile(PAGE); });

  app.get(BASE + '/api/me', function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.json({ user: req.session.user.email, exp: req.session.user.exp || null, admin: isAdmin(config, req) });
  });

  // GET /api/guidelines          -> all guidelines
  // GET /api/guidelines?since=X  -> only rows changed after X (deleted ones too)
  app.get(BASE + '/api/guidelines', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    try {
      const now = new Date().toISOString();          // before the query: an update in between isn't missed
      const since = typeof req.query.since === 'string' && !isNaN(Date.parse(req.query.since)) ? req.query.since : null;
      const cols = 'slack_ts, thread_ts, client, ent_id, team, category, text, author_name, images, permalink, posted_at, edited_at, is_deleted';
      const { rows } = since
        ? await store.q(config, 'SELECT ' + cols + ' FROM guidelines.guidelines WHERE updated_at > $1', [since])
        : await store.q(config, 'SELECT ' + cols + ' FROM guidelines.guidelines WHERE NOT is_deleted');
      const url = function (p) { return BASE + '/img/' + p.split('/').map(encodeURIComponent).join('/'); };
      rows.forEach(function (r) {
        r.images = (r.images || []).map(function (p) {
          return { name: p.split('/').pop().replace(/^[A-Z0-9]+-/, ''), url: url(p), thumb: url(p + '.thumb.webp') };
        });
      });
      res.json({ now: now, rows: rows });
    } catch (e) {
      console.error('[guidelines] list failed: ' + e.message);
      res.status(500).json(isAdmin(config, req) ? { error: 'Could not read guidelines', detail: e.message, code: e.code } : { error: 'Could not read guidelines' });
    }
  });

  // images and thumbnails, from RDS; the same path always has the same bytes
  app.get(BASE + '/img/*', async function (req, res) {
    try {
      const p = req.params[0];
      const { rows } = await store.q(config, 'SELECT content_type, data FROM guidelines.images WHERE path = $1', [p]);
      if (!rows[0]) return res.status(404).send('not found');
      res.set('Cache-Control', 'private, max-age=31536000, immutable');
      res.type(rows[0].content_type || 'application/octet-stream').send(rows[0].data);
    } catch (e) { res.status(500).send('error'); }
  });

  app.get(BASE + '/api/stream', function (req, res) {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('event: hello\ndata: {}\n\n');
    streams.add(res);
    const ping = setInterval(function () { res.write(': ping\n\n'); }, 25000);   // under the ALB's 60 s idle cut
    req.on('close', function () { clearInterval(ping); streams.delete(res); });
  });

  // admin: one-time copy from Supabase, nightly sync by hand, status
  app.get(BASE + '/api/admin/:what', function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!isAdmin(config, req)) return res.status(403).json({ error: 'admins only' });
    const what = req.params.what, run = req.query.run === '1';
    if (what === 'copy') return res.json(run ? copy.start(config) : copy.status());
    if (what === 'sync') {
      if (run) sync.start(config, req.query.full === '1').then(notify);
      return res.json(sync.status());
    }
    if (what === 'status') return res.json({ sync: sync.status(), copy: copy.status(), liveViewers: streams.size });
    // what the app's DB user sees: who it is, whether the schema/tables exist and are readable
    if (what === 'db') {
      // catalog only (pg_namespace / pg_tables): readable without any right on the schema
      return store.q(config, `SELECT current_user AS "user", current_database() AS db,
          (SELECT nspowner::regrole::text FROM pg_namespace WHERE nspname = 'guidelines') AS schema_owner,
          (SELECT has_schema_privilege(current_user, oid, 'USAGE') FROM pg_namespace WHERE nspname = 'guidelines') AS schema_usage,
          (SELECT json_agg(json_build_object('table', tablename, 'owner', tableowner))
             FROM pg_tables WHERE schemaname = 'guidelines') AS tables`)
        .then(function (r) { res.json(r.rows[0]); })
        .catch(function (e) { res.status(500).json({ detail: e.message, code: e.code }); });
    }
    res.status(404).json({ error: 'unknown' });
  });
}

function start(config) {
  if (!store.configured(config)) { console.warn('[guidelines] PG_* not in APP_SECRETS: /delivery-guidelines has no data'); return; }
  store.migrate(config).then(function (ok) { if (ok) sync.schedule(config); });
}

module.exports = { BASE: BASE, mountPublic: mountPublic, mountPrivate: mountPrivate, start: start };
