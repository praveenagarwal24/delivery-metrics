// ai_accuracy.js — AI Accuracy (Images) page at /ai-accuracy-images.
//
// Tracks how often the AI output of an image needed a fix at QC — by enterprise, team, user (uploader), QC agent,
// region, customer segment, source, image category, sub-ROI, angle, vehicle type and VIN — for any date range (the
// page's range picker), compared with the previous range of the same length. Definition = Metabase dashboard 1711
// ("Studio AI Analytics - Lakshay", tab "Images - AI & QC", card 11925). See sql/ai_accuracy/images.sql.
//
// Data (ClickHouse Playbook / Query Doctor rules):
// - sql/ai_accuracy/images.sql runs ONE IST WEEK AT A TIME for the last HISTORY_MONTHS months incl. MTD (~17 weeks), only when
//   someone opens the page: this week (and last week until Tuesday) at most hourly, the 2 weeks before at most daily,
//   older weeks at most weekly; one query at a time; a failed week is not retried for 10 min; no timer. ~1.7 GB / ~3 s each.
// - Memory (v3, 2026-11-26, after v2 restarted the container): results are STREAMED as TSV (live.streamClickHouse)
//   straight into growable typed arrays — never one big string / JSON array — and every id column uses a per-column
//   Uint16 dictionary. Once a week's VIN patterns are all decoded its rows are collapsed (pattern -> final type,
//   identical rows merged): ~3-4 MB per week.
// - image_reedit has no prunable time column (sorted by id): its lower bound comes from a day -> min(id) map built once
//   a day (one binary search on id, one granule per probe, + one id-bounded query).
// - Vehicle type: priority 1 = Internet: the VIN pattern (first 8 chars + model-year char) decoded by the NHTSA vPIC
//   batch API; priority 2 = Spyne: our database (dealerVinMapping make+model -> vehicleTypes); neither = Other.
//   sql/ai_accuracy/vin_patterns.json is a seed of patterns decoded ahead of time (tools/build_vin_patterns.js), so a
//   deploy only looks up NEW patterns online (background, 3 x 50 per call).
// - VIN level is not kept in memory: GET /api/vins runs the chunk SQL with a per-VIN select for the chosen range
//   (<= 31 days) + filters, one at a time, cached 10 min, top 20,000 VINs by fixed images.
// - Aggregation (v4) uses dense per-code arrays, yields to the event loop after every week (a multi-second blocked loop
//   failed the ALB health check and got the task restarted) and caches each answer until the data or lookups change.
// Access: same list as the main dashboard (pageForPath -> 'main').
const path = require('path');
const fs = require('fs');

const BASE = '/ai-accuracy-images';
const PAGE = path.join(__dirname, 'public', 'ai-accuracy-images.html');
const SQL = fs.readFileSync(path.join(__dirname, 'sql', 'ai_accuracy', 'images.sql'), 'utf8');
const HISTORY_MONTHS = Number(process.env.AI_ACC_MONTHS) || 4;   // this month + 3 before (user, 2026-11-26); env only for local tests
const HOUR = 3600000, DAY = 86400000, IST_MS = 330 * 60000;
const FAIL_WAIT = 10 * 60000;
const VIN_MAX_DAYS = 31;
const SETTINGS = '\nSETTINGS enable_materialized_cte = 1, final = 0, max_execution_time = 120,'
  + " log_comment = 'delivery-metrics:ai-accuracy-images'";

/* ---------- dictionaries ---------- */
function makeDict(max) { return { map: new Map([['', 0]]), list: [''], max: max }; }
// ids -> Uint16 codes (0 = '' / overflow); VIN patterns -> Int32 (can exceed 65k); labels -> Uint8
const D = {
  ent: makeDict(65535), team: makeDict(65535), user: makeDict(65535), reason: makeDict(65535), pat: makeDict(2e9),
  cat: makeDict(255), tag: makeDict(255), ab: makeDict(255), src: makeDict(255), vt: makeDict(255)
};
function code(d, s) {
  s = s == null ? '' : String(s);
  let c = d.map.get(s);
  if (c === undefined) {
    if (d.list.length >= d.max) return d.map.get('Other') || 0;
    c = d.list.length; d.list.push(s); d.map.set(s, c);
  }
  return c;
}
function normVt(s) { s = String(s || '').trim(); if (!s) return ''; if (/^van$/i.test(s)) return 'Van'; return s; }

/* ---------- lookups (names, region, segment) ---------- */
const look = { entName: new Map(), entSeg: new Map(), entRegion: new Map(), entArr: new Map(), teamName: new Map(), teamEnt: new Map(), teamRegion: new Map(), teamArr: new Map(), user: new Map() };

/* ---------- VIN pattern decoding (NHTSA vPIC) ---------- */
const vinType = new Map();     // pattern -> mapped type ('' = not found online)
try {
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'sql', 'ai_accuracy', 'vin_patterns.json'), 'utf8'));
  Object.keys(seed).forEach(function (k) { vinType.set(k, seed[k]); });
  console.log('[ai-accuracy] VIN pattern seed: ' + vinType.size + ' patterns');
} catch (e) { console.warn('[ai-accuracy] no VIN pattern seed: ' + e.message); }
const vinQueue = [];
const vinQueued = new Set();
let vinRunning = false, vinErrors = 0, vinLastError = null;
function mapBody(body, vtype) {
  const b = String(body || ''), t = String(vtype || '');
  if (/motorcycle|scooter|moped/i.test(b) || /MOTORCYCLE/i.test(t)) return 'Bike';
  if (/pickup/i.test(b)) return 'Pickup';
  if (/sport utility|SUV|crossover|CUV/i.test(b)) return 'SUV';
  if (/minivan|\bvan\b/i.test(b)) return 'Van';
  if (/convertible|cabriolet|roadster/i.test(b)) return 'Convertible';
  if (/coupe/i.test(b)) return 'Coupe';
  if (/hatchback|liftback|notchback/i.test(b)) return 'Hatchback';
  if (/wagon/i.test(b)) return 'Wagon';
  if (/sedan|saloon/i.test(b)) return 'Sedan';
  if (/truck|chassis|bus|incomplete/i.test(b) || /TRUCK|BUS|INCOMPLETE/i.test(t)) return 'Truck';
  if (/PASSENGER CAR/i.test(t)) return 'Sedan';
  if (/MULTIPURPOSE/i.test(t)) return 'SUV';
  return '';
}
function queuePatterns(pats) {
  pats.forEach(function (p) { if (p && !vinType.has(p) && !vinQueued.has(p)) { vinQueued.add(p); vinQueue.push(p); } });
  if (!vinRunning && vinQueue.length) runVinQueue();
}
async function decodeBatch(pats) {
  const body = new URLSearchParams({ DATA: pats.map(function (p) { return p.slice(0, 8) + '*' + p.slice(8); }).join(';'), format: 'json' });
  const r = await fetch('https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/', {
    method: 'POST', body: body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(30000)
  });
  if (!r.ok) throw new Error('vPIC HTTP ' + r.status);
  const j = await r.json();
  const out = new Map();
  (j.Results || []).forEach(function (res, i) { if (pats[i]) out.set(pats[i], mapBody(res.BodyClass, res.VehicleType)); });
  return out;
}
async function runVinQueue() {
  vinRunning = true;
  try {
    while (vinQueue.length) {
      const batches = [];
      for (let k = 0; k < 3 && vinQueue.length; k++) batches.push(vinQueue.splice(0, 50));
      if (vinErrors > 50) {   // the lookup service is unreachable from here: use the Spyne type for the rest
        batches.forEach(function (b) { b.forEach(function (p) { vinType.set(p, ''); vinQueued.delete(p); }); });
        continue;
      }
      await Promise.all(batches.map(async function (b) {
        try {
          const m = await decodeBatch(b);
          b.forEach(function (p) { vinType.set(p, m.has(p) ? m.get(p) : ''); vinQueued.delete(p); });
        } catch (e) {
          vinErrors++; vinLastError = e.message;
          if (vinErrors === 51) console.warn('[ai-accuracy] VIN lookup off after 50 errors: ' + vinLastError);
          b.forEach(function (p) { vinType.set(p, ''); vinQueued.delete(p); });   // Spyne type for these
          await new Promise(function (r) { setTimeout(r, 3000); });
        }
      }));
      collapseReady();
    }
  } finally { vinRunning = false; collapseReady(); }
}

