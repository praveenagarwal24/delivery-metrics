'use strict';
/* Keka API → RDS daily sync.  Runs inside the delivery-metrics container
 * on a timer (default: every 6 hours).  Replaces the Mac-based Playwright
 * scraper (shift-adherence-report/scripts/keka_daily.py).
 *
 * APP_SECRETS keys (all required for the sync to run; without them it stays off):
 *   KEKA_CLIENT_ID, KEKA_CLIENT_SECRET, KEKA_API_KEY
 *   KEKA_PG_USER, KEKA_PG_PASSWORD       (the keka_sync DB login, shared with keka_ingest.js)
 *   PG_HOST / PG_DATABASE                 (shared with the rest of the app)
 *
 * Optional:
 *   KEKA_DOMAIN          — default spyneai.keka.com
 *   KEKA_SYNC_INTERVAL   — ms between runs, default 21600000 (6 h)
 *   KEKA_SYNC_SKIP       — comma-separated emp_nos to exclude from the push
 *   KEKA_SYNC_DEPARTMENT — filter by groupType=2 name (default: Delivery)
 *   KEKA_SYNC_BU         — filter by groupType=1 name (default: Studio)
 */

const https = require('https');
const { Pool } = require('pg');
const querystring = require('querystring');

const TAG = '[keka-sync]';
const TABLE = 'keka_daily_status';
const PAGE_SIZE = 200;
const RATE_MS = 1500;  // pause between paginated calls (50 req/min limit)

let pool = null;
let timer = null;
let running = false;
let lastSyncAt = null;
let lastError = null;
let lastRunAt = null;

// ── helpers ─────────────────────────────────────────────────────

function httpsJson(url, opts) {
  return new Promise(function (resolve, reject) {
    const req = https.request(url, opts, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const body = Buffer.concat(chunks).toString();
        if (res.statusCode >= 400) {
          const err = new Error(TAG + ' HTTP ' + res.statusCode + ' ' + url.toString().replace(/client_secret=[^&]+/, 'client_secret=***'));
          err.status = res.statusCode;
          err.body = body.slice(0, 500);
          return reject(err);
        }
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error(TAG + ' bad JSON from ' + url.toString().split('?')[0])); }
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function today() {
  const d = new Date(); d.setMinutes(d.getMinutes() + 330); // IST
  return d.toISOString().slice(0, 10);
}

// ── Keka API auth ───────────────────────────────────────────────

let tokenCache = { token: null, expires: 0 };

async function getToken(config) {
  const now = Date.now();
  if (tokenCache.token && tokenCache.expires > now + 60000) return tokenCache.token;

  const body = querystring.stringify({
    grant_type: 'kekaapi',
    scope: 'kekaapi',
    client_id: config.KEKA_CLIENT_ID,
    client_secret: config.KEKA_CLIENT_SECRET,
    api_key: config.KEKA_API_KEY,
  });

  const url = new URL('https://login.keka.com/connect/token');
  const data = await httpsJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    body: body,
  });

  tokenCache.token = data.access_token;
  tokenCache.expires = now + (data.expires_in || 3600) * 1000;
  console.log(TAG, 'token obtained, expires in', data.expires_in || '?', 's');
  return tokenCache.token;
}

// Hours Keka counts for the day (gross, else effective); a regularized day has them without a first-in swipe.
function workedHours(rec) {
  for (const k of ['totalGrossHours', 'totalEffectiveHours', 'grossHours', 'effectiveHours']) {
    const v = Number(rec && rec[k]);
    if (isFinite(v) && v > 0) return v;
  }
  return 0;
}

// ── paginated GET ───────────────────────────────────────────────

async function apiGet(token, domain, path, params) {
  params = Object.assign({}, params, { pageSize: PAGE_SIZE });
  const all = [];
  let page = 1;
  while (true) {
    params.pageNumber = page;
    const qs = querystring.stringify(params);
    const url = new URL('https://' + domain + path + '?' + qs);
    const data = await httpsJson(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    });

    const items = Array.isArray(data) ? data : (data && data.data ? data.data : []);
    all.push.apply(all, items);

    if (items.length < PAGE_SIZE) break;
    page++;
    await sleep(RATE_MS);
  }
  return all;
}

