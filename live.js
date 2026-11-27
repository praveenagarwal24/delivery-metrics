'use strict';

/*
 * Images tab, live from ClickHouse.
 *
 * The Images lanes used to read Google Sheet tabs that an Apps Script filled once a day from Metabase cards
 * 12998 / 13001 / 13000 / 13272. This module runs the same SQL (sql/<tab>.sql) read-only on ClickHouse, keeps the
 * last good result in memory and refreshes it ON VIEW (2026-11-18, after the infra load report: was every 15 min, 24/7,
 * ~120 runs/day, 5-13 GB each): a refresh starts only when someone opens the dashboard and the copy is older than
 * 60 min (or missing), or when someone presses Refresh data (15-min cooldown). One refresh at a time, one query at a
 * time; failed tabs are retried on a later view, at most every 10 min. Nights/weekends with no viewers cost nothing. The page reads /api/sheet/<tab> in the same table shape Google's
 * gviz endpoint returns, and falls back to the sheet if this copy isn't ready.
 *
 * Needs CLICKHOUSE_URL / CLICKHOUSE_USER / CLICKHOUSE_PASSWORD in APP_SECRETS; without them configured() is false,
 * the endpoint answers 503 and the page keeps reading the sheet.
 */

const fs = require('fs');
const path = require('path');

const MIN = 60 * 1000;
const STALE_MS = 60 * MIN;          // a view refreshes data older than this
const MANUAL_COOLDOWN_MS = 15 * MIN; // Refresh data button: at most one forced refresh per 15 min
const RETRY_MS = 10 * MIN;           // a tab that failed is retried on a later view, not sooner than this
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

// Memory settings for every live query (Nov 2026, ClickHouse 32 GiB replicas + per-query memory cap). They change how
// ClickHouse runs a query, never what it returns: fewer threads, smaller blocks, GROUP BY / ORDER BY spill to disk past
// 4 GB. Measured on sql/images_vin.sql (delivery login settings, final=1): 15.1 GB / 23 s -> 10.1 GB / 93 s, same 15,203
// rows. images_vin still needs its region/source-set step restructured to get well under 10 GB (see the PR).
const CH_MEMORY_SETTINGS = 'max_threads=8&max_block_size=8192'
  + '&max_bytes_before_external_group_by=4000000000&max_bytes_before_external_sort=4000000000';