/* ---------- chunks ---------- */
const chunks = new Map();   // IST Monday day-number -> { at, failedAt, f, r, base, pats, collapsed }
let running = null, lastError = null;

function istDayNum(ms) { return Math.floor((ms + IST_MS) / DAY); }
function dayStr(n) { return new Date(n * DAY).toISOString().slice(0, 10); }
function dayNumOf(s) { return Math.floor(Date.parse(String(s).slice(0, 10) + 'T00:00:00Z') / DAY); }
function mondayOf(n) { return n - ((new Date(n * DAY).getUTCDay() + 6) % 7); }
function utcStr(ms) { return new Date(ms).toISOString().slice(0, 19).replace('T', ' '); }
// first day held = the 1st of the month HISTORY_MONTHS - 1 months back (IST); weeks = the IST Mondays covering it, newest first
function firstDay() { const t = new Date(istDayNum(Date.now()) * DAY); return Math.floor(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - (HISTORY_MONTHS - 1), 1) / DAY); }
function weekKeys() { const o = [], stop = mondayOf(firstDay()); for (let m = mondayOf(istDayNum(Date.now())); m >= stop; m -= 7) o.push(m); return o; }
function ttlFor(mon) {
  const age = istDayNum(Date.now()) - mon;
  if (age < 9) return HOUR;            // this week, and last week until Tuesday
  if (age < 21) return DAY;            // the 2 weeks before
  return 7 * DAY;                      // older weeks barely change
}
function staleList() {
  const now = Date.now();
  return weekKeys().filter(function (mon) {
    const c = chunks.get(mon);
    if (c && c.failedAt && now - c.failedAt < FAIL_WAIT) return false;
    return !c || !c.at || now - c.at > ttlFor(mon);
  });
}

// vehicle type of a row: Internet (VIN pattern decoded online) first, else Spyne (our DB type), else Other.
// vs (type source): 0 Internet, 1 Spyne, 2 not found (Other), 3 online lookup pending
function vtOf(patCode, dbvtCode) {
  const p = D.pat.list[patCode];
  const online = p ? vinType.get(p) : undefined;
  if (online) return code(D.vt, online);
  return dbvtCode ? dbvtCode : code(D.vt, 'Other');
}
function vsOf(patCode, dbvtCode) {
  const p = D.pat.list[patCode];
  if (p) { if (!vinType.has(p)) return 3; if (vinType.get(p)) return 0; }
  return dbvtCode ? 1 : 2;
}

/* growable typed column */
function Col(T) { this.T = T; this.a = new T(32768); this.n = 0; }
Col.prototype.push = function (v) {
  if (this.n === this.a.length) { const b = new this.T(this.a.length * 2); b.set(this.a); this.a = b; }
  this.a[this.n++] = v;
};
Col.prototype.done = function () { return this.a.slice(0, this.n); };

const F_COLS = { d: Uint16Array, ent: Uint16Array, team: Uint16Array, usr: Uint16Array, qcu: Uint16Array, cat: Uint8Array, tag: Uint8Array,
  ab: Uint8Array, src: Uint8Array, pat: Int32Array, dbvt: Uint8Array, v: Uint16Array, q: Uint16Array, m: Uint16Array };
const S_COLS = { d: Uint16Array, ent: Uint16Array, team: Uint16Array, usr: Uint16Array, qcu: Uint16Array, src: Uint8Array, pat: Int32Array, dbvt: Uint8Array,
  n: Uint16Array, fail: Uint16Array };
const R_COLS = { d: Uint16Array, ent: Uint16Array, team: Uint16Array, cat: Uint8Array, tag: Uint8Array, ab: Uint8Array, src: Uint8Array,
  pat: Int32Array, dbvt: Uint8Array, act: Uint8Array, reason: Uint16Array, c: Uint16Array };
function u16(x) { x = Number(x) || 0; return x > 65535 ? 65535 : x; }

// Streams one chunk query into typed columns.
async function loadChunk(config, live, sql) {
  const base = firstDay() - 400;   // day offset base for Uint16 days
  const fc = {}, rc = {}, sc = {};
  Object.keys(F_COLS).forEach(function (k) { fc[k] = new Col(F_COLS[k]); });
  Object.keys(S_COLS).forEach(function (k) { sc[k] = new Col(S_COLS[k]); });
  Object.keys(R_COLS).forEach(function (k) { rc[k] = new Col(R_COLS[k]); });
  const pats = new Set();
  let I = null;
  await live.streamClickHouse(config, sql, function (names) {
    I = {}; names.forEach(function (n, i) { I[n] = i; });
    ['kind', 'd', 'ent', 'team', 'usr', 'qcu', 'cat', 'tag', 'ab', 'src', 'pat', 'dbvt', 'act', 'reason', 'verified', 'qc_corr', 'manual']
      .forEach(function (n) { if (I[n] === undefined) throw new Error('chunk SQL lost column ' + n); });
  }, function (f) {
    if (f[I.kind] === 's') {   // sequencing: VINs (sequencing on) and VINs reordered by QC, per day x ent x team x user x QC agent x source x vehicle
      sc.d.push(dayNumOf(f[I.d]) - base); sc.ent.push(code(D.ent, f[I.ent])); sc.team.push(code(D.team, f[I.team]));
      sc.usr.push(code(D.user, f[I.usr])); sc.qcu.push(code(D.user, f[I.qcu])); sc.src.push(code(D.src, f[I.src]));
      const sp = f[I.pat]; sc.pat.push(sp ? code(D.pat, sp) : 0); if (sp) pats.add(sp);
      const sdb = normVt(f[I.dbvt]); sc.dbvt.push(sdb ? code(D.vt, sdb) : 0);
      sc.n.push(u16(f[I.verified])); sc.fail.push(u16(f[I.qc_corr]));
      return;
    }
    const isF = f[I.kind] === 'f', o = isF ? fc : rc;
    o.d.push(dayNumOf(f[I.d]) - base); o.ent.push(code(D.ent, f[I.ent])); o.team.push(code(D.team, f[I.team]));
    o.cat.push(code(D.cat, f[I.cat])); o.tag.push(code(D.tag, f[I.tag])); o.ab.push(code(D.ab, f[I.ab])); o.src.push(code(D.src, f[I.src]));
    const p = f[I.pat]; o.pat.push(p ? code(D.pat, p) : 0); if (p) pats.add(p);
    const db = normVt(f[I.dbvt]); o.dbvt.push(db ? code(D.vt, db) : 0);
    if (isF) {
      fc.usr.push(code(D.user, f[I.usr])); fc.qcu.push(code(D.user, f[I.qcu]));
      fc.v.push(u16(f[I.verified])); fc.q.push(u16(f[I.qc_corr])); fc.m.push(u16(f[I.manual]));
    } else {
      rc.act.push(f[I.act] === 're-edit' ? 1 : 0); rc.reason.push(code(D.reason, f[I.reason])); rc.c.push(u16(f[I.verified]));
    }
  });
  const f = { n: fc.d.n }, r = { n: rc.d.n }, sq = { n: sc.d.n };
  Object.keys(fc).forEach(function (k) { f[k] = fc[k].done(); });
  Object.keys(sc).forEach(function (k) { if (k === 'n') sq.cnt = sc.n.done(); else sq[k] = sc[k].done(); });
  Object.keys(rc).forEach(function (k) { r[k] = rc[k].done(); });
  return { f: f, r: r, s: sq, base: base, pats: Array.from(pats) };
}