// ── fetch employees ─────────────────────────────────────────────

function empGroup(emp, groupType) {
  for (const g of (emp.groups || [])) {
    if (g.groupType === groupType) return g.title || '';
  }
  return '';
}

async function fetchEmployees(token, domain, department, businessUnit) {
  const raw = await apiGet(token, domain, '/api/v1/hris/employees', {});

  const map = {};
  for (const emp of raw) {
    const no = (emp.employeeNumber || '').trim();
    if (!no) continue;
    if (emp.employmentStatus !== 0) continue;
    const dept = empGroup(emp, 2);
    const bu = empGroup(emp, 1);
    if (department && dept.toLowerCase() !== department.toLowerCase()) continue;
    if (businessUnit && bu.toLowerCase() !== businessUnit.toLowerCase()) continue;
    const name = emp.displayName || ((emp.firstName || '') + ' ' + (emp.lastName || '')).trim();
    const email = (emp.email || emp.workEmail || '').trim().toLowerCase();
    map[no] = { emp_no: no, name: name, email: email, department: dept, id: emp.id || '' };
  }
  return map;
}

// ── fetch attendance ────────────────────────────────────────────

const LEAVE_MAP = {
  'paid leave': 'PL', 'casual leave': 'CL', 'sick leave': 'SL',
  'floater leave': 'FL', 'special leave': 'SPL', 'comp off': 'CO',
  'paid time off': 'PTO', 'maternity leave': 'ML', 'paternity leave': 'PT',
  'bereavement leave': 'BL', 'unpaid leave': 'UL', 'leave': 'L',
};

// dayType from API: 0 = working day, 1 = holiday, 2 = weekly off

// ── fetch company holidays from calendar ──────────────────────

async function fetchHolidays(token, domain, fromDate, toDate) {
  const holidays = new Set();
  try {
    var calendars = await apiGet(token, domain, '/api/v1/time/holidayscalendar', {});
    var startYear = parseInt(fromDate.slice(0, 4));
    var endYear = parseInt(toDate.slice(0, 4));
    for (var cal of calendars) {
      var calId = cal.id || cal.identifier;
      if (!calId) continue;
      for (var y = startYear; y <= endYear; y++) {
        var hols = await apiGet(token, domain, '/api/v1/time/holidayscalendar/' + calId + '/holidays', { calendarYear: y });
        for (var h of hols) {
          var d = (h.date || '').slice(0, 10);
          if (d >= fromDate && d <= toDate) holidays.add(d);
        }
      }
    }
    console.log(TAG, holidays.size, 'company holidays in range (from', calendars.length, 'calendars)');
  } catch (e) {
    console.log(TAG, 'holidays endpoint failed:', e.message);
  }
  return holidays;
}

// ── fetch approved leaves ──────────────────────────────────────

async function fetchLeaves(token, domain, fromDate, toDate) {
  var leaves = new Map();
  try {
    var raw = await apiGet(token, domain, '/api/v1/time/leaverequests', {
      from: fromDate + 'T00:00:00', to: toDate + 'T23:59:59',
    });
    for (var req of raw) {
      if (req.status !== 1) continue; // 1 = approved

      var empNo = (req.employeeNumber || '').trim();
      if (!empNo) continue;

      var leaveName = '';
      if (req.selection && req.selection.length) {
        leaveName = req.selection[0].leaveTypeName || '';
      }

      var lt = leaveName.trim().toLowerCase();
      var code = 'L';
      for (var full of Object.keys(LEAVE_MAP)) {
        if (lt.includes(full)) { code = LEAVE_MAP[full]; break; }
      }

      var f = new Date((req.fromDate || '').slice(0, 10) + 'T00:00:00Z');
      var t = new Date((req.toDate || '').slice(0, 10) + 'T00:00:00Z');
      if (isNaN(f) || isNaN(t)) continue;

      for (var d = new Date(f); d <= t; d.setUTCDate(d.getUTCDate() + 1)) {
        var ds = d.toISOString().slice(0, 10);
        if (ds >= fromDate && ds <= toDate) leaves.set(empNo + '|' + ds, code);
      }
    }
    console.log(TAG, leaves.size, 'approved leave-day entries (from', raw.length, 'requests)');
  } catch (e) {
    console.log(TAG, 'leave-requests endpoint failed:', e.message, '- leaves will show as A');
  }
  return leaves;
}

