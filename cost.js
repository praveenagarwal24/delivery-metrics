'use strict';

/*
 * Cost from RDS (Postgres `delivery` DB).
 *
 * The dashboard's cost cards used to run a BigQuery query in the browser. The
 * data now lives in RDS, which is VPC-private, so the browser can't reach it -
 * this module runs the equivalent query server-side (the ECS task is in the VPC)
 * and returns the SAME row shape the client already consumes:
 *   { period_type, period, product, region, segment, cost, images, unpriced_images, latest }
 *
 * The three source tables (delivery_working_data, salary_sheet, arr) were copied
 * from BigQuery as-is; we don't assume the exact column casing the migration
 * produced, so column names are resolved from information_schema at runtime and
 * quoted. Values are cast defensively (text->numeric / text->date) in case a
 * column landed as text.
 */

const { Pool } = require('pg');

let pool = null;
let resolvedSql = null;   // cache the built SQL once columns are resolved

function pgConn(config) {
  const host = config.PG_HOST || config.PGHOST || config.DB_HOST;
  if (!host) return null;
  return {
    host: host,
    port: Number(config.PG_PORT || config.PGPORT || config.DB_PORT || 5432),
    database: config.PG_DATABASE || config.PGDATABASE || config.DB_NAME || 'delivery',
    user: config.PG_USER || config.PGUSER || config.DB_USER,
    password: config.PG_PASSWORD || config.PGPASSWORD || config.DB_PASSWORD,
    ssl: { rejectUnauthorized: false },   // RDS; within the VPC
    max: 4,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000
  };
}

function configured(config) { return !!pgConn(config); }

function getPool(config) {
  if (pool) return pool;
  const conn = pgConn(config);
  if (!conn) return null;
  pool = new Pool(conn);
  pool.on('error', function (e) { try { console.error('[cost] pg pool error:', e.message); } catch (_) {} });
  return pool;
}