// A week whose VIN patterns are all decoded gets its final vehicle type (+ type source), drops the pattern column and
// merges rows that became identical.
const U16_KEYS = { d: 1, ent: 1, team: 1, usr: 1, qcu: 1, reason: 1 };
function collapseOne(o, kind) {
  const keys = kind === 'f' ? ['d', 'ent', 'team', 'usr', 'qcu', 'cat', 'tag', 'ab', 'src'] : kind === 's' ? ['d', 'ent', 'team', 'usr', 'qcu', 'src'] : ['d', 'ent', 'team', 'cat', 'tag', 'ab', 'src', 'act', 'reason'];
  const sums = kind === 'f' ? ['v', 'q', 'm'] : kind === 's' ? ['cnt', 'fail'] : ['c'];
  const idx = new Map(), out = {};
  keys.concat(['vt', 'vs']).forEach(function (k) { out[k] = new Col(U16_KEYS[k] ? Uint16Array : Uint8Array); });
  sums.forEach(function (k) { out[k] = new Col(Uint16Array); });
  for (let i = 0; i < o.n; i++) {
    const vt = vtOf(o.pat[i], o.dbvt[i]), vs = vsOf(o.pat[i], o.dbvt[i]);
    let key = vt + ',' + vs; for (let k = 0; k < keys.length; k++) key += ',' + o[keys[k]][i];
    const j = idx.get(key);
    if (j === undefined) {
      idx.set(key, out.vt.n);
      keys.forEach(function (k) { out[k].push(o[k][i]); }); out.vt.push(vt); out.vs.push(vs);
      sums.forEach(function (k) { out[k].push(o[k][i]); });
    } else sums.forEach(function (k) { out[k].a[j] = Math.min(65535, out[k].a[j] + o[k][i]); });
  }
  const res = { n: out.vt.n };
  Object.keys(out).forEach(function (k) { res[k] = out[k].done(); });
  return res;
}
function collapseReady() {
  chunks.forEach(function (c) {
    if (!c.f || c.collapsed) return;
    if (c.pats.some(function (p) { return !vinType.has(p); })) return;
    c.f = collapseOne(c.f, 'f'); c.r = collapseOne(c.r, 'r'); if (c.s) c.s = collapseOne(c.s, 's');
    c.collapsed = true; c.pats = []; dataVer++;
  });
}

/* ---------- image_reedit id bound ---------- */
let idMap = { at: 0, lo: 0, days: null };   // [UTC day number, min id that day], ascending
async function probeIdAt(config, live, key) {
  const STEP = 2000;
  let lo = 0, hi = 4294967295 - STEP;
  while (hi - lo > STEP) {
    const mid = Math.floor((lo + hi) / 2);
    const probe = 'SELECT toString(min(created_on)), count() FROM eventila.image_reedit WHERE id >= ' + mid
      + ' AND id < ' + (mid + STEP) + " SETTINGS final = 0, max_execution_time = 20, log_comment = 'delivery-metrics:ai-accuracy-idprobe'";
    // one-granule probe: a dropped keep-alive connection ('fetch failed') is retried once
    const j = await live.runClickHouse(config, probe).catch(function () { return live.runClickHouse(config, probe); });
    const row = j.data[0] || [];
    if (!Number(row[1]) || String(row[0]) >= key) hi = mid; else lo = mid;   // no rows = past the newest id
  }
  return lo;
}
async function ensureIdMap(config, live) {
  if (idMap.days && Date.now() - idMap.at < DAY) return;
  const lo = await probeIdAt(config, live, utcStr((firstDay() - 40) * DAY));
  const j = await live.runClickHouse(config, "SELECT toString(toDate(created_on)) AS d, min(id) FROM eventila.image_reedit WHERE id >= " + lo
    + " GROUP BY d ORDER BY d SETTINGS final = 0, max_execution_time = 60, log_comment = 'delivery-metrics:ai-accuracy-idmap'");
  idMap = { at: Date.now(), lo: lo, days: j.data.map(function (r) { return [dayNumOf(r[0]), Number(r[1])]; }) };
}
// An id <= the first image_reedit id created at/after ms: the min id of the last UTC day <= that day (ids rise with time).
function reeditIdFor(ms) {
  const d = Math.floor(ms / DAY);
  let pick = idMap.lo || 0;
  for (const e of idMap.days || []) { if (e[0] <= d) pick = e[1]; else break; }
  return pick;
}

