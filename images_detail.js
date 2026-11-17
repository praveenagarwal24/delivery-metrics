// images_detail.js — on-demand per-VIN drill-down for the Images "Who pulled Fulfilment & SLA down" block.
//
// The three cards there show per-enterprise / per-issue COUNTS (from sql/images_ent.sql). Clicking a row
// asks this endpoint for the underlying VINs. To guarantee the VIN list matches the card's numbers exactly,
// we DERIVE the query from images_ent.sql itself: reuse its `WITH … base` chain (the per-SKU logic, shared
// with images_vin.sql) and swap the final aggregation for a per-SKU SELECT. So the base can never drift.
//
// Safety: one enterprise/issue + one period + the active region/source/segment filters, LIMIT-bounded, cached
// briefly, single attempt (no retry) — the base scan is the same 4-month window the 15-min refresh already runs.
const fs = require('fs');
const path = require('path');

// col (images_ent iss_*) -> base.issue string. Must match sql/images_ent.sql's issue multiIf and the page's ENT_ISSUES.
const ISSUE_BY_COL = {
  iss_no_push: 'QC done, feed never pushed',
  iss_wait_qc: 'Processed, waiting in QC',
  iss_proc_open: 'Processing not finished',
  iss_failed: 'Processing failed',
  iss_done_no_record: 'Marked Done, no processing/QC record',
  iss_not_started: 'Not started',
  iss_other: 'Other'
};

const MAX_ROWS = 5000;

// Read images_ent.sql once and keep the "WITH … base AS (…)," prefix (everything before ent_name).
let BASE_CTES = null;
function baseCTEs() {
  if (BASE_CTES) return BASE_CTES;
  const src = fs.readFileSync(path.join(__dirname, 'sql', 'images_ent.sql'), 'utf8');
  // The CTE block starts at the standalone "WITH" line (inside the outer "FROM (") — NOT the first
  // "WITH" in the file, which appears in a top comment ("the WITH ... base part is a copy of ...").
  const mw = /(^|\n)WITH[ \t]*\n/.exec(src);
  const w = mw ? mw.index + (mw[1] ? 1 : 0) : -1;
  const e = src.indexOf('ent_name AS (');
  const slice = w >= 0 && e > w ? src.slice(w, e) : '';
  if (!slice || !/^WITH[ \t]*\n/.test(slice) || slice.indexOf('SELECT sort_group') >= 0
      || !slice.includes('base AS (') || !slice.includes('sku_raw AS ('))
    throw new Error('images_detail: could not extract base CTEs from images_ent.sql');
  BASE_CTES = slice; // ends with "...),\n"
  return BASE_CTES;
}

function sqlStr(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }         // escape a string literal
function inList(arr) { return '(' + arr.map(sqlStr).join(', ') + ')'; }

// A tight lower bound for the base scan, just below the clicked period (+1-period buffer for the
// v2 cycle_start vs created edge). Replaces images_ent's fixed 4-month window so one-period
// drill-downs don't rescan 4 months. Must stay <= the period start or the VIN list would under-count.
function windowStartExpr(gran, per) {
  if (gran === 'month') {
    if (per === 'MTD') return 'addMonths(toStartOfMonth(today()), -1)';
    const m = /^M-(\d+)$/.exec(per); if (m) return 'addMonths(toStartOfMonth(today()), -' + (Number(m[1]) + 1) + ')';
  } else if (gran === 'week') {
    const m = /^W-(\d+)$/.exec(per); if (m) return 'toStartOfWeek(today(), 1) - INTERVAL ' + (Number(m[1]) + 1) + ' WEEK';
  } else if (gran === 'day') {
    const m = /^D-(\d+)$/.exec(per); if (m) return 'today() - ' + (Number(m[1]) + 2);
  }
  throw new Error('bad period/granularity');
}

// Build the CH filter for the clicked period, matching images_ent's created_week/month/day bucketing.
function periodFilter(gran, per) {
  if (gran === 'month') {
    if (per === 'MTD') return 'b.created_month = toStartOfMonth(today())';
    const m = /^M-(\d+)$/.exec(per); if (m) return 'b.created_month = addMonths(toStartOfMonth(today()), -' + Number(m[1]) + ')';
  } else if (gran === 'week') {
    const m = /^W-(\d+)$/.exec(per); if (m) return 'b.created_week = toStartOfWeek(today(), 1) - INTERVAL ' + Number(m[1]) + ' WEEK';
  } else if (gran === 'day') {
    const m = /^D-(\d+)$/.exec(per); if (m) return 'b.created_day = today() - ' + Number(m[1]);
  }
  throw new Error('bad period/granularity');
}