const norm = function (s) { return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, ''); };
const q = function (name) { return '"' + String(name).replace(/"/g, '""') + '"'; };

/* Logical column -> candidate source name(s). Resolved case-insensitively. */
const WANT = {
  dwd: { table: 'delivery_working_data', cols: {
    qc: 'QC', hourly_date: 'Hourly_Date', team_id: 'Team_id',
    product: 'Product', images: 'Images', sum_target: 'Sum_Target' } },
  sal: { table: 'salary_sheet', cols: {
    email: 'Work Email', salary: 'Salary', month: 'Month' } },
  arr: { table: 'arr', cols: {
    team_id: 'Team_ID', region: 'Region',
    segment: 'Enterprise_Details___Enterprise___Customer_Segment' } }
};

async function resolveColumns(client) {
  const out = {};
  const missing = [];
  for (const g of Object.keys(WANT)) {
    const t = WANT[g].table;
    const r = await client.query(
      'SELECT column_name FROM information_schema.columns WHERE table_name = $1', [t]);
    const map = {};
    r.rows.forEach(function (row) { map[norm(row.column_name)] = row.column_name; });
    out[g] = { table: t, cols: {}, present: r.rows.map(function (x) { return x.column_name; }) };
    for (const logical of Object.keys(WANT[g].cols)) {
      const real = map[norm(WANT[g].cols[logical])];
      if (real) out[g].cols[logical] = q(real);
      else { out[g].cols[logical] = null; missing.push(t + '.' + WANT[g].cols[logical]); }
    }
  }
  return { cols: out, missing: missing };
}

/* Defensive casts, so a column that landed as text still works. */
const numc = function (c) { return "NULLIF(btrim(" + c + "::text), '')::numeric"; };
const txt = function (c) { return "btrim(" + c + "::text)"; };

function buildSql(C, params) {
  const months = params.months == null ? 8 : params.months;
  const assumed = params.assumedMonthlySalary == null ? 25000 : params.assumedMonthlySalary;
  const wOff = params.weekOffset == null ? 0 : params.weekOffset;
  const domains = (params.deliveryDomains && params.deliveryDomains.length ? params.deliveryDomains : ['spyne.co.in'])
    .map(function (d) { return "lower(" + txt(C.dwd.cols.qc) + ") LIKE '%@" + String(d).replace(/'/g, "''") + "'"; })
    .join(' OR ');

  const d = C.dwd.cols, s = C.sal.cols, a = C.arr.cols;
  return `
WITH work AS (
  SELECT lower(${txt(d.qc)}) AS qc_email,
         (${d.hourly_date})::text::date AS work_date,
         to_char((${d.hourly_date})::text::date, 'YYYY-MM') AS month_key,
         lower(${txt(d.team_id)}) AS team_id,
         ${txt(d.product)} AS product,
         COALESCE(${numc(d.images)}, 0) AS images,
         COALESCE(${numc(d.sum_target)}, 0) AS sum_target
  FROM ${q(C.dwd.table)}
  WHERE ${d.qc} IS NOT NULL AND ${txt(d.qc)} <> ''
    AND (${d.hourly_date})::text::date >= date_trunc('month', CURRENT_DATE - INTERVAL '${months} months')::date
    AND (${domains})
),
salary_raw AS (
  SELECT to_char(to_date(replace(${txt(s.month)}, '''', ''), 'MonYY'), 'YYYY-MM') AS month_key,
         lower(${txt(s.email)}) AS email,
         ${numc(s.salary)} AS salary
  FROM ${q(C.sal.table)}
  WHERE ${s.email} IS NOT NULL AND ${s.salary} IS NOT NULL
    AND btrim(${s.month}::text) ~ '^[A-Za-z]{3}''?[0-9]{2}$'
),
sal_email AS (
  SELECT month_key, email, SUM(salary) AS salary FROM salary_raw GROUP BY month_key, email
),
month_has_salary AS ( SELECT DISTINCT month_key FROM sal_email ),
pm_volume AS (
  SELECT qc_email, month_key, SUM(images) AS month_images, SUM(sum_target) AS month_target
  FROM work GROUP BY qc_email, month_key
),
month_span AS (
  SELECT month_key,
         (MAX(work_date) - date_trunc('month', MAX(work_date))::date + 1) AS days_covered,
         EXTRACT(DAY FROM (date_trunc('month', MAX(work_date)) + INTERVAL '1 month - 1 day'))::int AS days_in_month
  FROM work GROUP BY month_key
),
pm_joined AS (
  SELECT v.qc_email, v.month_key, v.month_images, v.month_target, s.salary AS actual_salary
  FROM pm_volume v LEFT JOIN sal_email s
    ON s.month_key = v.month_key AND s.email = v.qc_email
),
pm_arr AS (
  SELECT qc_email, month_key, month_images, month_target, actual_salary,
         (array_agg(actual_salary) FILTER (WHERE actual_salary IS NOT NULL)
            OVER (PARTITION BY qc_email ORDER BY month_key
                  ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)) AS sal_arr
  FROM pm_joined
),
pm_filled AS (
  SELECT *, COALESCE(actual_salary, sal_arr[array_length(sal_arr, 1)]) AS carried_salary
  FROM pm_arr
),
pm AS (
  SELECT f.qc_email, f.month_key,
    (COALESCE(f.actual_salary,
       CASE WHEN mh.month_key IS NULL THEN COALESCE(f.carried_salary, ${assumed}) ELSE NULL END)
       * LEAST(1.0, (ms.days_covered::numeric / NULLIF(ms.days_in_month, 0))))
      / NULLIF(f.month_target, 0) AS rate
  FROM pm_filled f
  JOIN month_span ms USING (month_key)
  LEFT JOIN month_has_salary mh USING (month_key)
),
dims AS (
  SELECT lower(${txt(a.team_id)}) AS team_id,
         any_value(${a.region}) AS region,
         any_value(${a.segment}) AS segment
  FROM ${q(C.arr.table)}
  WHERE ${a.team_id} IS NOT NULL AND ${txt(a.team_id)} <> ''
  GROUP BY lower(${txt(a.team_id)})
),
priced AS (
  SELECT w.work_date, w.product, w.images,
         w.sum_target * COALESCE(pm.rate, 0) AS cost,
         CASE WHEN pm.rate IS NULL THEN w.images ELSE 0 END AS unpriced_images,
         COALESCE(d.region::text,  'Unknown') AS region,
         COALESCE(d.segment::text, 'Unknown') AS segment
  FROM work w
  JOIN pm ON pm.qc_email = w.qc_email AND pm.month_key = w.month_key
  LEFT JOIN dims d ON d.team_id = w.team_id
),
bucketed AS (
  SELECT 'month' AS period_type,
         ((EXTRACT(YEAR FROM CURRENT_DATE)::int*12 + EXTRACT(MONTH FROM CURRENT_DATE)::int)
          - (EXTRACT(YEAR FROM work_date)::int*12 + EXTRACT(MONTH FROM work_date)::int)) AS idx,
         work_date, product, region, segment, images, cost, unpriced_images
  FROM priced
  UNION ALL
  SELECT 'week',
         ((date_trunc('week', CURRENT_DATE)::date - date_trunc('week', work_date)::date) / 7) + ${wOff},
         work_date, product, region, segment, images, cost, unpriced_images
  FROM priced
  UNION ALL
  SELECT 'day',
         (CURRENT_DATE - work_date),
         work_date, product, region, segment, images, cost, unpriced_images
  FROM priced
)
SELECT period_type,
       CASE WHEN period_type='month' AND idx=0 THEN 'MTD'
            WHEN period_type='month' THEN 'M-' || idx
            WHEN period_type='day' THEN 'D-' || idx
            ELSE 'W-' || idx END AS period,
       product, region, segment,
       ROUND(SUM(cost), 2) AS cost,
       SUM(images) AS images,
       SUM(unpriced_images) AS unpriced_images,
       MAX(work_date)::text AS latest
FROM bucketed
WHERE (period_type='month' AND idx BETWEEN 0 AND 5)
   OR (period_type='week'  AND idx BETWEEN 1 AND 4)
   OR (period_type='day'   AND idx BETWEEN 1 AND 7)
GROUP BY period_type, period, product, region, segment`;
}

async function queryCost(config, params) {
  const p = getPool(config);
  if (!p) throw new Error('RDS is not configured (no PG_HOST in APP_SECRETS)');
  const client = await p.connect();
  try {
    if (!resolvedSql) {
      const r = await resolveColumns(client);
      if (r.missing.length) throw new Error('Missing columns in RDS: ' + r.missing.join(', '));
      resolvedSql = buildSql(r.cols, params || {});
    }
    const res = await client.query(resolvedSql);
    // numeric columns come back as strings from pg; coerce the numbers the client sums.
    return res.rows.map(function (row) {
      return {
        period_type: row.period_type,
        period: row.period,
        product: row.product,
        region: row.region,
        segment: row.segment,
        cost: row.cost == null ? 0 : Number(row.cost),
        images: row.images == null ? 0 : Number(row.images),
        unpriced_images: row.unpriced_images == null ? 0 : Number(row.unpriced_images),
        latest: row.latest
      };
    });
  } finally {
    client.release();
  }
}

/* Logged once at startup so we can confirm the schema + query over CloudWatch
   without needing a signed-in browser session. Safe to keep; it's quiet on success. */
async function selfTest(config, params) {
  if (!configured(config)) { console.log('[cost-selftest] RDS not configured (no PG_HOST); /api/cost will be unavailable'); return; }
  const p = getPool(config);
  let client;
  try {
    client = await p.connect();
    const r = await resolveColumns(client);
    console.log('[cost-selftest] resolved columns: ' + JSON.stringify(Object.keys(r.cols).reduce(function (o, g) {
      o[WANT[g].table] = r.cols[g].present; return o; }, {})));
    if (r.missing.length) { console.error('[cost-selftest] MISSING columns: ' + r.missing.join(', ')); return; }
    // Freshness: exactly how current is the costing data in RDS? (the usual cause
    // of "recent day-wise cost missing" is delivery_working_data not being loaded).
    try {
      const d = r.cols.dwd.cols, s = r.cols.sal.cols;
      const fr = await client.query(
        'SELECT max((' + d.hourly_date + ')::text::date)::text AS maxd, current_date::text AS today FROM ' + q(r.cols.dwd.table));
      const per = await client.query(
        'SELECT (' + d.hourly_date + ')::text::date::text AS d, count(*) AS n FROM ' + q(r.cols.dwd.table) +
        ' WHERE (' + d.hourly_date + ')::text::date >= current_date - 9 GROUP BY 1 ORDER BY 1');
      const sal = await client.query('SELECT max(btrim(' + s.month + '::text)) AS m, count(distinct btrim(' + s.month + '::text)) AS months FROM ' + q(r.cols.sal.table));
      console.log('[cost-freshness] delivery_working_data today=' + fr.rows[0].today + ' max_date=' + fr.rows[0].maxd +
        ' last10days=' + JSON.stringify(per.rows.map(function (x) { return x.d + ':' + x.n; })) +
        ' | salary_sheet latest_month=' + (sal.rows[0] && sal.rows[0].m) + ' months=' + (sal.rows[0] && sal.rows[0].months));
    } catch (e) { console.error('[cost-freshness] probe failed: ' + (e && e.message ? e.message : e)); }
    const t0 = Date.now();
    const rows = await queryCost(config, params);
    console.log('[cost-selftest] OK: ' + rows.length + ' rows in ' + (Date.now() - t0) + 'ms; sample=' +
      JSON.stringify(rows.slice(0, 2)));
  } catch (e) {
    console.error('[cost-selftest] FAILED: ' + (e && e.message ? e.message : String(e)));
  } finally {
    if (client) client.release();
  }
}

module.exports = { configured: configured, queryCost: queryCost, selfTest: selfTest, getPool: getPool };