async function runClickHouse(config, sql, opts) {
  const base = clickhouseBase(config);
  const auth = Buffer.from(config.CLICKHOUSE_USER + ':' + config.CLICKHOUSE_PASSWORD).toString('base64');
  const r = await fetch(base + '/?default_format=JSONCompact&output_format_json_quote_64bit_integers=0&output_format_json_quote_decimals=0' + (opts && opts.noMemorySettings ? '' : '&' + CH_MEMORY_SETTINGS), {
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

// Streams a TabSeparatedWithNames result line by line (no whole-body string, no JSON.parse of a big result), for
// large results kept in compact typed arrays (ai_accuracy.js). onHeader(names) once, then onRow(fields) per row;
// \N becomes '' and TSV escapes are undone.
function tsvUnescape(v) {
  if (v === '\\N') return '';
  if (v.indexOf('\\') < 0) return v;
  return v.replace(/\\(.)/g, function (m, c) { return c === 't' ? '\t' : c === 'n' ? '\n' : c === 'r' ? '\r' : c === '0' ? '\0' : c; });
}
async function streamClickHouse(config, sql, onHeader, onRow) {
  const base = clickhouseBase(config);
  const auth = Buffer.from(config.CLICKHOUSE_USER + ':' + config.CLICKHOUSE_PASSWORD).toString('base64');
  const r = await fetch(base + '/?default_format=TabSeparatedWithNames', {
    method: 'POST', headers: { Authorization: 'Basic ' + auth }, body: sql, signal: AbortSignal.timeout(240000)
  }).catch(function (err) {
    const c = err.cause || {};
    throw new Error('cannot reach ClickHouse at ' + base.replace(/^https?:\/\//, '') + ': ' +
      ([c.code, c.message].filter(Boolean).join(' ') || err.message));
  });
  if (!r.ok) throw new Error('ClickHouse ' + r.status + ': ' + (await r.text()).slice(0, 300));
  const reader = r.body.getReader(), dec = new TextDecoder('utf-8');
  let rest = '', header = null, rows = 0;
  const line = function (l) {
    if (!l) return;
    const f = l.split('\t');
    if (!header) { header = f; onHeader(f); return; }
    if (f.length !== header.length) {   // ClickHouse reports an error that happens mid-stream inside the body
      if (/DB::Exception/.test(l)) throw new Error('ClickHouse: ' + l.slice(0, 300));
      return;
    }
    for (let i = 0; i < f.length; i++) f[i] = tsvUnescape(f[i]);
    onRow(f); rows++;
  };
  for (;;) {
    const x = await reader.read();
    if (x.done) break;
    const text = rest + dec.decode(x.value, { stream: true });
    let start = 0, nl;
    while ((nl = text.indexOf('\n', start)) >= 0) { line(text.slice(start, nl)); start = nl + 1; }
    rest = text.slice(start);
  }
  line(rest + dec.decode());
  return rows;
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

// A tab whose SQL has {{SLICE}} (images_vin) is run once per slice and the rows concatenated in this order, which is
// the SQL's own ORDER BY (sort_group, then sort_date DESC): same rows as one run, at ~6 GB per run instead of ~15 GB.
// The month periods must match the SQL's HAVING (last 4 months + MTD).
const IMAGES_VIN_SLICES = [
  'sort_group = 0',
  "sort_group = 1 AND period = 'MTD'",
  "sort_group = 1 AND period = 'M-1'",
  "sort_group = 1 AND period = 'M-2'",
  "sort_group = 1 AND period = 'M-3'",
  "sort_group = 1 AND period = 'M-4'",
  'sort_group = 2',
];
// Tabs that run WITHOUT the per-query memory settings. For these two the settings (#98) backfired: both explode each
// SKU into source sets, and with max_threads=8 / small blocks / spill they used far more memory and time.
//   images_rt:     7.6 GB / 30 s before #98 -> 11.8 GB / 284 s after (5 failures, past the 240 s timeout)
//   images_region: 7.9 GB / 30 s before #98 -> killed at 15 GB on all 36 runs after
// Without the settings both are back to ~8 GB, inside the 10 GB per-query cap.
const NO_MEMORY_SETTINGS_TABS = ['images_rt', 'images_rt_staging', 'images_region', 'images_region_staging'];
async function runTabSql(config, sql, tab) {
  if (sql.indexOf('{{SLICE}}') < 0) {
    return runClickHouse(config, sql, { noMemorySettings: NO_MEMORY_SETTINGS_TABS.indexOf(tab) >= 0 });
  }
  let out = null;
  for (const slice of IMAGES_VIN_SLICES) {
    // No memory settings here: slicing already keeps each run ~6.5 GB, and the settings made each slice 3-5x slower
    // (75-133 s instead of ~25 s), too close to the 240 s timeout for 7 runs in a row.
    const j = await runClickHouse(config, sql.split('{{SLICE}}').join(slice), { noMemorySettings: true });
    if (!out) out = j; else out.data = out.data.concat(j.data);
  }
  return out;
}
async function refreshTab(config, tab) {
  const j = await runTabSql(config, SQL[tab], tab);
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

// No timer: refreshes are started by ensureFresh() (page views) and refreshNow() (Refresh data button).
let lastStart = 0;          // when the last refresh began
let lastManual = 0;         // when the last forced refresh began
let lastAttempt = {};       // tab -> when it was last tried
function start(config) {
  if (!configured(config)) {
    console.warn('[live] CLICKHOUSE_* not in APP_SECRETS: the Images tab keeps reading the Google Sheet');
    return;
  }
  console.log('[live] refresh on view: data older than ' + (STALE_MS / MIN) + ' min is refreshed when someone opens the dashboard');
}
function staleTabs() {
  const now = Date.now();
  return TABS.filter(function (t) {
    const c = cache[t];
    const old = !c || now - c.at > STALE_MS;
    return old && (!lastAttempt[t] || now - lastAttempt[t] > RETRY_MS);
  });
}
function kick(config, tabs, why) {
  if (!tabs.length || refreshing) return false;
  lastStart = Date.now();
  tabs.forEach(function (t) { lastAttempt[t] = lastStart; });
  console.log('[live] refresh (' + why + '): ' + tabs.join(', '));
  refreshTabs(config, tabs).catch(function () {});
  return true;
}
// Page view: refresh in the background if any tab is older than 60 min (or missing). Never blocks the request.
function ensureFresh(config) {
  if (!configured(config)) return false;
  return kick(config, staleTabs(), 'view');
}
// Refresh data button: refresh everything unless one is running or the last forced one was < 15 min ago.
function refreshNow(config) {
  if (!configured(config)) return { started: false, reason: 'not configured' };
  if (refreshing) return { started: false, reason: 'running' };
  const wait = lastManual + MANUAL_COOLDOWN_MS - Date.now();
  if (wait > 0) return { started: false, reason: 'cooldown', retryInMin: Math.ceil(wait / MIN) };
  lastManual = Date.now();
  return { started: kick(config, TABS.slice(), 'manual'), reason: 'started' };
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
  const s = { refreshing: !!refreshing, lastError: lastError, lastStart: lastStart ? new Date(lastStart).toISOString() : null, tabs: {} };
  ALL_TABS.forEach(function (t) { s.tabs[t] = cache[t] ? { updated: new Date(cache[t].at).toISOString(), rows: cache[t].rows.length } : null; });
  return s;
}

module.exports = { TABS: TABS, STAGING_TABS: STAGING_TABS, ALL_TABS: ALL_TABS, configured: configured, start: start, table: table, status: status, runClickHouse: runClickHouse, streamClickHouse: streamClickHouse, ensureFresh: ensureFresh, refreshNow: refreshNow };
