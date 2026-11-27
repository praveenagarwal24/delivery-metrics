'use strict';

const { Pool } = require('pg');
const express = require('express');

const TABLE = 'throughput.sidebar_links';

let pool = null;
function getPool(config) {
  if (pool) return pool;
  const host = config.THROUGHPUT_PG_HOST || config.PG_HOST || config.PGHOST || config.DB_HOST;
  if (!host) return null;
  const own = !!config.THROUGHPUT_PG_USER;
  pool = new Pool({
    host: host,
    port: Number(config.THROUGHPUT_PG_PORT || config.PG_PORT || config.PGPORT || config.DB_PORT || 5432),
    database: config.THROUGHPUT_PG_DATABASE || config.PG_DATABASE || config.PGDATABASE || config.DB_NAME || 'delivery',
    user: own ? config.THROUGHPUT_PG_USER : (config.PG_USER || config.PGUSER || config.DB_USER),
    password: own ? config.THROUGHPUT_PG_PASSWORD : (config.PG_PASSWORD || config.PGPASSWORD || config.DB_PASSWORD),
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
    'CREATE TABLE IF NOT EXISTS ' + TABLE + ' (' +
    ' id serial PRIMARY KEY,' +
    ' title text NOT NULL,' +
    ' href text NOT NULL,' +
    ' grp text NOT NULL,' +
    ' hidden boolean NOT NULL DEFAULT false,' +
    ' created_by text NOT NULL,' +
    ' created_at timestamptz DEFAULT now())'
  );
}

function mount(app, config, sidebarAccess) {
  app.get('/api/sidebar/links', async function (req, res) {
    try {
      const p = getPool(config);
      if (!p) return res.json([]);
      const r = await p.query('SELECT id, title, href, grp, created_by, created_at FROM ' + TABLE + ' WHERE hidden = false ORDER BY grp, id');
      res.json(r.rows);
    } catch (e) {
      console.error('[sidebar-links] list: ' + e.message);
      res.json([]);
    }
  });

  app.post('/api/sidebar/links', express.json({ limit: '8kb' }), async function (req, res) {
    var email = req.session && req.session.user && req.session.user.email;
    if (!email || sidebarAccess.indexOf(email) < 0) return res.status(403).json({ error: 'Not authorized' });
    var b = req.body || {};
    if (!b.title || !b.href || !b.group) return res.status(400).json({ error: 'title, href, group required' });
    try {
      const p = getPool(config);
      if (!p) return res.status(500).json({ error: 'Database not configured' });
      const r = await p.query(
        'INSERT INTO ' + TABLE + ' (title, href, grp, created_by) VALUES ($1, $2, $3, $4) RETURNING id, title, href, grp, created_by, created_at',
        [String(b.title).trim(), String(b.href).trim(), String(b.group).trim().toLowerCase(), email]
      );
      console.log('[sidebar-links] added "' + r.rows[0].title + '" (' + r.rows[0].grp + ') by ' + email);
      res.json(r.rows[0]);
    } catch (e) {
      console.error('[sidebar-links] add: ' + e.message);
      res.status(500).json({ error: e.message });
    }
  });

  app.delete('/api/sidebar/links/:id', async function (req, res) {
    var email = req.session && req.session.user && req.session.user.email;
    if (!email || sidebarAccess.indexOf(email) < 0) return res.status(403).json({ error: 'Not authorized' });
    try {
      const p = getPool(config);
      if (!p) return res.status(500).json({ error: 'Database not configured' });
      await p.query('UPDATE ' + TABLE + ' SET hidden = true WHERE id = $1', [Number(req.params.id)]);
      console.log('[sidebar-links] hidden #' + req.params.id + ' by ' + email);
      res.json({ ok: true });
    } catch (e) {
      console.error('[sidebar-links] delete: ' + e.message);
      res.status(500).json({ error: e.message });
    }
  });
}

module.exports = { ensureTable, mount };
