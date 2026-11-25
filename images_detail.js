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

const MAX_ROWS = 20000; // the page shows the first rows; the CSV has all of them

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

// CS POC from aggregated_data.aggregated_product_line_details: the Studio AI POC(s), else any product line's.
// keyCol = enterprise_id (cards) or team_id (VIN list, per rooftop). Several distinct POCs are joined with ", ".
function csPocSQL(keyCol, where) {
  return `SELECT ${keyCol}, arrayStringConcat(arraySort(if(length(s) > 0, s, a)), ', ') AS cs_poc
  FROM (
    SELECT ${keyCol},
           groupUniqArrayIf(assumeNotNull(cs_poc_email), ifNull(cs_poc_email, '') != '' AND product_line_name = 'studioAi') AS s,
           groupUniqArrayIf(assumeNotNull(cs_poc_email), ifNull(cs_poc_email, '') != '') AS a
    FROM aggregated_data.aggregated_product_line_details FINAL
    ${where || ''}
    GROUP BY ${keyCol}
  )`;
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
  if (['ful', 'sla', 'iss', 'cfg', 'vpo'].indexOf(kind) < 0) throw new Error('bad kind');

  const where = ['b.has_input', periodFilter(gran, String(q.per || ''))];

  if (kind === 'iss') {
    const issue = ISSUE_BY_COL[String(q.issue || '')];
    if (!issue) throw new Error('bad issue');
    where.push('NOT b.is_delivered', 'b.issue = ' + sqlStr(issue));
  } else {
    // ent '*' = every enterprise (the card's headline "N not delivered" / "N over 6h" count).
    const ent = String(q.ent || '');
    if (ent !== '*') {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(ent)) throw new Error('bad enterprise id');
      where.push('b.enterprise_id = ' + sqlStr(ent));
    }
    if (kind === 'ful') where.push('NOT b.is_delivered');
    else if (kind === 'cfg') where.push('b.is_cfg'); // Config not set: counted as delivered, the feed filter excludes them
    else if (kind === 'vpo') where.push('b.is_vpo'); // VIN push off: counted as delivered, push switched off on the VIN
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
  // The real VIN and the rooftop for the list (drill only; the cards' query is untouched).
  const SR_SRC = 's.dealerVinId AS dealerVinId,';
  if (cte.indexOf(SR_SRC) < 0) throw new Error('images_detail: sku_raw marker not found');
  cte = cte.replace(SR_SRC, SR_SRC + ' s.vin AS vin_raw, s.sku_name AS sku_name,');

  return cte + `
cs_team AS (
  ` + csPocSQL('team_id', 'WHERE team_id IN (SELECT team_id FROM rooftops)') + `
),
team_name AS (
  SELECT team_id, any(team_name) AS rooftop
  FROM eventila.enterprise_team_details FINAL
  WHERE _peerdb_is_deleted = 0 AND team_id IN (SELECT team_id FROM rooftops)
  GROUP BY team_id
),
ent_name AS (
  SELECT enterprise_id, any(name) AS enterprise
  FROM eventila.enterprise_details FINAL
  WHERE _peerdb_is_deleted = 0 AND enterprise_id IN (SELECT enterprise_id FROM ent)
  GROUP BY enterprise_id
)
SELECT
  coalesce(nullIf(sr.vin_raw, ''), nullIf(sr.sku_name, ''), sr.dealerVinId) AS vin,
  b.sku_id                               AS sku_id,
  ifNull(n.enterprise, b.enterprise_id)  AS enterprise,
  ifNull(t.rooftop, '')                  AS rooftop,
  ifNull(c.cs_poc, '')                   AS cs_poc,
  b.region                               AS region,
  b.source                               AS source,
  ifNull(b.customer_segment, 'Unknown')  AS segment,
  formatDateTime(b.received_at, '%Y-%m-%d %H:%i', 'Asia/Kolkata') AS cycle_start,
  if(b.qc_done_at IS NULL, '', formatDateTime(b.qc_done_at, '%Y-%m-%d %H:%i', 'Asia/Kolkata')) AS qc_done_at,
  if(b.sentAt IS NULL, '', formatDateTime(b.sentAt, '%Y-%m-%d %H:%i', 'Asia/Kolkata')) AS delivered_at,
  b.is_delivered                         AS delivered,
  if(b.tat_hrs IS NULL, NULL, round(b.tat_hrs, 2)) AS tat_hrs,
  b.issue                                AS issue,
  b.cfg_reason                           AS cfg_reason
FROM base AS b
LEFT JOIN sku_raw AS sr ON sr.sku_id = b.sku_id
LEFT JOIN ent_name AS n ON n.enterprise_id = b.enterprise_id
LEFT JOIN team_name AS t ON t.team_id = sr.team_id
LEFT JOIN cs_team AS c ON c.team_id = sr.team_id
WHERE ` + where.join('\n  AND ') + `
ORDER BY ` + order + `
LIMIT ` + MAX_ROWS + `
SETTINGS max_memory_usage = 10000000000, max_execution_time = 120, log_comment = 'delivery:vin-drill'`;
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
    quantileExactIf(0.99)(b.tat_hrs, b.tat_hrs IS NOT NULL) AS q99,
    -- the red cells' SKUs (click "Over 6h" / Fulfilment < 100% to expand): [sku_id, source, received, delivered, tat_hrs, issue]
    groupArrayIf(300)(tuple(b.sku_id, b.source, toUnixTimestamp(toDateTime(ifNull(b.received_at, b.bucket_at))),
        toUnixTimestamp(toDateTime(ifNull(b.sentAt, toDateTime(0)))), round(ifNull(b.tat_hrs, 0), 2), b.issue), b.is_breach) AS breach_list,
    groupArrayIf(300)(tuple(b.sku_id, b.source, toUnixTimestamp(toDateTime(ifNull(b.received_at, b.bucket_at))),
        toUnixTimestamp(toDateTime(0)), toFloat64(0), b.issue), b.has_input AND NOT b.is_delivered) AS undel_list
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
  if(tat_measured = 0, NULL, round(q99, 2))                       AS p99_tat_hrs,
  if(is_total, 0, toUnixTimestamp(h))                             AS h_ts,
  if(is_total, [], breach_list)                                   AS breach_list,
  if(is_total, [], undel_list)                                    AS undel_list
FROM hours
ORDER BY is_total, h`;
}

// ---- Why a VIN was late / is still open: split its time into stages from eventila.sku_activity_log ----
// Status -> stage. 'Done' is resolved by what follows: QC events later -> QC queue, otherwise Publishing.
const STAGES = ['Processing queue', 'Processing', 'QC queue', 'QC', 'Editing', 'Publishing'];
function stageOf(status) {
  const s = String(status || '').trim().toLowerCase();
  if (['sku_created', 'yet to start', 'in queue', 'draft', 'yet_to_upload', 'yet to upload'].indexOf(s) >= 0) return 'Processing queue';
  if (s === 'in progress') return 'Processing';
  if (s === 'done') return 'DONE';
  if (s === 'qc_unassigned' || s === 'qc_assigned') return 'QC queue';
  if (s === 'qc_inprogress') return 'QC';
  if (s.indexOf('editing') === 0) return 'Editing';
  if (s === 'qc_done') return 'Publishing';
  if (s === 'failed') return 'Processing failed';
  if (s === 'insufficientassets') return 'Waiting for input';
  if (s.indexOf('hold') >= 0) return 'On hold';
  return 'Other';
}
// evts: [{t (unix s), o (old_status), u (updated_status)}] sorted by t. recv/end: unix s. Returns hours per stage + cause.
function stagesFor(evts, recv, end, delivered, source) {
  const isQc = function (e) { const g = stageOf(e.u); return g === 'QC queue' || g === 'QC' || g === 'Editing' || String(e.u).toLowerCase() === 'qc_done'; };
  let lastQc = -1; evts.forEach(function (e, i) { if (e.t <= end && isQc(e)) lastQc = i; });
  const resolve = function (g, i) { return g === 'DONE' ? (i < lastQc ? 'QC queue' : 'Publishing') : g; };
  let state = null, si = -1, i = 0;
  for (; i < evts.length && evts[i].t <= recv; i++) { state = stageOf(evts[i].u); si = i; }
  if (state === null) { state = i < evts.length ? stageOf(evts[i].o) : (delivered ? 'Publishing' : 'Processing queue'); si = i - 1; }
  const dur = {}; let prev = recv, sentBack = false;
  const add = function (g, idx, to) { const d = Math.max(0, to - prev); if (d) { const k = resolve(g, idx); dur[k] = (dur[k] || 0) + d; } prev = Math.max(prev, to); };
  for (; i < evts.length && evts[i].t <= end; i++) {
    add(state, si + 1, evts[i].t);
    if (String(evts[i].o).toLowerCase() === 'qc_done' && String(evts[i].u).toLowerCase() === 'qc_unassigned') sentBack = true;
    state = stageOf(evts[i].u); si = i;
  }
  add(state, si + 1, end);
  const now = resolve(state, si + 1);
  const hrs = {}; Object.keys(dur).forEach(function (k) { hrs[k] = Math.round(dur[k] / 36) / 100; });
  let top = null; Object.keys(hrs).forEach(function (k) { if (top === null || hrs[k] > hrs[top]) top = k; });
  let cause = top ? top + ' (' + hrs[top].toFixed(1) + 'h)' : 'No activity recorded';
  if (top === 'Publishing' && source === 'FTP') cause = 'Publishing — waiting for FTP push (' + hrs[top].toFixed(1) + 'h)';
  if (!delivered) cause = 'Still in ' + (now === 'Publishing' ? 'Publishing (QC done, not delivered)' : now) + ' · longest: ' + cause;
  if (sentBack) cause += ' · sent back after QC';
  return { stages: hrs, cause: cause, now: delivered ? '' : now, events: evts.length };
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

  // POST /api/images/sku-stages {per:'D-n', skus:[{id, recv, sent, src}]} -> per SKU: VIN, enterprise, stage hours, cause.
  // Only the clicked hour's red SKUs (<= 300): activity log + ai_sku for those ids, bounded to a day before the
  // earliest received time. ~1 s. Cached 5 min.
  app.post('/api/images/sku-stages', require('express').json({ limit: '64kb' }), async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!live.configured(config)) return res.status(503).json({ error: 'ClickHouse not configured' });
    const b = req.body || {};
    const list = (Array.isArray(b.skus) ? b.skus : []).slice(0, 300).filter(function (x) {
      return x && /^[a-f0-9]{16,40}$/.test(String(x.id || '')) && Number(x.recv) > 1.5e9;
    });
    if (!list.length) return res.status(400).json({ error: 'Bad request: no SKUs' });
    const ids = list.map(function (x) { return String(x.id); });
    const from = Math.floor(Math.min.apply(null, list.map(function (x) { return Number(x.recv); }))) - 86400;
    const key = 'stages|' + from + '|' + ids.slice().sort().join(',');
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL) return res.json({ rows: hit.rows, cached: true });
    const idList = inList(ids);
    const SET = " SETTINGS max_execution_time = 60, max_memory_usage = 4000000000, log_comment = 'delivery:sku-stages'";
    const evSQL = 'SELECT sku_id, toUnixTimestamp(created_on) AS t, old_status, updated_status FROM eventila.sku_activity_log' +
      ' WHERE created_on >= toDateTime(' + from + ') AND sku_id IN ' + idList + ' ORDER BY sku_id, created_on' + SET;
    const nmSQL = 'WITH s AS (SELECT sku_id, any(sku_name) AS vin, any(enterprise_id) AS eid FROM eventila.ai_sku' +
      ' WHERE created_on >= toDateTime(' + (from - 86400) + ') AND sku_id IN ' + idList + ' GROUP BY sku_id)' +
      ' SELECT s.sku_id, s.vin, ifNull(nullIf(e.name, \'\'), s.eid) AS enterprise FROM s LEFT JOIN (SELECT enterprise_id, any(name) AS name' +
      ' FROM eventila.enterprise_details WHERE _peerdb_is_deleted = 0 AND enterprise_id IN (SELECT eid FROM s) GROUP BY enterprise_id) AS e' +
      ' ON e.enterprise_id = s.eid' + SET;
    try {
      const ev = await live.runClickHouse(config, evSQL);
      const nm = await live.runClickHouse(config, nmSQL);
      const byId = {}; (ev.data || []).forEach(function (r) { (byId[r[0]] = byId[r[0]] || []).push({ t: Number(r[1]), o: r[2], u: r[3] }); });
      const names = {}; (nm.data || []).forEach(function (r) { names[r[0]] = { vin: r[1], enterprise: r[2] }; });
      const nowS = Math.floor(Date.now() / 1000);
      const rows = list.map(function (x) {
        const delivered = Number(x.sent) > 0;
        const st = stagesFor(byId[x.id] || [], Number(x.recv), delivered ? Number(x.sent) : nowS, delivered, String(x.src || ''));
        const n = names[x.id] || {};
        return { sku_id: x.id, vin: n.vin || '', enterprise: n.enterprise || '', stages: st.stages, cause: st.cause, now: st.now };
      });
      cache.set(key, { at: Date.now(), rows: rows });
      if (cache.size > 200) cache.delete(cache.keys().next().value);
      res.json({ rows: rows });
    } catch (e) {
      console.error('[images-stages] query failed:', e.message);
      res.status(502).json({ error: 'Could not load VIN stages. Try again shortly.' });
    }
  });

  // GET /api/images/cs-poc -> { byEnt: { enterprise_id: "a@spyne.ai, b@spyne.ai" } }. ~7k-row table, cached 1 h.
  let csPoc = null;
  app.get('/api/images/cs-poc', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!live.configured(config)) return res.status(503).json({ error: 'ClickHouse not configured' });
    if (csPoc && Date.now() - csPoc.at < 60 * 60 * 1000) return res.json({ byEnt: csPoc.byEnt, cached: true });
    try {
      const j = await live.runClickHouse(config, csPocSQL('enterprise_id') +
        "\nSETTINGS max_memory_usage = 2000000000, max_execution_time = 60, log_comment = 'delivery:cs-poc'");
      const byEnt = {};
      (j.data || []).forEach(function (r) { if (r[1]) byEnt[r[0]] = r[1]; });
      csPoc = { at: Date.now(), byEnt: byEnt };
      res.json({ byEnt: byEnt });
    } catch (e) {
      console.error('[images-cs-poc] query failed:', e.message);
      if (csPoc) return res.json({ byEnt: csPoc.byEnt, stale: true });
      res.status(502).json({ error: 'Could not load CS POCs.' });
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

module.exports = { mount: mount, buildSQL: buildSQL, buildHoursSQL: buildHoursSQL, ISSUE_BY_COL: ISSUE_BY_COL, stagesFor: stagesFor, STAGES: STAGES };
