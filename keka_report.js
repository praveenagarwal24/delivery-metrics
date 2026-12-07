'use strict';
/* Keka attendance report: a read-only view of the RDS table keka_daily_status.
 * Page:  GET /qc_team_performance/keka-report            (HTML)
 * Data:  GET /qc_team_performance/keka-report/api/rows?from=YYYY-MM-DD&to=YYYY-MM-DD
 * Both paths start with /qc_team_performance, so server.js's per-page gate treats
 * them as the 'qc' page: only people on the QC access list can open them.
 * Reads only (SELECT); the table is loaded separately by the Keka sync (keka_sync login). */
const fs = require('fs');
const path = require('path');
const kekaSync = require('./keka_sync');

const BASE = '/qc_team_performance/keka-report';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ROWS = 50000;
const DEFAULT_SKIP = 'E005,E112,E154,E155,E253,E488,E6206,E708,E725';

function mount(app, config, getPool) {
  app.get([BASE, BASE + '/'], function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.type('html').send(fs.readFileSync(path.join(__dirname, 'tools', 'keka_report.html'), 'utf8'));
  });

  app.get(BASE + '/api/status', function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.json({
      lastSync: kekaSync.lastSyncAt(),
      lastError: kekaSync.lastError(),
      lastRunAt: kekaSync.lastRunAt(),
    });
  });

  app.post(BASE + '/api/sync', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!config.KEKA_CLIENT_ID || !config.KEKA_CLIENT_SECRET || !config.KEKA_API_KEY) {
      return res.status(503).json({ error: 'Keka API credentials are not configured.' });
    }
    try {
      await kekaSync.run(config);
      var err = kekaSync.lastError();
      if (err) {
        res.json({ ok: false, error: err, lastSync: kekaSync.lastSyncAt(), lastRunAt: kekaSync.lastRunAt() });
      } else {
        res.json({ ok: true, lastSync: kekaSync.lastSyncAt() });
      }
    } catch (e) {
      console.error('[keka-report] sync trigger failed:', e && e.message);
      res.status(500).json({ error: 'Sync failed: ' + (e && e.message) });
    }
  });

  app.get(BASE + '/api/rows', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const pool = getPool();
    if (!pool) return res.status(503).json({ error: 'RDS is not configured.' });
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if ((from && !DATE_RE.test(from)) || (to && !DATE_RE.test(to))) {
      return res.status(400).json({ error: 'from/to must be YYYY-MM-DD.' });
    }
    try {
      const skip = (config.KEKA_SYNC_SKIP || DEFAULT_SKIP).split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      const skipPh = skip.map(function (_, i) { return '$' + (i + 3); });
      const bounds = await pool.query('SELECT min(status_date)::text AS min, max(status_date)::text AS max, count(*)::int AS n FROM keka_daily_status');
      const lo = from || '1900-01-01', hi = to || '2999-12-31';
      const r = await pool.query(
        "SELECT status_date::text AS d, emp_no, emp_name AS name, status, " +
        "to_char(in_time,'HH24:MI') AS tin, premise_in AS prem, to_char(out_time,'HH24:MI') AS tout, email " +
        'FROM keka_daily_status WHERE status_date BETWEEN $1::date AND $2::date ' +
        'AND emp_no NOT IN (' + skipPh.join(',') + ') ' +
        'ORDER BY status_date DESC, emp_name, emp_no LIMIT ' + MAX_ROWS, [lo, hi].concat(skip));
      res.json({ rows: r.rows, min: bounds.rows[0].min, max: bounds.rows[0].max, total: bounds.rows[0].n, truncated: r.rows.length >= MAX_ROWS, lastSync: kekaSync.lastSyncAt(), lastError: kekaSync.lastError(), lastRunAt: kekaSync.lastRunAt() });
    } catch (e) {
      console.error('[keka-report] query failed: ' + (e && e.message));
      res.status(500).json({ error: 'Query failed: ' + (e && e.message) });
    }
  });
}

module.exports = { mount: mount, BASE: BASE };
