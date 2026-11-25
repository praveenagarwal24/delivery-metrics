// ai_accuracy.js — AI Accuracy (Images) page at /ai-accuracy-images.
//
// Tracks how often the AI output of an image needed a fix at QC — by enterprise, team, user (uploader), QC agent,
// region, customer segment, source, image category, sub-ROI, angle, vehicle type and VIN — for any date range (the
// page's range picker), compared with the previous range of the same length. Definition = Metabase dashboard 1711
// ("Studio AI Analytics - Lakshay", tab "Images - AI & QC", card 11925). See sql/ai_accuracy/images.sql.
//
// Data (ClickHouse Playbook / Query Doctor rules):
// - sql/ai_accuracy/images.sql runs ONE IST WEEK AT A TIME for HISTORY_WEEKS weeks (this week + 26 complete), only when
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
// Access: same list as the main dashboard (pageForPath -> 'main').
const path = require('path');
const fs = require('fs');

const BASE = '/ai-accuracy-images';
const PAGE = path.join(__dirname, 'public', 'ai-accuracy-images.html');
const SQL = fs.readFileSync(path.join(__dirname, 'sql', 'ai_accuracy', 'images.sql'), 'utf8');
const HISTORY_WEEKS = Number(process.env.AI_ACC_WEEKS) || 27;   // env override only for local tests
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
const look = { entName: new Map(), entSeg: new Map(), entRegion: new Map(), teamName: new Map(), teamEnt: new Map(), teamRegion: new Map(), user: new Map() };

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
function weekKeys() { const m = mondayOf(istDayNum(Date.now())); const o = []; for (let i = 0; i < HISTORY_WEEKS; i++) o.push(m - 7 * i); return o; }
function firstDay() { return mondayOf(istDayNum(Date.now())) - 7 * (HISTORY_WEEKS - 1); }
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
const R_COLS = { d: Uint16Array, ent: Uint16Array, team: Uint16Array, cat: Uint8Array, tag: Uint8Array, ab: Uint8Array, src: Uint8Array,
  pat: Int32Array, dbvt: Uint8Array, act: Uint8Array, reason: Uint16Array, c: Uint16Array };
function u16(x) { x = Number(x) || 0; return x > 65535 ? 65535 : x; }