// ── fetch approved WFH requests ───────────────────────────────

async function fetchWfh(token, domain, fromDate, toDate) {
  var wfhDays = new Set();
  try {
    var raw = await apiGet(token, domain, '/api/v1/time/wfh', {
      from: fromDate + 'T00:00:00', to: toDate + 'T23:59:59',
    });
    for (var req of raw) {
      if (req.status !== 2) continue; // 2 = approved

      var empNo = (req.employeeNumber || '').trim();
      if (!empNo) continue;

      var f = new Date((req.fromDate || '').slice(0, 10) + 'T00:00:00Z');
      var t = new Date((req.toDate || '').slice(0, 10) + 'T00:00:00Z');
      if (isNaN(f) || isNaN(t)) continue;

      for (var d = new Date(f); d <= t; d.setUTCDate(d.getUTCDate() + 1)) {
        var ds = d.toISOString().slice(0, 10);
        if (ds >= fromDate && ds <= toDate) wfhDays.add(empNo + '|' + ds);
      }
    }
    console.log(TAG, wfhDays.size, 'approved WFH-day entries (from', raw.length, 'requests)');
  } catch (e) {
    console.log(TAG, 'WFH endpoint failed:', e.message);
  }
  return wfhDays;
}

function parseTs(ts) {
  if (!ts) return null;
  try {
    const d = new Date(ts);
    if (isNaN(d)) return null;
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    return hh + ':' + mm;
  } catch (_) { return null; }
}

async function fetchAttendance(token, domain, employeeIds, start, end, holidays, leaves, wfhDays, todayIST) {
  const rows = [];
  // Split into 90-day chunks
  let s = new Date(start + 'T00:00:00Z');
  const e = new Date(end + 'T00:00:00Z');
  while (s <= e) {
    const ce = new Date(Math.min(s.getTime() + 89 * 86400000, e.getTime()));
    const params = {
      from: s.toISOString().slice(0, 10) + 'T00:00:00',
      to: ce.toISOString().slice(0, 10) + 'T23:59:59',
    };
    if (employeeIds && employeeIds.length) params.employeeIds = employeeIds.join(',');

    const raw = await apiGet(token, domain, '/api/v1/time/attendance', params);

    for (const rec of raw) {
      const empNo = (rec.employeeNumber || '').trim();
      const attDate = (rec.attendanceDate || '').slice(0, 10);
      if (!empNo || !attDate) continue;

      // Derive status from dayType + leaves + WFH + punch
      var firstIn = rec.firstInOfTheDay || {};
      var hasIn = !!(typeof firstIn === 'object' && firstIn.timestamp);
      var premRaw = typeof firstIn === 'object' ? (firstIn.premiseName || firstIn.premise || '') : '';
      var premLower = typeof premRaw === 'string' ? premRaw.trim().toLowerCase() : '';
      var isWfhPrem = premLower === 'wfh' || premLower === 'remote clock in';
      var lastOutRec = rec.lastOutOfTheDay || {};
      var hasOut = !!(typeof lastOutRec === 'object' && lastOutRec.timestamp);

      var leaveCode = leaves && leaves.get(empNo + '|' + attDate);
      var isWfh = (wfhDays && wfhDays.has(empNo + '|' + attDate)) || isWfhPrem;

      var status;
      if (rec.dayType === 1) {
        // Holiday
        if (hasIn) status = 'WOH';
        else if (leaveCode) status = leaveCode;
        else status = 'H';
      } else if (rec.dayType === 2) {
        // Weekly off
        if (hasIn) status = 'WOW';
        else if (leaveCode) status = leaveCode;
        else status = 'WO';
      } else {
        // Working day
        if (leaveCode) status = leaveCode;
        else if (hasIn) status = isWfh ? 'WFH' : 'P';
        else if (isWfh) status = 'WFH';
        // regularized (REG in Keka, shown there as P(R)): no first-in swipe, but an out swipe or hours were put in
        else if (hasOut || workedHours(rec) > 0) status = 'P(R)';
        else if (todayIST && attDate === todayIST) status = null;
        else status = 'A';
      }

      // In/out times
      const lastOut = rec.lastOutOfTheDay || {};
      const inTime = parseTs(typeof firstIn === 'object' ? firstIn.timestamp : null);
      const outTime = parseTs(typeof lastOut === 'object' ? lastOut.timestamp : null);
      let premise = typeof firstIn === 'object' ? (firstIn.premiseName || firstIn.premise || null) : null;
      if (premise) premise = String(premise).trim() || null;

      rows.push({
        status_date: attDate, emp_no: empNo, status: status,
        in_time: inTime, premise_in: premise, out_time: outTime,
      });
    }

    s = new Date(ce.getTime() + 86400000);
  }
  return rows;
}