let materializedOk = true;
function fillSql(startMs, endMs) {
  let sql = SQL.split('{{START}}').join(utcStr(startMs)).split('{{END}}').join(utcStr(endMs))
    .split('{{REEDIT_MIN_ID}}').join(String(reeditIdFor(startMs - 30 * DAY)));
  if (!materializedOk) sql = sql.replace(/ AS MATERIALIZED \(/g, ' AS (');
  return sql;
}
function settings(tag) {
  let s = materializedOk ? SETTINGS : SETTINGS.replace('enable_materialized_cte = 1, ', '');
  if (tag) s = s.replace("ai-accuracy-images'", 'ai-accuracy-' + tag + "'");
  return s;
}
// The shared login may refuse materialized CTEs: switch once to plain CTEs (same rows, more reads).
function refusedMaterialized(e) {
  if (materializedOk && /enable_materialized_cte|MATERIALIZED/i.test(e.message)) {
    console.warn('[ai-accuracy] materialized CTE refused, using plain CTEs: ' + e.message.slice(0, 160));
    materializedOk = false;
    return true;
  }
  return false;
}
async function runChunk(config, live, mon) {
  await ensureIdMap(config, live);
  const startMs = mon * DAY - IST_MS;
  const build = function () { return 'SELECT * FROM (\n' + fillSql(startMs, startMs + 7 * DAY) + '\n)' + settings(); };
  try { return await loadChunk(config, live, build()); }
  catch (e) { if (refusedMaterialized(e)) return loadChunk(config, live, build()); throw e; }
}

function sqlList(arr) { return arr.map(function (s) { return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }).join(','); }
async function refreshLookups(config, live) {
  const want = function (d, map) { return d.list.filter(function (s) { return s && !map.has(s); }); };
  const st = " SETTINGS max_execution_time = 60, log_comment = 'delivery-metrics:ai-accuracy-names'";
  const ent = want(D.ent, look.entName), team = want(D.team, look.teamName), user = want(D.user, look.user);
  try {
    for (let i = 0; i < ent.length; i += 3000) {
      const part = ent.slice(i, i + 3000);
      const j = await live.runClickHouse(config, "SELECT enterprise_id, any(name), any(ifNull(customer_segment, '')) FROM eventila.enterprise_details FINAL WHERE enterprise_id IN (" + sqlList(part) + ') GROUP BY enterprise_id' + st);
      j.data.forEach(function (r) { look.entName.set(r[0], r[1] || ''); look.entSeg.set(r[0], r[2] || ''); });
      // region + contracted Studio AI ARR (sum over the enterprise's non-test rooftops; as Image Insight cards 12135/12137)
      const k = await live.runClickHouse(config, "SELECT enterprise_id, anyIf(region, ifNull(region, '') NOT IN ('', 'Unknown')), sumIf(contracted_arr, ifNull(is_test_account, 0) = 0) FROM aggregated_data.aggregated_product_line_details FINAL WHERE _peerdb_is_deleted = 0 AND product_line_name = 'studioAi' AND enterprise_id IN (" + sqlList(part) + ') GROUP BY enterprise_id' + st);
      k.data.forEach(function (r) { if (r[1]) look.entRegion.set(r[0], r[1]); look.entArr.set(r[0], Number(r[2]) || 0); });
      part.forEach(function (s) { if (!look.entName.has(s)) look.entName.set(s, ''); });
    }
    for (let i = 0; i < team.length; i += 3000) {
      const part = team.slice(i, i + 3000);
      const j = await live.runClickHouse(config, 'SELECT team_id, any(team_name), any(enterprise_id) FROM eventila.enterprise_team_details FINAL WHERE team_id IN (' + sqlList(part) + ') GROUP BY team_id' + st);
      j.data.forEach(function (r) { look.teamName.set(r[0], r[1] || ''); look.teamEnt.set(r[0], r[2] || ''); });
      const k = await live.runClickHouse(config, "SELECT team_id, anyIf(region, ifNull(region, '') NOT IN ('', 'Unknown')), sumIf(contracted_arr, ifNull(is_test_account, 0) = 0) FROM aggregated_data.aggregated_product_line_details FINAL WHERE _peerdb_is_deleted = 0 AND product_line_name = 'studioAi' AND team_id IN (" + sqlList(part) + ') GROUP BY team_id' + st);
      k.data.forEach(function (r) { if (r[1]) look.teamRegion.set(r[0], r[1]); look.teamArr.set(r[0], Number(r[2]) || 0); });
      part.forEach(function (s) { if (!look.teamName.has(s)) look.teamName.set(s, ''); });
    }
    for (let i = 0; i < user.length; i += 5000) {
      const part = user.slice(i, i + 5000);
      const j = await live.runClickHouse(config, "SELECT user_id, any(if(email_id != '', email_id, user_name)) FROM eventila.user_details WHERE user_id IN (" + sqlList(part) + ') AND _peerdb_is_deleted = 0 GROUP BY user_id' + st);
      j.data.forEach(function (r) { look.user.set(r[0], r[1] || ''); });
      part.forEach(function (s) { if (!look.user.has(s)) look.user.set(s, ''); });
    }
  } catch (e) {
    console.error('[ai-accuracy] lookup failed:', e.message);
  }
  lookVer++;
}

function ensureFresh(config, live) {
  if (running) return running;
  const todo = staleList();
  if (!todo.length) return Promise.resolve();
  running = (async function () {
    const keep = new Set(weekKeys());
    chunks.forEach(function (c, k) { if (!keep.has(k)) chunks.delete(k); });
    for (let n = 0; n < todo.length; n++) {
      const mon = todo[n], t0 = Date.now();
      try {
        const data = await runChunk(config, live, mon);
        chunks.set(mon, { at: Date.now(), failedAt: 0, f: data.f, r: data.r, s: data.s, base: data.base, pats: data.pats, collapsed: false });
        dataVer++;
        lastError = null;
        queuePatterns(data.pats);
        collapseReady();
        const c = chunks.get(mon);
        console.log('[ai-accuracy] week ' + dayStr(mon) + ': ' + c.f.n + ' + ' + c.r.n + ' rows' + (c.collapsed ? '' : ' (VIN lookups pending)') + ', '
          + data.pats.length + ' VIN patterns, ' + (Date.now() - t0) + ' ms, rss ' + Math.round(process.memoryUsage().rss / 1e6) + ' MB');
      } catch (e) {
        const old = chunks.get(mon) || {};
        chunks.set(mon, Object.assign({}, old, { failedAt: Date.now() }));
        lastError = { at: new Date().toISOString(), week: dayStr(mon), message: String(e.message).slice(0, 300) };
        console.error('[ai-accuracy] week ' + dayStr(mon) + ' failed:', e.message);
      }
      if (n === 0 || n === todo.length - 1 || n % 6 === 5) await refreshLookups(config, live);
    }
  })().finally(function () { running = null; });
  return running;
}

/* ---------- labels ---------- */
const AB_ORDER = ['Hero', '0', '45', '90', '135', '180', '225', '270', '315', 'none'];
function abLabel(s) {
  if (s === 'Hero') return 'Hero angle (frame 1)';
  if (s === 'none') return 'No angle (not exterior)';
  const n = Number(s); return s !== '' && isFinite(n) ? n + '–' + (n === 315 ? 359 : n + 45) + '°' : s;
}
// enterprise contracted Studio AI ARR (USD) -> band
const ARR_BANDS = ['No ARR', '< $2.5k', '$2.5k–5k', '$5k–10k', '$10k–25k', '$25k–50k', '$50k+'];
function arrBand(a) { a = Number(a) || 0; return a <= 0 ? 0 : a < 2500 ? 1 : a < 5000 ? 2 : a < 10000 ? 3 : a < 25000 ? 4 : a < 50000 ? 5 : 6; }

// Per-code label caches (rebuilt when the lookups change): region per team (else enterprise), segment + ARR band per enterprise.
const SMALL = { region: makeDict(255), seg: makeDict(255) };
let codeCache = { ver: -1, teamRegion: null, entSeg: null, entArr: null };
function codeCaches() {
  if (codeCache.ver === lookVer && codeCache.teamRegion && codeCache.teamRegion.length >= D.team.list.length && codeCache.entSeg.length >= D.ent.list.length) return codeCache;
  const tr = new Int16Array(D.team.list.length + 1024).fill(-1);
  const es = new Uint8Array(D.ent.list.length + 1024).fill(code(SMALL.seg, 'Unknown')), ea = new Uint8Array(D.ent.list.length + 1024);
  for (let e = 0; e < D.ent.list.length; e++) { const id = D.ent.list[e]; es[e] = code(SMALL.seg, look.entSeg.get(id) || 'Unknown'); ea[e] = arrBand(look.entArr.get(id)); }
  codeCache = { ver: lookVer, teamRegion: tr, entSeg: es, entArr: ea };
  return codeCache;
}
function regionCode(cc, teamC, entC) {
  let r = cc.teamRegion[teamC];
  if (r < 0 || r === undefined) {
    // a rooftop can sit in several enterprises' rows only by data error; use its own region, else this row's enterprise's
    r = code(SMALL.region, look.teamRegion.get(D.team.list[teamC]) || look.entRegion.get(D.ent.list[entC]) || 'Unknown');
    if (look.teamRegion.get(D.team.list[teamC])) cc.teamRegion[teamC] = r;
  }
  return r;
}
// combined category|sub-ROI code (the same AI tag can appear under several categories)
const ctIdx = new Int32Array(65536).fill(-1), ctList = [];
function ctCode(cat, tag) { const k = cat * 256 + tag; let c = ctIdx[k]; if (c < 0) { c = ctList.length; ctList.push(k); ctIdx[k] = c; } return c; }

/* ---------- aggregation ---------- */
const DIMS = ['ent', 'team', 'usr', 'qcu', 'region', 'seg', 'arr', 'src', 'cat', 'tag', 'ab', 'vt'];
let dataVer = 0, lookVer = 0;

function parseList(v) { return String(v || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean); }
function parseFilter(q) {
  const set = function (d, v) { const a = parseList(v); if (!a.length) return null; const s = new Set(); a.forEach(function (x) { const c = d.map.get(x); s.add(c === undefined ? -1 : c); }); return s; };
  const arr = parseList(q.arr);
  return { ent: set(D.ent, q.ent), team: set(D.team, q.team), usr: set(D.user, q.usr), qcu: set(D.user, q.qcu), cat: set(D.cat, q.cat), tag: set(D.tag, q.tag),
    ab: set(D.ab, q.ab), src: set(D.src, q.src), vt: set(D.vt, q.vt), region: set(SMALL.region, q.region), seg: set(SMALL.seg, q.seg),
    arr: arr.length ? new Set(arr.map(function (x) { return ARR_BANDS.indexOf(x); })) : null };
}

function bucketsFor(from, to, grain) {
  const out = [];
  if (grain === 'day') for (let d = from; d <= to; d++) out.push({ from: d, to: d, label: dayStr(d) });
  else if (grain === 'week') { for (let m = mondayOf(from); m <= to; m += 7) out.push({ from: Math.max(m, from), to: Math.min(m + 6, to), label: dayStr(m) }); }
  else {
    const dt = new Date(from * DAY); let y = dt.getUTCFullYear(), mo = dt.getUTCMonth();
    for (;;) {
      const f = Math.floor(Date.UTC(y, mo, 1) / DAY), t = Math.floor(Date.UTC(y, mo + 1, 1) / DAY) - 1;
      if (f > to) break;
      out.push({ from: Math.max(f, from), to: Math.min(t, to), label: dayStr(f).slice(0, 7) });
      mo++; if (mo > 11) { mo = 0; y++; }
    }
  }
  return out;
}

// dense accumulator: one row of W numbers per code, codes seen are remembered
function Acc(n, W) { this.W = W; this.a = new Float64Array(Math.max(1, n) * W); this.seen = []; this.on = new Uint8Array(Math.max(1, n)); }
Acc.prototype.add = function (c, w, v, q, m, bi) {
  if (!this.on[c]) { this.on[c] = 1; this.seen.push(c); }
  const b = c * this.W; this.a[b + w] += v; this.a[b + w + 1] += q; this.a[b + w + 2] += m;
  if (bi >= 0) { const x = b + 6 + bi * 3; this.a[x] += v; this.a[x + 1] += q; this.a[x + 2] += m; }
};
Acc.prototype.row = function (c) { return Array.from(this.a.subarray(c * this.W, (c + 1) * this.W)); };

const tick = function () { return new Promise(function (r) { setImmediate(r); }); };
const aggCache = new Map();

// Builds the page's numbers for a range + filters. Async: yields to the event loop after every week, so /health and
// other requests are served while a big range is added up (a blocked loop got the task restarted, 2026-11-26).
async function aggregate(q) {
  const ckey = JSON.stringify([dataVer, lookVer, Math.floor(Date.now() / 600000), q.from, q.to, q.grain, q.ent, q.team, q.usr, q.qcu, q.cat, q.tag, q.ab, q.src, q.vt, q.region, q.seg, q.arr]);
  const hit = aggCache.get(ckey);
  if (hit) return hit;
  const today = istDayNum(Date.now()), held = firstDay();
  let from = q.from ? dayNumOf(q.from) : today - 29, to = q.to ? dayNumOf(q.to) : today;
  if (!isFinite(from)) from = today - 29;
  if (!isFinite(to) || to > today) to = today;
  if (from < held) from = held;
  if (from > to) from = to;
  const len = to - from + 1;
  // previous period of the same length; none when the data held doesn't cover all of it
  const pto = from - 1, pfrom = from - len >= held ? from - len : from;
  let grain = q.grain === 'day' || q.grain === 'week' || q.grain === 'month' ? q.grain : (len <= 45 ? 'day' : len <= 190 ? 'week' : 'month');
  if (grain === 'day' && len > 120) grain = 'week';
  const buckets = bucketsFor(from, to, grain);
  const B = buckets.length, NB = Math.min(B, 8);
  const lo = Math.min(pfrom, from), span = to - lo + 1;
  const slot = new Int8Array(span).fill(-1), bidx = new Int16Array(span).fill(-1);
  for (let d = from; d <= to; d++) slot[d - lo] = 0;
  if (pto >= pfrom) for (let d = pfrom; d <= pto; d++) slot[d - lo] = 1;
  buckets.forEach(function (b, i) { for (let d = b.from; d <= b.to; d++) bidx[d - lo] = i; });
  const flt = parseFilter(q);
  const cc = codeCaches();
  const W = 6 + NB * 3;                          // per row: cur v,q,m, prev v,q,m, last NB buckets v,q,m
  const trend = new Float64Array(B * 3), tot = new Float64Array(6), vsrc = new Float64Array(4);
  const acc = {
    ent: new Acc(D.ent.list.length, W), team: new Acc(D.team.list.length, W), usr: new Acc(D.user.list.length, W), qcu: new Acc(D.user.list.length, W),
    region: new Acc(256, W), seg: new Acc(256, W), arr: new Acc(ARR_BANDS.length, W), src: new Acc(256, W), cat: new Acc(256, W),
    tag: new Acc(65536, W), ab: new Acc(256, W), vt: new Acc(256, W)
  };
  const vtSrc = new Float64Array(256 * 4);       // vt -> images by type source [Internet, Spyne, not found, pending]
  const teamEnt = new Int32Array(D.team.list.length + 1).fill(-1), usrMeta = new Int32Array((D.user.list.length + 1) * 2).fill(-1);
  const reasons = new Map();

  for (const c of chunks.values()) {
    if (!c.f) continue;
    for (const o of [c.f, c.r]) {
      const isF = o === c.f;
      if (!isF && (flt.usr || flt.qcu)) continue;   // reasons have no user columns
      const n = o.n, d = o.d, base = c.base - lo;
      for (let i = 0; i < n; i++) {
        const dd = d[i] + base;
        if (dd < 0 || dd >= span) continue;
        const s = slot[dd]; if (s < 0) continue;
        const ent = o.ent[i], team = o.team[i];
        if (flt.ent && !flt.ent.has(ent)) continue;
        if (flt.team && !flt.team.has(team)) continue;
        if (isF && flt.usr && !flt.usr.has(o.usr[i])) continue;
        if (isF && flt.qcu && !flt.qcu.has(o.qcu[i])) continue;
        if (flt.cat && !flt.cat.has(o.cat[i])) continue;
        if (flt.tag && !flt.tag.has(o.tag[i])) continue;
        if (flt.ab && !flt.ab.has(o.ab[i])) continue;
        if (flt.src && !flt.src.has(o.src[i])) continue;
        const vt = o.vt ? o.vt[i] : vtOf(o.pat[i], o.dbvt[i]);
        if (flt.vt && !flt.vt.has(vt)) continue;
        const reg = regionCode(cc, team, ent);
        if (flt.region && !flt.region.has(reg)) continue;
        const seg = cc.entSeg[ent];
        if (flt.seg && !flt.seg.has(seg)) continue;
        const ab = cc.entArr[ent];
        if (flt.arr && !flt.arr.has(ab)) continue;
        const bi0 = s === 0 ? bidx[dd] : -1, bi = bi0 >= B - NB ? bi0 - (B - NB) : -1;
        if (!isF) {
          const key = o.act[i] * 1e6 + o.reason[i];
          let a = reasons.get(key); if (!a) { a = new Float64Array(2 + NB); reasons.set(key, a); }
          a[s] += o.c[i]; if (bi >= 0) a[2 + bi] += o.c[i];
          continue;
        }
        const v = o.v[i], qq = o.q[i], m = o.m[i], w = s * 3;
        tot[w] += v; tot[w + 1] += qq; tot[w + 2] += m;
        if (bi0 >= 0) { trend[bi0 * 3] += v; trend[bi0 * 3 + 1] += qq; trend[bi0 * 3 + 2] += m; }
        if (s === 0) { const vs = o.vs ? o.vs[i] : vsOf(o.pat[i], o.dbvt[i]); vsrc[vs] += v; vtSrc[vt * 4 + vs] += v; }
        acc.ent.add(ent, w, v, qq, m, bi); acc.team.add(team, w, v, qq, m, bi); acc.usr.add(o.usr[i], w, v, qq, m, bi); acc.qcu.add(o.qcu[i], w, v, qq, m, bi);
        acc.region.add(reg, w, v, qq, m, bi); acc.seg.add(seg, w, v, qq, m, bi); acc.arr.add(ab, w, v, qq, m, bi);
        acc.src.add(o.src[i], w, v, qq, m, bi); acc.cat.add(o.cat[i], w, v, qq, m, bi); acc.tag.add(ctCode(o.cat[i], o.tag[i]), w, v, qq, m, bi);
        acc.ab.add(o.ab[i], w, v, qq, m, bi); acc.vt.add(vt, w, v, qq, m, bi);
        if (teamEnt[team] < 0) teamEnt[team] = ent;
        if (usrMeta[o.usr[i] * 2] < 0) { usrMeta[o.usr[i] * 2] = ent; usrMeta[o.usr[i] * 2 + 1] = team; }
      }
    }
    await tick();
  }

  // sequencing (VIN level): cat / sub-ROI / angle filters don't apply (a VIN has images of every kind)
  const SQ_DIMS = ['ent', 'team', 'usr', 'qcu', 'region', 'seg', 'arr', 'src', 'vt'];
  const sqAcc = {}; SQ_DIMS.forEach(function (k) { sqAcc[k] = new Acc(k === 'ent' ? D.ent.list.length : k === 'team' ? D.team.list.length : (k === 'usr' || k === 'qcu') ? D.user.list.length : 256, W); });
  const sqTot = new Float64Array(6), sqTrend = new Float64Array(B * 3);
  for (const c of chunks.values()) {
    const o = c.s; if (!o) continue;
    const base = c.base - lo;
    for (let i = 0; i < o.n; i++) {
      const dd = o.d[i] + base;
      if (dd < 0 || dd >= span) continue;
      const s = slot[dd]; if (s < 0) continue;
      const ent = o.ent[i], team = o.team[i];
      if (flt.ent && !flt.ent.has(ent)) continue;
      if (flt.team && !flt.team.has(team)) continue;
      if (flt.usr && !flt.usr.has(o.usr[i])) continue;
      if (flt.qcu && !flt.qcu.has(o.qcu[i])) continue;
      if (flt.src && !flt.src.has(o.src[i])) continue;
      const vt = o.vt ? o.vt[i] : vtOf(o.pat[i], o.dbvt[i]);
      if (flt.vt && !flt.vt.has(vt)) continue;
      const reg = regionCode(cc, team, ent); if (flt.region && !flt.region.has(reg)) continue;
      const seg = cc.entSeg[ent]; if (flt.seg && !flt.seg.has(seg)) continue;
      const ab = cc.entArr[ent]; if (flt.arr && !flt.arr.has(ab)) continue;
      const n = o.cnt[i], f = o.fail[i], w = s * 3;
      const bi0 = s === 0 ? bidx[dd] : -1, bi = bi0 >= B - NB ? bi0 - (B - NB) : -1;
      sqTot[w] += n; sqTot[w + 1] += f;
      if (bi0 >= 0) { sqTrend[bi0 * 3] += n; sqTrend[bi0 * 3 + 1] += f; }
      sqAcc.ent.add(ent, w, n, f, 0, bi); sqAcc.team.add(team, w, n, f, 0, bi); sqAcc.usr.add(o.usr[i], w, n, f, 0, bi); sqAcc.qcu.add(o.qcu[i], w, n, f, 0, bi);
      sqAcc.region.add(reg, w, n, f, 0, bi); sqAcc.seg.add(seg, w, n, f, 0, bi); sqAcc.arr.add(ab, w, n, f, 0, bi); sqAcc.src.add(o.src[i], w, n, f, 0, bi); sqAcc.vt.add(vt, w, n, f, 0, bi);
      if (teamEnt[team] < 0) teamEnt[team] = ent;
    }
    await tick();
  }

  const entName = function (c) { const id = D.ent.list[c]; return look.entName.get(id) || id || '(none)'; };
  const rowsOf = function (k, A) {
    A = A || acc[k]; const out = [];
    A.seen.forEach(function (key) {
      let id, name, sub = '', arr;
      if (k === 'ent') { id = D.ent.list[key]; name = entName(key); sub = SMALL.seg.list[cc.entSeg[key]] || ''; arr = look.entArr.get(id) || 0; }
      else if (k === 'team') { id = D.team.list[key]; name = look.teamName.get(id) || id || '(no team)'; sub = teamEnt[key] >= 0 ? entName(teamEnt[key]) : ''; arr = look.teamArr.get(id) || 0; }
      else if (k === 'usr') { id = D.user.list[key]; name = look.user.get(id) || id || '(unknown)'; const e = usrMeta[key * 2], t = usrMeta[key * 2 + 1]; if (e >= 0) sub = entName(e) + (look.teamName.get(D.team.list[t]) ? ' · ' + look.teamName.get(D.team.list[t]) : ''); }
      else if (k === 'qcu') { id = D.user.list[key]; name = look.user.get(id) || id || '(unknown)'; }
      else if (k === 'region' || k === 'seg') { id = SMALL[k].list[key]; name = id; }
      else if (k === 'arr') { id = ARR_BANDS[key]; name = id; }
      else if (k === 'tag') { const ck = ctList[key], ct = D.cat.list[Math.floor(ck / 256)], tg = D.tag.list[ck % 256]; id = tg; name = tg; sub = ct; }
      else if (k === 'ab') { id = D.ab.list[key]; name = abLabel(id); }
      else { id = D[k].list[key]; name = id || '(none)'; }
      const row = { id: id, name: name, sub: sub, p: A.row(key) };
      if (arr !== undefined) row.arr = arr;
      if (k === 'vt' && A === acc.vt) row.vsrc = Array.from(vtSrc.subarray(key * 4, key * 4 + 4));
      out.push(row);
    });
    if (k === 'ab') out.sort(function (x, y) { return AB_ORDER.indexOf(x.id) - AB_ORDER.indexOf(y.id); });
    if (k === 'arr') out.sort(function (x, y) { return ARR_BANDS.indexOf(x.id) - ARR_BANDS.indexOf(y.id); });
    return out;
  };
  const dimsOut = {}; DIMS.forEach(function (k) { dimsOut[k] = rowsOf(k); });
  const sqDims = {}; SQ_DIMS.forEach(function (k) { sqDims[k] = rowsOf(k, sqAcc[k]).map(function (r) { delete r.vsrc; return r; }); });
  const rs = [];
  reasons.forEach(function (a, key) { rs.push({ act: key >= 1e6 ? 'manual' : 'qc', reason: D.reason.list[key % 1e6], p: Array.from(a) }); });
  const out = {
    range: { from: dayStr(from), to: dayStr(to), prevFrom: pto >= pfrom ? dayStr(pfrom) : null, prevTo: pto >= pfrom ? dayStr(pto) : null, days: len, held: dayStr(held), today: dayStr(today) },
    grain: grain,
    buckets: buckets.map(function (b) { return { from: dayStr(b.from), to: dayStr(b.to), label: b.label }; }),
    trendBuckets: NB,
    tot: Array.from(tot), trend: Array.from(trend), dims: dimsOut, reasons: rs, reasonsHidden: !!(flt.usr || flt.qcu),
    vtSource: { online: vsrc[0], db: vsrc[1], none: vsrc[2], pending: vsrc[3] },
    // sequencing: tot = [VINs, reordered, -, prev VINs, prev reordered, -]; trend per bucket [VINs, reordered, -]
    seq: { tot: Array.from(sqTot), trend: Array.from(sqTrend), dims: sqDims, ignoresFilters: !!(flt.cat || flt.tag || flt.ab) }
  };
  if (aggCache.size > 40) aggCache.clear();
  aggCache.set(ckey, out);
  return out;
}

function status() {
  const keys = weekKeys();
  const loaded = keys.filter(function (k) { const c = chunks.get(k); return c && c.f; });
  const ats = loaded.map(function (k) { return chunks.get(k).at; });
  return {
    weeks: keys.length, loaded: loaded.length, refreshing: !!running,
    newestAt: ats.length ? new Date(Math.max.apply(null, ats)).toISOString() : null,
    held: dayStr(firstDay()), lastError: lastError,
    vin: { decoded: vinType.size, queued: vinQueued.size, running: vinRunning, errors: vinErrors }
  };
}

let optCache = { key: '', data: null };
async function options() {
  const key = dataVer + '|' + lookVer;
  if (optCache.data && optCache.key === key) return optCache.data;
  const cc = codeCaches();
  const tot = { ent: new Float64Array(D.ent.list.length), cat: new Float64Array(256), tag: new Float64Array(256), ab: new Float64Array(256), src: new Float64Array(256),
    vt: new Float64Array(256), region: new Float64Array(256), seg: new Float64Array(256), arr: new Float64Array(ARR_BANDS.length) };
  const vtS = new Float64Array(256 * 4);
  for (const c of chunks.values()) {
    if (!c.f) continue; const f = c.f;
    for (let i = 0; i < f.n; i++) {
      const v = f.v[i], vt = f.vt ? f.vt[i] : vtOf(f.pat[i], f.dbvt[i]), vs = f.vs ? f.vs[i] : vsOf(f.pat[i], f.dbvt[i]);
      tot.ent[f.ent[i]] += v; tot.cat[f.cat[i]] += v; tot.tag[f.tag[i]] += v; tot.ab[f.ab[i]] += v; tot.src[f.src[i]] += v;
      tot.vt[vt] += v; tot.region[regionCode(cc, f.team[i], f.ent[i])] += v; tot.seg[cc.entSeg[f.ent[i]]] += v; tot.arr[cc.entArr[f.ent[i]]] += v;
      vtS[vt * 4 + vs] += v;
    }
    await tick();
  }
  const list = function (arr, nameOf, keep0) {
    const o = []; for (let k = 0; k < arr.length; k++) if (arr[k] > 0 && (k || keep0)) o.push({ k: k, n: arr[k] });
    return o.sort(function (a, b) { return b.n - a.n; }).map(function (e) { const x = nameOf(e.k); return { id: x[0], name: x[1], n: e.n }; });
  };
  const data = {
    ent: list(tot.ent, function (k) { const id = D.ent.list[k]; return [id, look.entName.get(id) || id]; }),
    cat: list(tot.cat, function (k) { return [D.cat.list[k], D.cat.list[k]]; }),
    tag: list(tot.tag, function (k) { return [D.tag.list[k], D.tag.list[k]]; }),
    src: list(tot.src, function (k) { return [D.src.list[k], D.src.list[k]]; }),
    vt: list(tot.vt, function (k) { return [D.vt.list[k], D.vt.list[k]]; }).map(function (o) { const c = D.vt.map.get(o.id); o.web = vtS[c * 4]; o.spyne = vtS[c * 4 + 1]; o.none = vtS[c * 4 + 2]; o.pending = vtS[c * 4 + 3]; return o; }),
    ab: list(tot.ab, function (k) { return [D.ab.list[k], abLabel(D.ab.list[k])]; }).sort(function (x, y) { return AB_ORDER.indexOf(x.id) - AB_ORDER.indexOf(y.id); }),
    region: list(tot.region, function (k) { return [SMALL.region.list[k], SMALL.region.list[k]]; }),
    seg: list(tot.seg, function (k) { return [SMALL.seg.list[k], SMALL.seg.list[k]]; }),
    arr: list(tot.arr, function (k) { return [ARR_BANDS[k], ARR_BANDS[k]]; }, true).sort(function (x, y) { return ARR_BANDS.indexOf(x.id) - ARR_BANDS.indexOf(y.id); })
  };
  optCache = { key: key, data: data };
  return data;
}

/* ---------- VIN level (on demand) ---------- */
const vinCache = new Map();
let vinQueryRunning = false;
async function vinRows(config, live, q) {
  const today = istDayNum(Date.now());
  let from = q.from ? dayNumOf(q.from) : today - 6, to = q.to ? dayNumOf(q.to) : today;
  if (!isFinite(from) || !isFinite(to)) throw Object.assign(new Error('Bad dates'), { status: 400 });
  if (to > today) to = today;
  if (from > to) from = to;
  if (to - from + 1 > VIN_MAX_DAYS) throw Object.assign(new Error('Pick a range of ' + VIN_MAX_DAYS + ' days or less to see VINs.'), { status: 400 });
  const key = JSON.stringify([from, to, q.ent, q.team, q.usr, q.qcu, q.cat, q.tag, q.ab, q.src, q.vt, q.region, q.seg]);
  const hit = vinCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60000) return hit.data;
  if (vinQueryRunning) throw Object.assign(new Error('Another VIN list is loading — try again in a few seconds.'), { status: 429 });
  vinQueryRunning = true;
  try {
    await ensureIdMap(config, live);
    let ents = parseList(q.ent);
    const segs = parseList(q.seg);
    if (segs.length) {   // segment -> enterprise list (from the lookups)
      const s = new Set(segs);
      const e = Array.from(look.entName.keys()).filter(function (id) { return s.has(look.entSeg.get(id) || 'Unknown'); });
      ents = ents.length ? ents.filter(function (x) { return e.indexOf(x) >= 0; }) : e;
      if (!ents.length) ents = ['-'];
    }
    const conds = [];
    const inc = function (col, arr) { if (arr.length) conds.push(col + ' IN (' + sqlList(arr) + ')'); };
    inc('ent', ents); inc('team', parseList(q.team)); inc('usr', parseList(q.usr)); inc('qcu', parseList(q.qcu)); inc('cat', parseList(q.cat));
    inc('tag', parseList(q.tag)); inc('ab', parseList(q.ab)); inc('src', parseList(q.src));
    const startMs = from * DAY - IST_MS, endMs = (to + 1) * DAY - IST_MS;
    const build = function () {
      const sql = fillSql(startMs, endMs);
      const withPart = sql.slice(0, sql.indexOf("\nSELECT 'f' AS kind"));
      return 'SELECT * FROM (\n' + withPart
        + "\nSELECT sku, any(vin) AS vin, any(ent) AS ent, any(team) AS team, any(usr) AS usr, any(src) AS src, any(pat) AS pat, any(dbvt) AS dbvt,"
        + ' toString(min(d)) AS first_day, count() AS verified, countIf(r.has_man = 0 AND r.has_qc = 1) AS qc_corr, countIf(r.has_man = 1) AS manual'
        + '\nFROM base LEFT JOIN reimg r ON r.image_id = base.image_id'
        + (conds.length ? '\nWHERE ' + conds.join(' AND ') : '')
        + '\nGROUP BY sku ORDER BY (qc_corr + manual) DESC, verified DESC LIMIT 20000\n)' + settings('vins');
    };
    const vtWant = parseList(q.vt), regWant = parseList(q.region);
    const pats = [], rows = [];
    let total = 0, I = null;
    const run = function () {
      rows.length = 0; total = 0;
      return live.streamClickHouse(config, build(), function (names) { I = {}; names.forEach(function (n, i) { I[n] = i; }); }, function (r) {
        total++;
        const pat = r[I.pat] || '';
        if (pat && !vinType.has(pat)) pats.push(pat);
        const online = pat ? vinType.get(pat) : '';
        const db = normVt(r[I.dbvt]);
        const team = r[I.team], ent = r[I.ent];
        const row = {
          sku: r[I.sku], vin: r[I.vin], ent: ent, entName: look.entName.get(ent) || ent, team: team, teamName: look.teamName.get(team) || '',
          user: look.user.get(r[I.usr]) || r[I.usr], src: r[I.src], vt: online || db || 'Other', vtWeb: online || '', vtSpyne: db || '',
          region: look.teamRegion.get(team) || look.entRegion.get(ent) || 'Unknown', day: r[I.first_day],
          v: Number(r[I.verified]), q: Number(r[I.qc_corr]), m: Number(r[I.manual])
        };
        if ((!vtWant.length || vtWant.indexOf(row.vt) >= 0) && (!regWant.length || regWant.indexOf(row.region) >= 0)) rows.push(row);
      });
    };
    try { await run(); } catch (e) { if (refusedMaterialized(e)) await run(); else throw e; }
    if (pats.length) queuePatterns(pats);
    const data = { from: dayStr(from), to: dayStr(to), rows: rows.slice(), capped: total >= 20000 };
    if (vinCache.size > 20) vinCache.clear();
    vinCache.set(key, { at: Date.now(), data: data });
    return data;
  } finally { vinQueryRunning = false; }
}

