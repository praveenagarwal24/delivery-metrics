'use strict';

const { Pool } = require('pg');
const express = require('express');

let pool = null;
function configured(config) {
  return !!(config.PG_HOST || config.PGHOST || config.DB_HOST);
}
function getPool(config) {
  if (pool) return pool;
  if (!configured(config)) return null;
  pool = new Pool({
    host: config.PG_HOST || config.PGHOST || config.DB_HOST,
    port: Number(config.PG_PORT || config.PGPORT || config.DB_PORT || 5432),
    database: config.PG_DATABASE || config.PGDATABASE || config.DB_NAME || 'delivery',
    user: config.PG_USER || config.PGUSER || config.DB_USER,
    password: config.PG_PASSWORD || config.PGPASSWORD || config.DB_PASSWORD,
    ssl: String(config.PG_SSL) === 'false' ? false : { rejectUnauthorized: false },
    max: 2, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000
  });
  pool.on('error', function (e) { console.warn('[sidebar-links] pool error: ' + e.message); });
  return pool;
}

async function ensureTable(config) {
  const p = getPool(config);
  if (!p) return;
  await p.query(
    'CREATE TABLE IF NOT EXISTS vinassign.sidebar_links (' +
    ' id serial PRIMARY KEY,' +
    ' title text NOT NULL,' +
    ' href text NOT NULL,' +
    ' grp text NOT NULL,' +
    ' created_by text NOT NULL,' +
    ' created_at timestamptz DEFAULT now())'
  );
}

async function list(config) {
  const p = getPool(config);
  if (!p) return [];
  const r = await p.query('SELECT id, title, href, grp, created_by, created_at FROM vinassign.sidebar_links ORDER BY grp, id');
  return r.rows;
}

async function add(config, title, href, grp, email) {
  const p = getPool(config);
  if (!p) throw new Error('RDS not configured');
  const r = await p.query(
    'INSERT INTO vinassign.sidebar_links (title, href, grp, created_by) VALUES ($1, $2, $3, $4) RETURNING id, title, href, grp, created_by, created_at',
    [title.trim(), href.trim(), grp.trim().toLowerCase(), email]
  );
  return r.rows[0];
}

async function remove(config, id) {
  const p = getPool(config);
  if (!p) throw new Error('RDS not configured');
  await p.query('DELETE FROM vinassign.sidebar_links WHERE id = $1', [id]);
}

function mount(app, config, sidebarAccess) {
  app.get('/api/sidebar/links', async function (req, res) {
    try {
      res.json(await list(config));
    } catch (e) {
      console.error('[sidebar-links] list: ' + e.message);
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/sidebar/links', express.json({ limit: '8kb' }), async function (req, res) {
    const email = req.session && req.session.user && req.session.user.email;
    if (!email || sidebarAccess.indexOf(email) < 0) return res.status(403).json({ error: 'Not authorized' });
    const { title, href, group } = req.body || {};
    if (!title || !href || !group) return res.status(400).json({ error: 'title, href, group required' });
    try {
      const row = await add(config, String(title), String(href), String(group), email);
      console.log('[sidebar-links] added "' + row.title + '" (' + row.grp + ') by ' + email);
      res.json(row);
    } catch (e) {
      console.error('[sidebar-links] add: ' + e.message);
      res.status(500).json({ error: e.message });
    }
  });

  app.delete('/api/sidebar/links/:id', async function (req, res) {
    const email = req.session && req.session.user && req.session.user.email;
    if (!email || sidebarAccess.indexOf(email) < 0) return res.status(403).json({ error: 'Not authorized' });
    try {
      await remove(config, Number(req.params.id));
      console.log('[sidebar-links] deleted #' + req.params.id + ' by ' + email);
      res.json({ ok: true });
    } catch (e) {
      console.error('[sidebar-links] delete: ' + e.message);
      res.status(500).json({ error: e.message });
    }
  });
}

module.exports = { configured, ensureTable, mount };