// ── DB write (reuses same pool / upsert as keka_ingest.js) ──────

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
    ssl: { rejectUnauthorized: false },
    max: 2, idleTimeoutMillis: 30000, connectionTimeoutMillis: 8000,
  });
  pool.on('error', function (e) { try { console.error(TAG, 'pg pool error:', e.message); } catch (_) {} });
  return pool;
}

const UPSERT_TAIL =
  ' ON CONFLICT (emp_no, status_date) DO UPDATE SET emp_name=EXCLUDED.emp_name, status=EXCLUDED.status, ' +
  'in_time=EXCLUDED.in_time, premise_in=EXCLUDED.premise_in, out_time=EXCLUDED.out_time, ' +
  'email=COALESCE(EXCLUDED.email, ' + TABLE + '.email)';

async function writeRows(config, rows) {
  const p = getPool(config);
  if (!p) throw new Error('KEKA_PG_USER / KEKA_PG_PASSWORD not set');

  const client = await p.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < rows.length; i += 200) {
      const part = rows.slice(i, i + 200), vals = [], ph = [];
      part.forEach(function (c, k) {
        const b = k * 8;
        ph.push('($' + (b+1) + '::date,$' + (b+2) + ',$' + (b+3) + ',$' + (b+4) + ',$' + (b+5) +
                '::time,$' + (b+6) + ',$' + (b+7) + '::time,$' + (b+8) + ')');
        vals.push(c.status_date, c.emp_no, c.emp_name || null, c.status,
                  c.in_time || null, c.premise_in || null, c.out_time || null, c.email || null);
      });
      await client.query('INSERT INTO ' + TABLE +
        ' (status_date, emp_no, emp_name, status, in_time, premise_in, out_time, email) VALUES ' +
        ph.join(',') + UPSERT_TAIL, vals);
    }
    await client.query('COMMIT');
    const t = await client.query('SELECT count(*)::int AS total_rows, max(status_date)::text AS max FROM ' + TABLE);
    return t.rows[0];
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { client.release(); }
}

// ── main sync run ───────────────────────────────────────────────

