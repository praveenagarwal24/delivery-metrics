/* Daily Production Costing sheet feed. The sheet's Apps Script appends rows from Metabase public CSV links; new public
 * links are no longer allowed, so further feeds come from here instead (ClickHouse, no Metabase).
 *
 *   GET /costing/bulk-qc.csv[?date=YYYY-MM-DD]   header X-Costing-Token: APP_SECRETS.COSTING_TOKEN
 *
 * Returns the same 14 columns as the sheet's 'output' tab (Hourly_Date ... Sum_Target), one row per hour x QC x
 * enterprise, for one IST day: yesterday by default (same day the other 4 sheet cards return), or ?date= to backfill.
 * Hourly_Date is already the IST date as dd-MMM-yyyy, so the script's ISO-date conversion leaves it alone.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const live = require('./live');

const SQL = fs.readFileSync(path.join(__dirname, 'sql', 'costing', 'bulk_qc.sql'), 'utf8');
const COLS = ['Hourly_Date', 'Product', 'Verticle', 'Type', 'Enterprise_id', 'Enterprise', 'Team_id', 'Team_Name',
  'Dealer_Type', 'QC', 'SKU_Count', 'Images', 'Tool_Count', 'Sum_Target'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const cache = new Map();                                    // day -> { at, csv }
const TTL = 10 * 60 * 1000;

function tokenOk(config, got) {
  const want = String(config.COSTING_TOKEN || '');
  got = String(got || '');
  return want.length >= 20 && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}
function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function sheetDate(v) {                                     // '2026-11-26 20:00:00' -> '26-Nov-2026'
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  return m ? m[3] + '-' + MON[+m[2] - 1] + '-' + m[1] : String(v || '');
}

async function bulkQcCsv(config, day) {
  const dayExpr = day ? "toDate('" + day + "')" : 'toDate(now() - INTERVAL 1 DAY)';
  const key = day || 'yesterday:' + new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.csv;
  const sql = 'SELECT * FROM (\n' + SQL.split('{{DAY}}').join(dayExpr) + '\n)\nSETTINGS final = 1, max_execution_time = 120,' +
    " max_memory_usage = 10000000000, log_comment = 'ops:costing-bulk-qc'";
  const j = await live.runClickHouse(config, sql);
  const names = (j.meta || []).map(function (m) { return m.name; });
  const idx = COLS.map(function (c) { const i = names.indexOf(c); if (i < 0) throw new Error('missing column ' + c); return i; });
  const lines = [COLS.join(',')];
  (j.data || []).forEach(function (row) {
    lines.push(idx.map(function (i, k) { return csvCell(k === 0 ? sheetDate(row[i]) : row[i]); }).join(','));
  });
  const csv = lines.join('\r\n') + '\r\n';
  cache.set(key, { at: Date.now(), csv: csv });
  return csv;
}

function mountPublic(app, config) {
  app.get('/costing/bulk-qc.csv', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!tokenOk(config, req.get('x-costing-token'))) return res.status(403).type('text/plain').send('forbidden');
    const day = req.query.date ? String(req.query.date) : '';
    if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).type('text/plain').send('date must be YYYY-MM-DD');
    if (!live.configured(config)) return res.status(503).type('text/plain').send('data service is not configured');
    try {
      res.type('text/csv').send(await bulkQcCsv(config, day));
    } catch (e) {
      console.error('[costing] bulk-qc failed:', e.message);
      res.status(502).type('text/plain').send('query failed');
    }
  });
}

module.exports = { mountPublic, bulkQcCsv };
