'use strict';
/* Keka attendance ingest: lets the daily Keka job (and other TLs' jobs) send rows over HTTPS
 * instead of pasting SQL at the AWS bastion.
 *
 *   POST /api/keka-ingest      Authorization: Bearer <token>      JSON body {"rows":[...]}
 *   GET  /api/keka-ingest/ping Authorization: Bearer <token>      -> {ok:true}  (checks the token + DB login)
 *
 * Mounted BEFORE the Google sign-in gate (like the Slack webhook), so it has its own check:
 * a secret token from APP_SECRETS.KEKA_INGEST_TOKENS (comma-separated, so each TL can have their own
 * and one can be revoked alone). Without that key the endpoint answers 404 (switched off).
 *
 * Writes use their OWN pool with the restricted `keka_sync` login (APP_SECRETS.KEKA_PG_USER /
 * KEKA_PG_PASSWORD; host and database are the same as the app's PG_*), never the app's read login.
 * keka_sync can only SELECT/INSERT/UPDATE keka_daily_status. Upsert on (emp_no, status_date), the
 * same statement the bastion paste ran, so re-sending a month is safe. No deletes. */
const crypto = require('crypto');
const express = require('express');
const { Pool } = require('pg');

const BASE = '/api/keka-ingest';
const TABLE = 'keka_daily_status';
const MAX_ROWS = 5000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}(:\d{2})?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

let pool = null;

function tokens(config) {
  return String(config.KEKA_INGEST_TOKENS || config.KEKA_INGEST_TOKEN || '')
    .split(',').map(function (s) { return s.trim(); }).filter(function (s) { return s.length >= 24; });
}

function getPool(config) {
  if (pool) return pool;
  const host = config.PG_HOST || config.PGHOST || config.DB_HOST;
  const user = config.KEKA_PG_USER, password = config.KEKA_PG_PASSWORD;
  if (!host || !user || !password) return null;
  pool = new Pool({
    host: host,
    port: Number(config.PG_PORT || config.PGPORT || config.DB_PORT || 5432),
    database: config.PG_DATABASE || config.PGDATABASE || config.DB_NAME || 'delivery',
    user: user, password: password,
    ssl: { rejectUnauthorized: false },   // RDS, inside the VPC (same as cost.js)
    max: 2, idleTimeoutMillis: 30000, connectionTimeoutMillis: 8000
  });
  pool.on('error', function (e) { try { console.error('[keka-ingest] pg pool error: ' + e.message); } catch (_) {} });
  return pool;
}

function tokenOk(config, req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.get('authorization') || ''));
  if (!m) return false;
  const got = crypto.createHash('sha256').update(m[1].trim()).digest();
  let ok = false;
  tokens(config).forEach(function (t) {   // compare all (no early exit), constant-time each
    if (crypto.timingSafeEqual(got, crypto.createHash('sha256').update(t).digest())) ok = true;
  });
  return ok;
}

const s = function (v, max) { return v == null || v === '' ? null : String(v).slice(0, max); };

/* One incoming row -> a clean row, or an error string. */
function clean(r, i) {
  if (!r || typeof r !== 'object') return 'row ' + i + ': not an object';
  const d = String(r.status_date || '');
  if (!DATE_RE.test(d) || isNaN(Date.parse(d))) return 'row ' + i + ': status_date must be YYYY-MM-DD';
  const emp = s(r.emp_no, 40);
  if (!emp) return 'row ' + i + ': emp_no missing';
  const status = s(r.status, 40);
  if (!status) return 'row ' + i + ': status missing';
  const tin = s(r.in_time, 8), tout = s(r.out_time, 8);
  if ((tin && !TIME_RE.test(tin)) || (tout && !TIME_RE.test(tout))) return 'row ' + i + ': times must be HH:MM';
  const email = s(r.email, 120);
  if (email && !EMAIL_RE.test(email)) return 'row ' + i + ': bad email';
  return { d: d, emp: emp, name: s(r.emp_name, 120), status: status, tin: tin, prem: s(r.premise_in, 120), tout: tout, email: email };
}

