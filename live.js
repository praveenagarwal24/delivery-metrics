'use strict';

/*
 * Images tab, live from ClickHouse.
 *
 * The Images lanes used to read Google Sheet tabs that an Apps Script filled once a day from Metabase cards
 * 12998 / 13001 / 13000 / 13272. This module runs the same SQL (sql/<tab>.sql) read-only on ClickHouse, keeps the
 * last good result in memory and refreshes it every 15 minutes, one query at a time (each takes ~15-40 s and scans
 * 4 months, so it must never run per page view). The page reads /api/sheet/<tab> in the same table shape Google's
 * gviz endpoint returns, and falls back to the sheet if this copy isn't ready.
 *
 * Needs CLICKHOUSE_URL / CLICKHOUSE_USER / CLICKHOUSE_PASSWORD in APP_SECRETS; without them configured() is false,
 * the endpoint answers 503 and the page keeps reading the sheet.
 */

const fs = require('fs');
const path = require('path');

const MIN = 60 * 1000;
const REFRESH_MS = 15 * MIN;
const RETRY_MS = 2 * MIN;
const STAGING_REFRESH_MS = 60 * MIN;
// Staging test ended 2026-11-02 (promoted to sql/): sql/staging/ is now the same logic as sql/, so it is not queried;
// /staging is served from the live tabs. Set true again when a new test goes into sql/staging/.
const STAGING_ENABLED = false;
// images_ent (2026-11-04): per-enterprise counts for the Images "Who pulled Fulfilment & SLA down" block; last, so the
// four lane tabs refresh first. ~15 s, ~4 GB.
const TABS = ['images_vin', 'images_rt', 'images_region', 'images_pipeline', 'images_ent'];
// /staging page: the same four tabs from sql/staging/ (logic under test), refreshed hourly after the live ones
// and never retried early, so the test adds as little load as possible. The live page never reads them.
const STAGING_TABS = TABS.map(function (t) { return t + '_staging'; });
const ALL_TABS = TABS.concat(STAGING_TABS);
const SQL = {};
for (const t of TABS) SQL[t] = fs.readFileSync(path.join(__dirname, 'sql', t + '.sql'), 'utf8');
for (const t of TABS) SQL[t + '_staging'] = fs.readFileSync(path.join(__dirname, 'sql', 'staging', t + '.sql'), 'utf8');

const cache = {};   // tab -> { at, cols, rows, bySource }
let lastError = null;
let refreshing = null;

function configured(config) {
  return !!(config.CLICKHOUSE_URL && config.CLICKHOUSE_USER && config.CLICKHOUSE_PASSWORD);
}

// The shared ClickHouse secret's URL may come as a bare host, host:port, or the native-protocol port (9000 / 9440);
// the HTTP interface is HTTPS on 8443, so normalise to that.
function clickhouseBase(config) {
  let raw = String(config.CLICKHOUSE_URL).trim();
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
  const u = new URL(raw);
  if (!u.port || u.port === '9000' || u.port === '9440') u.port = '8443';
  if (u.port === '8443') u.protocol = 'https:';
  return u.protocol + '//' + u.host;
}