async function run(config) {
  if (running) { console.log(TAG, 'already running, skipping'); return; }
  running = true;
  const t0 = Date.now();
  try {
    const domain = config.KEKA_DOMAIN || 'spyneai.keka.com';
    const DEFAULT_SKIP = 'E005,E112,E154,E155,E253,E488,E6206,E708,E725';
    const skip = new Set((config.KEKA_SYNC_SKIP || DEFAULT_SKIP).split(',').map(function (s) { return s.trim(); }).filter(Boolean));

    console.log(TAG, 'starting sync...');
    const token = await getToken(config);

    // Fetch employees filtered by BU + department
    const dept = config.KEKA_SYNC_DEPARTMENT || 'Delivery';
    const bu = config.KEKA_SYNC_BU || 'Studio';
    const employees = await fetchEmployees(token, domain, dept || undefined, bu || undefined);
    const empCount = Object.keys(employees).length;
    console.log(TAG, empCount, 'employees' + (bu ? ' in ' + bu : '') + (dept ? ' > ' + dept : ''));

    if (!empCount) {
      const msg = 'no employees found for BU=' + bu + ' Dept=' + dept + ' — check Keka groups or employmentStatus filter';
      console.error(TAG, msg);
      lastError = msg;
      lastRunAt = new Date().toISOString();
      return;
    }

    // Remove skipped employees
    for (const no of skip) delete employees[no];
    const afterSkip = Object.keys(employees).length;
    if (afterSkip < empCount) console.log(TAG, 'skipped', empCount - afterSkip, 'employees');

    // Rolling 20-day window: today - 20 days → today
    const tod = today();
    const start20 = new Date(new Date(tod + 'T00:00:00Z').getTime() - 20 * 86400000).toISOString().slice(0, 10);
    const ranges = [[start20, tod]];

    const empIds = Object.values(employees).map(function (e) { return e.id; }).filter(Boolean);

    const holidays = await fetchHolidays(token, domain, start20, tod);
    const leaves = await fetchLeaves(token, domain, start20, tod);
    const wfhDays = await fetchWfh(token, domain, start20, tod);

    let allRows = [];
    for (const [start, end] of ranges) {
      console.log(TAG, 'fetching attendance', start, '→', end, 'for', empIds.length, 'people');
      const att = await fetchAttendance(token, domain, empIds, start, end, holidays, leaves, wfhDays, tod);
      console.log(TAG, att.length, 'attendance rows for', start, '→', end);

      // Keep only rows for employees in the filtered set, enrich with name + email
      for (const row of att) {
        const emp = employees[row.emp_no];
        if (!emp) continue;
        row.emp_name = emp.name;
        row.email = emp.email;
        allRows.push(row);
      }
    }

    // Dedup: keep the last row per (emp_no, status_date)
    const uniq = new Map();
    for (const r of allRows) uniq.set(r.emp_no + '|' + r.status_date, r);
    const rows = Array.from(uniq.values());

    if (!rows.length) {
      console.log(TAG, 'no rows to write');
      lastError = 'no rows to write (0 employees matched or 0 attendance rows returned)';
      lastRunAt = new Date().toISOString();
      return;
    }

    // Filter out null-status rows (today's unpunched — can't be written to a NOT NULL column)
    const writable = rows.filter(function (r) { return r.status != null; });
    const skippedNull = rows.length - writable.length;
    if (skippedNull) console.log(TAG, 'skipped', skippedNull, 'rows with null status (today, no punch yet)');

    // Status breakdown
    const statuses = {};
    for (const r of writable) statuses[r.status] = (statuses[r.status] || 0) + 1;
    console.log(TAG, 'statuses:', JSON.stringify(statuses));

    if (!writable.length) {
      console.log(TAG, 'no writable rows after filtering nulls');
      lastError = 'all ' + rows.length + ' rows had null status';
      lastRunAt = new Date().toISOString();
      return;
    }

    // Write to RDS
    const result = await writeRows(config, writable);
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    lastSyncAt = new Date().toISOString();
    lastError = null;
    lastRunAt = lastSyncAt;
    console.log(TAG, 'done:', writable.length, 'rows written in', elapsed + 's.',
      'Table:', result.total_rows, 'rows, latest', result.max);
  } catch (e) {
    console.error(TAG, 'FAILED:', e.message || e);
    lastError = String(e.message || e).slice(0, 500);
    lastRunAt = new Date().toISOString();
  } finally {
    running = false;
  }
}

// ── start / stop ────────────────────────────────────────────────

function start(config) {
  if (!config.KEKA_CLIENT_ID || !config.KEKA_CLIENT_SECRET || !config.KEKA_API_KEY) {
    console.log(TAG, 'KEKA_CLIENT_ID / KEKA_CLIENT_SECRET / KEKA_API_KEY not set — sync disabled');
    return;
  }
  if (!config.KEKA_PG_USER || !config.KEKA_PG_PASSWORD) {
    console.log(TAG, 'KEKA_PG_USER / KEKA_PG_PASSWORD not set — sync disabled');
    return;
  }

  const interval = Number(config.KEKA_SYNC_INTERVAL) || 6 * 3600 * 1000;
  console.log(TAG, 'sync enabled, interval', (interval / 3600000).toFixed(1) + 'h',
    '(domain:', (config.KEKA_DOMAIN || 'spyneai.keka.com') + ')');

  // First run after 30s (let the server finish starting)
  setTimeout(function () { run(config); }, 30000);
  timer = setInterval(function () { run(config); }, interval);
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
  if (pool) { pool.end().catch(function () {}); pool = null; }
}

module.exports = {
  start: start, stop: stop, run: run,
  lastSyncAt: function () { return lastSyncAt; },
  lastError: function () { return lastError; },
  lastRunAt: function () { return lastRunAt; },
};