const UPSERT_TAIL =
  ' ON CONFLICT (emp_no, status_date) DO UPDATE SET emp_name=EXCLUDED.emp_name, status=EXCLUDED.status, ' +
  'in_time=EXCLUDED.in_time, premise_in=EXCLUDED.premise_in, out_time=EXCLUDED.out_time, ' +
  'email=COALESCE(EXCLUDED.email, ' + TABLE + '.email)';

function mountPublic(app, config) {
  app.get(BASE + '/ping', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!tokens(config).length) return res.status(404).end();
    if (!tokenOk(config, req)) return res.status(401).json({ error: 'bad token' });
    const p = getPool(config);
    if (!p) return res.status(503).json({ error: 'KEKA_PG_USER / KEKA_PG_PASSWORD not set' });
    try {
      const r = await p.query('SELECT count(*)::int AS n, max(status_date)::text AS max FROM ' + TABLE);
      res.json({ ok: true, rows: r.rows[0].n, latest: r.rows[0].max });
    } catch (e) { res.status(500).json({ error: 'db: ' + e.message }); }
  });

  app.post(BASE, express.json({ limit: '2mb' }), async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!tokens(config).length) return res.status(404).end();
    if (!tokenOk(config, req)) return res.status(401).json({ error: 'bad token' });
    const rows = req.body && req.body.rows;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'body must be {"rows":[...]} with at least one row' });
    if (rows.length > MAX_ROWS) return res.status(413).json({ error: 'max ' + MAX_ROWS + ' rows per request' });
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      const c = clean(rows[i], i);
      if (typeof c === 'string') return res.status(400).json({ error: c });
      out.push(c);
    }
    // the same person/day twice in one request would make the upsert fail: keep the last
    const uniq = new Map();
    out.forEach(function (c) { uniq.set(c.emp + '|' + c.d, c); });
    const list = Array.from(uniq.values());

    const p = getPool(config);
    if (!p) return res.status(503).json({ error: 'KEKA_PG_USER / KEKA_PG_PASSWORD not set' });

    const client = await p.connect().catch(function (e) { res.status(503).json({ error: 'db connect: ' + e.message }); return null; });
    if (!client) return;
    try {
      await client.query('BEGIN');
      for (let i = 0; i < list.length; i += 200) {
        const part = list.slice(i, i + 200), vals = [], ph = [];
        part.forEach(function (c, k) {
          const b = k * 8;
          ph.push('($' + (b + 1) + '::date,$' + (b + 2) + ',$' + (b + 3) + ',$' + (b + 4) + ',$' + (b + 5) +
                  '::time,$' + (b + 6) + ',$' + (b + 7) + '::time,$' + (b + 8) + ')');
          vals.push(c.d, c.emp, c.name, c.status, c.tin, c.prem, c.tout, c.email);
        });
        await client.query('INSERT INTO ' + TABLE +
          ' (status_date, emp_no, emp_name, status, in_time, premise_in, out_time, email) VALUES ' + ph.join(',') + UPSERT_TAIL, vals);
      }
      await client.query('COMMIT');
      const t = await client.query('SELECT count(*)::int AS total_rows, count(email)::int AS with_email, ' +
        'min(status_date)::text AS min, max(status_date)::text AS max FROM ' + TABLE);
      console.log('[keka-ingest] upserted ' + list.length + ' rows (' + list.map(function (c) { return c.d; }).sort()[0] + '..' +
        list.map(function (c) { return c.d; }).sort().pop() + ')');
      res.json({ ok: true, upserted: list.length, table: t.rows[0] });
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('[keka-ingest] failed: ' + e.message);
      res.status(500).json({ error: 'write failed, nothing saved: ' + e.message });
    } finally { client.release(); }
  });
}

module.exports = { mountPublic: mountPublic, BASE: BASE, _clean: clean };
