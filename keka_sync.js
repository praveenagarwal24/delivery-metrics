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
 *   KEKA_SESSION_JWT     — browser session JWT for Keka's internal endpoint
 *                          (gives correct dayStatusName: H, WO, CL, SL, WFH, etc.)
 *                          Expires every 24h; falls back to public API if missing/expired.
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

function monthStart() {
  return today().slice(0, 8) + '01';
}

function prevMonthStart(todayStr) {
  const d = new Date(todayStr + 'T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 8) + '01';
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

// dayType from API: 0 = working day, 1 = non-working day

// ── fetch company holidays ─────────────────────────────────────

async function fetchHolidays(token, domain, fromDate, toDate) {
  const holidays = new Set();
  try {
    const startYear = parseInt(fromDate.slice(0, 4));
    const endYear = parseInt(toDate.slice(0, 4));
    for (let y = startYear; y <= endYear; y++) {
      const raw = await apiGet(token, domain, '/api/v1/time/holidays', {});
      for (const h of raw) {
        const d = (h.date || h.holidayDate || h.fromDate || '').slice(0, 10);
        if (d >= fromDate && d <= toDate) holidays.add(d);
      }
    }
    console.log(TAG, holidays.size, 'company holidays in range');
  } catch (e) {
    console.log(TAG, 'holidays endpoint failed:', e.message);
  }
  return holidays;
}

// ── fetch approved leaves ──────────────────────────────────────

async function fetchLeaves(token, domain, fromDate, toDate) {
  const leaves = new Map();
  try {
    const raw = await apiGet(token, domain, '/api/v1/leave/leave-requests', {
      fromDate: fromDate, toDate: toDate,
    });
    for (const req of raw) {
      const reqStatus = req.status || req.requestStatus;
      if (typeof reqStatus === 'string' && reqStatus.toLowerCase() !== 'approved') continue;
      if (typeof reqStatus === 'number' && reqStatus !== 1) continue;

      let empNo = '';
      if (req.employeeNumber) empNo = req.employeeNumber.trim();
      else if (req.employee && req.employee.employeeNumber) empNo = req.employee.employeeNumber.trim();
      if (!empNo) continue;

      let leaveName = '';
      if (typeof req.leaveTypeName === 'string') leaveName = req.leaveTypeName;
      else if (req.leaveType && typeof req.leaveType === 'object') leaveName = req.leaveType.name || '';
      else if (typeof req.leaveType === 'string') leaveName = req.leaveType;

      const lt = leaveName.trim().toLowerCase();
      let code = 'L';
      for (const [full, c] of Object.entries(LEAVE_MAP)) {
        if (lt.includes(full)) { code = c; break; }
      }

      const f = new Date((req.fromDate || '').slice(0, 10) + 'T00:00:00Z');
      const t = new Date((req.toDate || '').slice(0, 10) + 'T00:00:00Z');
      if (isNaN(f) || isNaN(t)) continue;

      for (let d = new Date(f); d <= t; d.setUTCDate(d.getUTCDate() + 1)) {
        const ds = d.toISOString().slice(0, 10);
        if (ds >= fromDate && ds <= toDate) leaves.set(empNo + '|' + ds, code);
      }
    }
    console.log(TAG, leaves.size, 'approved leave-day entries');
  } catch (e) {
    console.log(TAG, 'leave-requests endpoint failed:', e.message, '- leaves will show as A');
  }
  return leaves;
}

// ── fetch statuses from Keka's internal web endpoint ──────────

async function fetchInternalStatuses(jwt, domain, fromDate, toDate) {
  var statuses = new Map();
  var page = 1;

  while (true) {
    var qs = querystring.stringify({
      fromDate: fromDate, toDate: toDate,
      reportingTreeType: 1, searchKey: ''
    });
    var payload = JSON.stringify({
      pagingOptions: { pageIndex: page, pageSize: 200 },
      filterOptions: { filters: {}, searchKey: '' },
      filterOptionsFOH: { filters: {}, searchKey: null },
      searchableOptions: [],
      sortingOptions: { orderBy: 'displayName', direction: 'asc' }
    });

    var url = new URL('https://' + domain + '/k/bulk/api/team/attendance/reports/attendancestatusreport?' + qs);
    var resp = await httpsJson(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + jwt,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      body: payload,
    });

    if (!resp || !resp.data) break;

    for (var emp of resp.data) {
      var empNo = (emp.employeeNumber || '').trim();
      if (!empNo) continue;
      var logs = emp.logs || {};
      for (var dateKey of Object.keys(logs)) {
        var log = logs[dateKey];
        var d = (log.date || dateKey).slice(0, 10);
        if (log.dayStatusName) {
          statuses.set(empNo + '|' + d, log.dayStatusName);
        }
      }
    }

    if (resp.data.length < 200) break;
    page++;
    await sleep(RATE_MS);
  }

  return statuses;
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

async function fetchAttendance(token, domain, employeeIds, start, end, holidays, leaves) {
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

      // Derive status from available fields
      let status = null;

      // Check leave type first
      let leaveType = rec.leaveType || rec.leaveTypeName;
      if (leaveType && typeof leaveType === 'object') leaveType = leaveType.name;
      if (leaveType && typeof leaveType === 'string') {
        const lt = leaveType.trim().toLowerCase();
        for (const [full, code] of Object.entries(LEAVE_MAP)) {
          if (lt.includes(full)) { status = code; break; }
        }
        if (!status) status = 'L';
      }

      // Check explicit API status if present
      const attStatus = rec.attendanceStatus || rec.status;
      if (!status && typeof attStatus === 'string' && attStatus.trim()) status = attStatus.trim();
      else if (!status && attStatus && typeof attStatus === 'object' && attStatus.name) status = attStatus.name.trim();

      // Boolean flags (override when API provides them)
      if (rec.isWorkFromHome || rec.wfh) status = 'WFH';
      if (rec.isHoliday) status = 'H';
      if (rec.isWeeklyOff || rec.isWeekOff) status = 'WO';

      // Derive from dayType + punch + holidays calendar + approved leaves + premise
      const firstIn = rec.firstInOfTheDay || {};
      const hasIn = !!(typeof firstIn === 'object' && firstIn.timestamp);
      const premRaw = typeof firstIn === 'object' ? (firstIn.premiseName || firstIn.premise || '') : '';
      const premLower = typeof premRaw === 'string' ? premRaw.trim().toLowerCase() : '';
      const isWfhPrem = premLower === 'wfh' || premLower === 'remote clock in';
      if (!status) {
        const isHol = holidays && holidays.has(attDate);
        if (rec.dayType === 1) {
          if (hasIn) status = isHol ? 'WOH' : (isWfhPrem ? 'WFH' : 'P');
          else status = isHol ? 'H' : 'WO';
        } else {
          const leaveCode = leaves && leaves.get(empNo + '|' + attDate);
          if (leaveCode) status = leaveCode;
          else if (hasIn) status = isWfhPrem ? 'WFH' : 'P';
          else status = 'A';
        }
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

    let allRows = [];
    for (const [start, end] of ranges) {
      console.log(TAG, 'fetching attendance', start, '→', end, 'for', empIds.length, 'people');
      const att = await fetchAttendance(token, domain, empIds, start, end, holidays, leaves);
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

    // Try to get correct statuses from Keka's internal web endpoint
    if (config.KEKA_SESSION_JWT) {
      try {
        var internalStatuses = await fetchInternalStatuses(config.KEKA_SESSION_JWT, domain, start20, tod);
        console.log(TAG, internalStatuses.size, 'status entries from internal endpoint');
        if (internalStatuses.size > 0) {
          var overridden = 0;
          for (var row of allRows) {
            var intStatus = internalStatuses.get(row.emp_no + '|' + row.status_date);
            if (intStatus) {
              if (intStatus !== row.status) overridden++;
              row.status = intStatus;
            }
          }
          if (overridden > 0) console.log(TAG, overridden, 'statuses corrected by internal endpoint');
        }
      } catch (e) {
        var isAuth = e.status === 401 || e.status === 403;
        console.log(TAG, 'internal endpoint failed' + (isAuth ? ' (JWT expired — update KEKA_SESSION_JWT)' : '') + ':', (e.message || '').slice(0, 200));
      }
    }

    // Dedup: keep the last row per (emp_no, status_date)
    const uniq = new Map();
    for (const r of allRows) uniq.set(r.emp_no + '|' + r.status_date, r);
    const rows = Array.from(uniq.values());

    if (!rows.length) {
      console.log(TAG, 'no rows to write');
      return;
    }

    // Status breakdown
    const statuses = {};
    for (const r of rows) statuses[r.status] = (statuses[r.status] || 0) + 1;
    console.log(TAG, 'statuses:', JSON.stringify(statuses));

    // Write to RDS
    const result = await writeRows(config, rows);
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    lastSyncAt = new Date().toISOString();
    console.log(TAG, 'done:', rows.length, 'rows written in', elapsed + 's.',
      'Table:', result.total_rows, 'rows, latest', result.max);
  } catch (e) {
    console.error(TAG, 'FAILED:', e.message || e);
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

module.exports = { start: start, stop: stop, run: run, lastSyncAt: function () { return lastSyncAt; } };