function matches(p) { return typeof p === 'string' && (p === BASE || p.indexOf(BASE + '/') === 0); }

// Mount after the per-page gate (pageForPath maps BASE to 'main', so the main dashboard's list applies).
function mount(app, config, deps) {
  const live = deps.live;
  app.get([BASE, BASE + '/'], function (req, res) { res.set('Cache-Control', 'no-cache').sendFile(PAGE); });
  app.get(BASE + '/api/data', function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!live.configured(config)) return res.status(500).json({ error: 'ClickHouse is not configured.' });
    ensureFresh(config, live).catch(function () {});           // background; the page polls while loading
    (async function () {
      const out = Object.assign({}, await aggregate(req.query || {}));
      out.options = await options();
      out.status = status();
      res.json(out);
    })().catch(function (e) {
      console.error('[ai-accuracy] aggregate failed:', e);
      res.status(500).json({ error: 'Could not build the data.' });
    });
  });
  app.get(BASE + '/api/vins', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!live.configured(config)) return res.status(500).json({ error: 'ClickHouse is not configured.' });
    try { res.json(await vinRows(config, live, req.query || {})); }
    catch (e) {
      if (!e.status) console.error('[ai-accuracy] VIN list failed:', e.message);
      res.status(e.status || 502).json({ error: e.status ? e.message : 'Could not load the VIN list. Try again shortly.' });
    }
  });
  app.get(BASE + '/api/status', function (req, res) { res.set('Cache-Control', 'no-store').json(Object.assign(status(), { rssMB: Math.round(process.memoryUsage().rss / 1e6) })); });
}

module.exports = { BASE, matches, mount, _test: { aggregate, options, status, ensureFresh, vinRows, chunks, vinType, mapBody, collapseReady, HISTORY_MONTHS, D, look } };