// Streams one chunk query into typed columns.
async function loadChunk(config, live, sql) {
  const base = firstDay() - 400;   // day offset base for Uint16 days
  const fc = {}, rc = {};
  Object.keys(F_COLS).forEach(function (k) { fc[k] = new Col(F_COLS[k]); });
  Object.keys(R_COLS).forEach(function (k) { rc[k] = new Col(R_COLS[k]); });
  const pats = new Set();
  let I = null;
  await live.streamClickHouse(config, sql, function (names) {
    I = {}; names.forEach(function (n, i) { I[n] = i; });
    ['kind', 'd', 'ent', 'team', 'usr', 'qcu', 'cat', 'tag', 'ab', 'src', 'pat', 'dbvt', 'act', 'reason', 'verified', 'qc_corr', 'manual']
      .forEach(function (n) { if (I[n] === undefined) throw new Error('chunk SQL lost column ' + n); });
  }, function (f) {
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
  const f = { n: fc.d.n }, r = { n: rc.d.n };
  Object.keys(fc).forEach(function (k) { f[k] = fc[k].done(); });
  Object.keys(rc).forEach(function (k) { r[k] = rc[k].done(); });
  return { f: f, r: r, base: base, pats: Array.from(pats) };
}

// A week whose VIN patterns are all decoded gets its final vehicle type (+ type source), drops the pattern column and
// merges rows that became identical.
const U16_KEYS = { d: 1, ent: 1, team: 1, usr: 1, qcu: 1, reason: 1 };
function collapseOne(o, isF) {
  const keys = isF ? ['d', 'ent', 'team', 'usr', 'qcu', 'cat', 'tag', 'ab', 'src'] : ['d', 'ent', 'team', 'cat', 'tag', 'ab', 'src', 'act', 'reason'];
  const sums = isF ? ['v', 'q', 'm'] : ['c'];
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
    c.f = collapseOne(c.f, true); c.r = collapseOne(c.r, false);
    c.collapsed = true; c.pats = [];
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

const regionCache = new Map();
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
      const k = await live.runClickHouse(config, "SELECT enterprise_id, any(region) FROM aggregated_data.aggregated_product_line_details FINAL WHERE _peerdb_is_deleted = 0 AND product_line_name = 'studioAi' AND ifNull(region, '') NOT IN ('', 'Unknown') AND enterprise_id IN (" + sqlList(part) + ') GROUP BY enterprise_id' + st);
      k.data.forEach(function (r) { look.entRegion.set(r[0], r[1] || ''); });
      part.forEach(function (s) { if (!look.entName.has(s)) look.entName.set(s, ''); });
    }
    for (let i = 0; i < team.length; i += 3000) {
      const part = team.slice(i, i + 3000);
      const j = await live.runClickHouse(config, 'SELECT team_id, any(team_name), any(enterprise_id) FROM eventila.enterprise_team_details FINAL WHERE team_id IN (' + sqlList(part) + ') GROUP BY team_id' + st);
      j.data.forEach(function (r) { look.teamName.set(r[0], r[1] || ''); look.teamEnt.set(r[0], r[2] || ''); });
      const k = await live.runClickHouse(config, "SELECT team_id, any(region) FROM aggregated_data.aggregated_product_line_details FINAL WHERE _peerdb_is_deleted = 0 AND product_line_name = 'studioAi' AND ifNull(region, '') NOT IN ('', 'Unknown') AND team_id IN (" + sqlList(part) + ') GROUP BY team_id' + st);
      k.data.forEach(function (r) { look.teamRegion.set(r[0], r[1] || ''); });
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
  regionCache.clear();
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
        chunks.set(mon, { at: Date.now(), failedAt: 0, f: data.f, r: data.r, base: data.base, pats: data.pats, collapsed: false });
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
function regionOf(teamC, entC) {
  const key = teamC * 65536 + entC;
  let r = regionCache.get(key);
  if (r === undefined) {
    r = look.teamRegion.get(D.team.list[teamC]) || look.entRegion.get(D.ent.list[entC]) || 'Unknown';
    regionCache.set(key, r);
  }
  return r;
}
function segOf(entC) { return look.entSeg.get(D.ent.list[entC]) || 'Unknown'; }

/* ---------- aggregation ---------- */
const DIMS = ['ent', 'team', 'usr', 'qcu', 'region', 'seg', 'src', 'cat', 'tag', 'ab', 'vt'];

function parseList(v) { return String(v || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean); }
function parseFilter(q) {
  const set = function (d, v) { const a = parseList(v); if (!a.length) return null; const s = new Set(); a.forEach(function (x) { const c = d.map.get(x); s.add(c === undefined ? -1 : c); }); return s; };
  const strSet = function (v) { const a = parseList(v); return a.length ? new Set(a) : null; };
  return { ent: set(D.ent, q.ent), team: set(D.team, q.team), usr: set(D.user, q.usr), qcu: set(D.user, q.qcu), cat: set(D.cat, q.cat), tag: set(D.tag, q.tag),
    ab: set(D.ab, q.ab), src: set(D.src, q.src), vt: set(D.vt, q.vt), region: strSet(q.region), seg: strSet(q.seg) };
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

function aggregate(q) {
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
  const W = 6 + NB * 3;                          // per row: cur v,q,m, prev v,q,m, last NB buckets v,q,m
  const trend = new Float64Array(B * 3);
  const tot = new Float64Array(6);
  const dims = {}; DIMS.forEach(function (k) { dims[k] = new Map(); });
  const vsrc = new Float64Array(4);
  const vtSrc = new Map();                      // vt -> images by type source [Internet, Spyne, not found, pending], current range
  const meta = { team: new Map(), usr: new Map() };
  const reasons = new Map();
  const add = function (k, key, w, v, qq, m, bi) {
    let a = dims[k].get(key); if (!a) { a = new Float64Array(W); dims[k].set(key, a); }
    a[w] += v; a[w + 1] += qq; a[w + 2] += m;
    if (bi >= 0) { a[6 + bi * 3] += v; a[6 + bi * 3 + 1] += qq; a[6 + bi * 3 + 2] += m; }
  };

  chunks.forEach(function (c) {
    if (!c.f) return;
    for (const o of [c.f, c.r]) {
      const isF = o === c.f;
      if (!isF && (flt.usr || flt.qcu)) continue;   // reasons have no user columns
      for (let i = 0; i < o.n; i++) {
        const dd = o.d[i] + c.base - lo;
        if (dd < 0 || dd >= span) continue;
        const s = slot[dd]; if (s < 0) continue;
        if (flt.ent && !flt.ent.has(o.ent[i])) continue;
        if (flt.team && !flt.team.has(o.team[i])) continue;
        if (isF && flt.usr && !flt.usr.has(o.usr[i])) continue;
        if (isF && flt.qcu && !flt.qcu.has(o.qcu[i])) continue;
        if (flt.cat && !flt.cat.has(o.cat[i])) continue;
        if (flt.tag && !flt.tag.has(o.tag[i])) continue;
        if (flt.ab && !flt.ab.has(o.ab[i])) continue;
        if (flt.src && !flt.src.has(o.src[i])) continue;
        const vt = o.vt ? o.vt[i] : vtOf(o.pat[i], o.dbvt[i]);
        if (flt.vt && !flt.vt.has(vt)) continue;
        const reg = regionOf(o.team[i], o.ent[i]);
        if (flt.region && !flt.region.has(reg)) continue;
        const seg = segOf(o.ent[i]);
        if (flt.seg && !flt.seg.has(seg)) continue;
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
        if (s === 0) {
          const vs = o.vs ? o.vs[i] : vsOf(o.pat[i], o.dbvt[i]);
          vsrc[vs] += v;
          let t = vtSrc.get(vt); if (!t) { t = [0, 0, 0, 0]; vtSrc.set(vt, t); } t[vs] += v;
        }
        add('ent', o.ent[i], w, v, qq, m, bi); add('team', o.team[i], w, v, qq, m, bi); add('usr', o.usr[i], w, v, qq, m, bi);
        add('qcu', o.qcu[i], w, v, qq, m, bi); add('region', reg, w, v, qq, m, bi); add('seg', seg, w, v, qq, m, bi);
        add('src', o.src[i], w, v, qq, m, bi); add('cat', o.cat[i], w, v, qq, m, bi); add('tag', o.cat[i] * 256 + o.tag[i], w, v, qq, m, bi);
        add('ab', o.ab[i], w, v, qq, m, bi); add('vt', vt, w, v, qq, m, bi);
        if (!meta.team.has(o.team[i])) meta.team.set(o.team[i], o.ent[i]);
        if (!meta.usr.has(o.usr[i])) meta.usr.set(o.usr[i], [o.ent[i], o.team[i]]);
      }
    }
  });

  const entName = function (c) { const id = D.ent.list[c]; return look.entName.get(id) || id || '(none)'; };
  const rowsOf = function (k) {
    const out = [];
    dims[k].forEach(function (a, key) {
      let id, name, sub = '';
      if (k === 'ent') { id = D.ent.list[key]; name = entName(key); sub = segOf(key); }
      else if (k === 'team') { id = D.team.list[key]; name = look.teamName.get(id) || id || '(no team)'; sub = entName(meta.team.get(key)); }
      else if (k === 'usr') { id = D.user.list[key]; name = look.user.get(id) || id || '(unknown)'; const mm = meta.usr.get(key); if (mm) sub = entName(mm[0]) + (look.teamName.get(D.team.list[mm[1]]) ? ' · ' + look.teamName.get(D.team.list[mm[1]]) : ''); }
      else if (k === 'qcu') { id = D.user.list[key]; name = look.user.get(id) || id || '(unknown)'; }
      else if (k === 'region' || k === 'seg') { id = key; name = key; }
      else if (k === 'tag') { const ct = D.cat.list[Math.floor(key / 256)], tg = D.tag.list[key % 256]; id = tg; name = tg; sub = ct; }
      else if (k === 'ab') { id = D.ab.list[key]; name = abLabel(id); }
      else { id = D[k].list[key]; name = id || '(none)'; }
      const p = new Array(a.length); for (let x = 0; x < a.length; x++) p[x] = a[x];
      const row = { id: id, name: name, sub: sub, p: p };
      if (k === 'vt') row.vsrc = vtSrc.get(key) || [0, 0, 0, 0];
      out.push(row);
    });
    if (k === 'ab') out.sort(function (x, y) { return AB_ORDER.indexOf(x.id) - AB_ORDER.indexOf(y.id); });
    return out;
  };
  const dimsOut = {}; DIMS.forEach(function (k) { dimsOut[k] = rowsOf(k); });
  const rs = [];
  reasons.forEach(function (a, key) { rs.push({ act: key >= 1e6 ? 'manual' : 'qc', reason: D.reason.list[key % 1e6], p: Array.from(a) }); });
  return {
    range: { from: dayStr(from), to: dayStr(to), prevFrom: pto >= pfrom ? dayStr(pfrom) : null, prevTo: pto >= pfrom ? dayStr(pto) : null, days: len, held: dayStr(held), today: dayStr(today) },
    grain: grain,
    buckets: buckets.map(function (b) { return { from: dayStr(b.from), to: dayStr(b.to), label: b.label }; }),
    trendBuckets: NB,
    tot: Array.from(tot), trend: Array.from(trend), dims: dimsOut, reasons: rs, reasonsHidden: !!(flt.usr || flt.qcu),
    vtSource: { online: vsrc[0], db: vsrc[1], none: vsrc[2], pending: vsrc[3] },
    status: status()
  };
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

let optCache = { at: 0, key: '', data: null };
function options() {
  const key = Array.from(chunks.values()).map(function (c) { return (c.at || 0) + (c.collapsed ? 'c' : ''); }).join(',') + '|' + vinType.size;
  if (optCache.data && optCache.key === key && Date.now() - optCache.at < 10 * 60000) return optCache.data;
  const tot = { ent: new Map(), cat: new Map(), tag: new Map(), ab: new Map(), src: new Map(), vt: new Map(), region: new Map(), seg: new Map() };
  const vtS = new Map();
  const inc = function (m, k, v) { m.set(k, (m.get(k) || 0) + v); };
  chunks.forEach(function (c) {
    if (!c.f) return; const f = c.f;
    for (let i = 0; i < f.n; i++) {
      const v = f.v[i], vt = f.vt ? f.vt[i] : vtOf(f.pat[i], f.dbvt[i]), vs = f.vs ? f.vs[i] : vsOf(f.pat[i], f.dbvt[i]);
      inc(tot.ent, f.ent[i], v); inc(tot.cat, f.cat[i], v); inc(tot.tag, f.tag[i], v); inc(tot.ab, f.ab[i], v); inc(tot.src, f.src[i], v);
      inc(tot.vt, vt, v); inc(tot.region, regionOf(f.team[i], f.ent[i]), v); inc(tot.seg, segOf(f.ent[i]), v);
      let t = vtS.get(vt); if (!t) { t = [0, 0, 0, 0]; vtS.set(vt, t); } t[vs] += v;
    }
  });
  const sorted = function (m) { return Array.from(m.entries()).sort(function (a, b) { return b[1] - a[1]; }); };
  const small = function (m, d, lab) { return sorted(m).filter(function (e) { return e[0]; }).map(function (e) { const id = d.list[e[0]]; return { id: id, name: lab ? lab(id) : id, n: e[1] }; }); };
  const data = {
    ent: sorted(tot.ent).filter(function (e) { return e[0]; }).map(function (e) { const id = D.ent.list[e[0]]; return { id: id, name: look.entName.get(id) || id, n: e[1] }; }),
    cat: small(tot.cat, D.cat), tag: small(tot.tag, D.tag), src: small(tot.src, D.src),
    vt: small(tot.vt, D.vt).map(function (o) { const t = vtS.get(D.vt.map.get(o.id)) || [0, 0, 0, 0]; o.web = t[0]; o.spyne = t[1]; o.none = t[2]; o.pending = t[3]; return o; }),
    ab: small(tot.ab, D.ab, abLabel).sort(function (x, y) { return AB_ORDER.indexOf(x.id) - AB_ORDER.indexOf(y.id); }),
    region: sorted(tot.region).map(function (e) { return { id: e[0], name: e[0], n: e[1] }; }),
    seg: sorted(tot.seg).map(function (e) { return { id: e[0], name: e[0], n: e[1] }; })
  };
  optCache = { at: Date.now(), key: key, data: data };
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
    try {
      const out = aggregate(req.query || {});
      out.options = options();
      res.json(out);
    } catch (e) {
      console.error('[ai-accuracy] aggregate failed:', e);
      res.status(500).json({ error: 'Could not build the data.' });
    }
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

module.exports = { BASE, matches, mount, _test: { aggregate, options, status, ensureFresh, vinRows, chunks, vinType, mapBody, collapseReady, HISTORY_WEEKS, D } };