function buildSQL(q) {
  const gran = String(q.gran || '');
  if (['month', 'week', 'day'].indexOf(gran) < 0) throw new Error('bad gran');
  const kind = String(q.kind || '');
  if (['ful', 'sla', 'iss'].indexOf(kind) < 0) throw new Error('bad kind');

  const where = ['b.has_input', periodFilter(gran, String(q.per || ''))];

  if (kind === 'iss') {
    const issue = ISSUE_BY_COL[String(q.issue || '')];
    if (!issue) throw new Error('bad issue');
    where.push('NOT b.is_delivered', 'b.issue = ' + sqlStr(issue));
  } else {
    const ent = String(q.ent || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(ent)) throw new Error('bad enterprise id');
    where.push('b.enterprise_id = ' + sqlStr(ent));
    if (kind === 'ful') where.push('NOT b.is_delivered');
    else where.push('b.tat_hrs > 6'); // sla: over-6h breaches (delivered SKUs only, matching card 'breached')
  }

  // active filters from the page (same semantics as entTopData)
  const regions = (q.regions ? String(q.regions).split(',') : []).filter(Boolean);
  if (regions.length) where.push('b.region IN ' + inList(regions));
  const sources = (q.sources ? String(q.sources).split('~') : []).filter(Boolean); // '~' sep: source labels may contain commas
  if (sources.length) where.push('b.source IN ' + inList(sources));
  const segment = String(q.segment || '');
  if (segment && segment !== 'All') where.push("ifNull(b.customer_segment, 'Unknown') = " + sqlStr(segment));

  const order = kind === 'sla' ? 'tat_hrs DESC' : 'cycle_start ASC';

  // Narrow the base scan to just the clicked period (big speedup vs the fixed 4-month window).
  const ws = windowStartExpr(gran, String(q.per || ''));
  let cte = baseCTEs();
  const WS_SRC = 'toStartOfMonth(today() - INTERVAL 4 MONTH)';
  if (cte.indexOf(WS_SRC) < 0) throw new Error('images_detail: window_start marker not found');
  cte = cte.replace(WS_SRC, '(' + ws + ')');

  return cte + `
ent_name AS (
  SELECT enterprise_id, any(name) AS enterprise
  FROM eventila.enterprise_details FINAL
  WHERE _peerdb_is_deleted = 0 AND enterprise_id IN (SELECT enterprise_id FROM ent)
  GROUP BY enterprise_id
)
SELECT
  sr.dealerVinId                         AS vin,
  b.sku_id                               AS sku_id,
  ifNull(n.enterprise, b.enterprise_id)  AS enterprise,
  b.region                               AS region,
  b.source                               AS source,
  ifNull(b.customer_segment, 'Unknown')  AS segment,
  formatDateTime(b.received_at, '%Y-%m-%d %H:%i', 'Asia/Kolkata') AS cycle_start,
  if(b.qc_done_at IS NULL, '', formatDateTime(b.qc_done_at, '%Y-%m-%d %H:%i', 'Asia/Kolkata')) AS qc_done_at,
  if(b.sentAt IS NULL, '', formatDateTime(b.sentAt, '%Y-%m-%d %H:%i', 'Asia/Kolkata')) AS delivered_at,
  b.is_delivered                         AS delivered,
  if(b.tat_hrs IS NULL, NULL, round(b.tat_hrs, 2)) AS tat_hrs,
  b.issue                                AS issue
FROM base AS b
LEFT JOIN sku_raw AS sr ON sr.sku_id = b.sku_id
LEFT JOIN ent_name AS n ON n.enterprise_id = b.enterprise_id
WHERE ` + where.join('\n  AND ') + `
ORDER BY ` + order + `
LIMIT ` + MAX_ROWS;
}