async function runClickHouse(config, sql) {
  const base = clickhouseBase(config);
  const auth = Buffer.from(config.CLICKHOUSE_USER + ':' + config.CLICKHOUSE_PASSWORD).toString('base64');
  const r = await fetch(base + '/?default_format=JSONCompact&output_format_json_quote_64bit_integers=0&output_format_json_quote_decimals=0', {
    method: 'POST', headers: { Authorization: 'Basic ' + auth }, body: sql, signal: AbortSignal.timeout(240000)
  }).catch(function (err) {
    const c = err.cause || {};
    throw new Error('cannot reach ClickHouse at ' + base.replace(/^https?:\/\//, '') + ': ' +
      ([c.code, c.message].filter(Boolean).join(' ') || err.message));
  });
  const text = await r.text();
  if (!r.ok) throw new Error('ClickHouse ' + r.status + ': ' + text.slice(0, 300));
  return JSON.parse(text);
}

// sort_date goes out the way gviz sends a date cell ("Date(y,m0,d)"), so the page parses it exactly as before.
function toCell(name, v) {
  if (v === null || v === undefined) return null;
  if (name === 'sort_date') {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
    if (m) return { v: 'Date(' + Number(m[1]) + ',' + (Number(m[2]) - 1) + ',' + Number(m[3]) + ')' };
  }
  return { v: v };
}

async function refreshTab(config, tab) {
  const j = await runClickHouse(config, SQL[tab]);
  const names = j.meta.map(function (m) { return m.name; });
  const cols = names.map(function (n) {
    return { id: n, label: n, type: /Int|Float|Decimal/.test(j.meta[names.indexOf(n)].type) ? 'number' : 'string' };
  });
  const rows = j.data.map(function (row) { return { c: row.map(function (v, i) { return toCell(names[i], v); }) }; });
  const si = names.indexOf('source_set');
  const bySource = {};
  if (si >= 0) rows.forEach(function (r) { const k = r.c[si] ? r.c[si].v : ''; (bySource[k] = bySource[k] || []).push(r); });
  cache[tab] = { at: Date.now(), cols: cols, rows: rows, bySource: si >= 0 ? bySource : null };
}

// One tab at a time, so a refresh never runs four heavy scans on the cluster at once. Resolves to the tabs that failed.
function refreshTabs(config, tabs) {
  if (refreshing) return refreshing;
  refreshing = (async function () {
    const failed = [];
    for (const tab of tabs) {
      const t0 = Date.now();
      try {
        await refreshTab(config, tab);
        console.log('[live] ' + tab + ' refreshed in ' + Math.round((Date.now() - t0) / 1000) + ' s, ' + cache[tab].rows.length + ' rows');
      } catch (e) {
        failed.push(tab);
        lastError = tab + ': ' + e.message;
        console.error('[live] ' + tab + ' failed: ' + e.message);
      }
    }
    if (!failed.length) lastError = null;
    return failed;
  })().finally(function () { refreshing = null; });
  return refreshing;
}

// Every 15 min refresh all tabs; when some fail, retry just those after 2 min (the rest keep their copy).
function start(config) {
  if (!configured(config)) {
    console.warn('[live] CLICKHOUSE_* not in APP_SECRETS: the Images tab keeps reading the Google Sheet');
    return;
  }
  let nextFull = 0;
  let nextStaging = 0;
  const loop = function (tabs) {
    if (Date.now() >= nextFull) { tabs = TABS; nextFull = Date.now() + REFRESH_MS; }
    if (STAGING_ENABLED && Date.now() >= nextStaging) { tabs = tabs.concat(STAGING_TABS); nextStaging = Date.now() + STAGING_REFRESH_MS; }
    refreshTabs(config, tabs).then(function (failed) {
      failed = failed.filter(function (t) { return STAGING_TABS.indexOf(t) < 0; });   // staging waits for its next hour
      setTimeout(function () { loop(failed); }, failed.length ? RETRY_MS : Math.max(0, nextFull - Date.now()));
    });
  };
  loop(TABS);
}

// The gviz-shaped table for a tab: all rows, only one source_set's rows, or just the columns (limit 0).
function table(tab, opts) {
  if (!STAGING_ENABLED && STAGING_TABS.indexOf(tab) >= 0) tab = tab.replace(/_staging$/, '');
  const c = cache[tab];
  if (!c) return null;
  let rows = c.rows;
  if (opts.limit0) rows = [];
  else if (opts.sourceSet != null && c.bySource) rows = c.bySource[opts.sourceSet] || [];
  return { cols: c.cols, rows: rows, updated: new Date(c.at).toISOString() };
}

function status() {
  const s = { refreshing: !!refreshing, lastError: lastError, tabs: {} };
  ALL_TABS.forEach(function (t) { s.tabs[t] = cache[t] ? { updated: new Date(cache[t].at).toISOString(), rows: cache[t].rows.length } : null; });
  return s;
}

module.exports = { TABS: TABS, STAGING_TABS: STAGING_TABS, ALL_TABS: ALL_TABS, configured: configured, start: start, table: table, status: status, runClickHouse: runClickHouse };