// ---- Hourly view of one day (Daily mode: click D-n on a card) ----
// Same base and same filters as the cards; groups the clicked day's SKUs by the hour of the timestamp the day is
// bucketed on (V2 clock start, V1 SKU created). Days are UTC days, so the 24 hours run 05:30 -> 05:29 IST and
// the hours add up exactly to the day's point. Formulas = images_vin: fulfilment = delivered / received
// (has_input), SLA = 100 - breached / sla_checked, P95/P99 = exact quantiles of tat_hrs (delivered SKUs).
function commonFilters(q, where) {
  const regions = (q.regions ? String(q.regions).split(',') : []).filter(Boolean);
  if (regions.length) where.push('b.region IN ' + inList(regions));
  const sources = (q.sources ? String(q.sources).split('~') : []).filter(Boolean);
  if (sources.length) where.push('b.source IN ' + inList(sources));
  const segment = String(q.segment || '');
  if (segment && segment !== 'All') where.push("ifNull(b.customer_segment, 'Unknown') = " + sqlStr(segment));
}
function buildHoursSQL(q) {
  const per = String(q.per || '');
  const m = /^D-([1-7])$/.exec(per);
  if (!m) throw new Error('bad day');
  const where = ['b.created_day = today() - ' + Number(m[1])];
  commonFilters(q, where);
  let cte = baseCTEs();
  const WS_SRC = 'toStartOfMonth(today() - INTERVAL 4 MONTH)';
  if (cte.indexOf(WS_SRC) < 0) throw new Error('images_detail: window_start marker not found');
  cte = cte.replace(WS_SRC, '(' + windowStartExpr('day', per) + ')');
  return cte + `
hours AS (
  SELECT
    grouping(h) = 1                                        AS is_total,
    h,
    countIf(b.has_input)                                   AS total_in,
    countIf(b.has_input AND b.is_delivered)                AS total_out,
    countIf(b.sla_eligible)                                AS sla_checked,
    countIf(b.is_breach)                                   AS sla_breached,
    countIf(b.tat_hrs IS NOT NULL)                         AS tat_measured,
    countIf(b.tat_hrs > 6)                                 AS tat_over_sla,
    quantileExactIf(0.95)(b.tat_hrs, b.tat_hrs IS NOT NULL) AS q95,
    quantileExactIf(0.99)(b.tat_hrs, b.tat_hrs IS NOT NULL) AS q99
  FROM (SELECT *, toStartOfHour(bucket_at) AS h FROM base) AS b
  WHERE ` + where.join('\n    AND ') + `
  GROUP BY GROUPING SETS ((h), ())
)
SELECT
  is_total,
  if(is_total, 'Whole day', formatDateTime(h, '%H:%i', 'Asia/Kolkata') || '–' || formatDateTime(h + INTERVAL 59 MINUTE, '%H:%i', 'Asia/Kolkata')) AS hour_ist,
  if(is_total, '', formatDateTime(h, '%Y-%m-%d', 'Asia/Kolkata')) AS date_ist,
  total_in, total_out,
  round(total_out * 100.0 / nullIf(total_in, 0), 2)              AS fulfilment_pct,
  sla_checked, sla_breached,
  round(100.0 - sla_breached * 100.0 / nullIf(sla_checked, 0), 2) AS sla_pct,
  tat_measured, tat_over_sla,
  if(tat_measured = 0, NULL, round(q95, 2))                       AS p95_tat_hrs,
  if(tat_measured = 0, NULL, round(q99, 2))                       AS p99_tat_hrs
FROM hours
ORDER BY is_total, h`;
}

// Mount GET /api/images/vins. `live` is the live.js module (runClickHouse). Registered AFTER the auth/page gate.
function mount(app, config, live) {
  const cache = new Map(); // key -> { at, rows }
  const TTL = 5 * 60 * 1000;

  app.get('/api/images/hours', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!live.configured(config)) return res.status(503).json({ error: 'ClickHouse not configured' });
    let sql;
    try { sql = buildHoursSQL(req.query); }
    catch (e) { return res.status(400).json({ error: 'Bad request: ' + e.message }); }
    const hit = cache.get(sql);
    if (hit && Date.now() - hit.at < TTL) return res.json({ rows: hit.rows, cached: true });
    try {
      const j = await live.runClickHouse(config, sql); // single attempt, no retry
      const names = (j.meta || []).map(function (m) { return m.name; });
      const rows = (j.data || []).map(function (row) {
        const o = {}; names.forEach(function (nm, i) { o[nm] = row[i]; }); return o;
      });
      cache.set(sql, { at: Date.now(), rows: rows });
      if (cache.size > 200) cache.delete(cache.keys().next().value);
      res.json({ rows: rows });
    } catch (e) {
      console.error('[images-hours] query failed:', e.message);
      res.status(502).json({ error: 'Could not load the hourly view. Try again shortly.' });
    }
  });

  app.get('/api/images/vins', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!live.configured(config)) return res.status(503).json({ error: 'ClickHouse not configured' });
    let sql;
    try { sql = buildSQL(req.query); }
    catch (e) { return res.status(400).json({ error: 'Bad request: ' + e.message }); }

    const key = sql;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL) return res.json({ rows: hit.rows, cached: true });

    try {
      const j = await live.runClickHouse(config, sql); // single attempt, no retry
      const names = (j.meta || []).map(function (m) { return m.name; });
      const rows = (j.data || []).map(function (row) {
        const o = {}; names.forEach(function (nm, i) { o[nm] = row[i]; }); return o;
      });
      cache.set(key, { at: Date.now(), rows: rows });
      if (cache.size > 200) cache.delete(cache.keys().next().value);
      res.json({ rows: rows });
    } catch (e) {
      console.error('[images-detail] query failed:', e.message);
      res.status(502).json({ error: 'Could not load VIN details. Try again shortly.' });
    }
  });
}

module.exports = { mount: mount, buildSQL: buildSQL, buildHoursSQL: buildHoursSQL, ISSUE_BY_COL: ISSUE_BY_COL };
