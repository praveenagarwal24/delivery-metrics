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
//   older weeks at most weekly; one query at a time; a failed week is not retried for 10 min; no timer. ~1.65 GB / ~2.6 s each.
// - image_reedit has no prunable time column (sorted by id): its lower bound comes from a day -> min(id) map built once
//   a day (one binary search on id, one granule per probe, + one id-bounded query).
// - Vehicle type: each SKU's VIN pattern (first 8 chars + model-year char) is decoded online (NHTSA vPIC batch API, 50
//   per call, 3 calls at a time, newest weeks first, in the background); a VIN not found online falls back to our
//   database type (dealerVinMapping -> vehicleTypes), else 'Other'. A week keeps its pattern column until all its
//   patterns are decoded, then it is collapsed (pattern -> final type) to save memory. Not persisted: rebuilt after a deploy.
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
// big: ids (enterprise, team, user, QC agent, VIN pattern, reason) -> Int32 codes; small: per-column labels -> Uint8.
const big = { map: new Map([['', 0]]), list: [''] };
function bcode(s) {
  s = s == null ? '' : String(s);
  let c = big.map.get(s);
  if (c === undefined) { c = big.list.length; big.list.push(s); big.map.set(s, c); }
  return c;
}
function smallDict() { return { map: new Map([['', 0]]), list: [''] }; }
const sd = { cat: smallDict(), tag: smallDict(), ab: smallDict(), src: smallDict(), vt: smallDict() };
function scode(dict, s) {
  s = s == null ? '' : String(s);
  let c = dict.map.get(s);
  if (c === undefined) {
    if (dict.list.length >= 255) return s === 'Other' ? 0 : scode(dict, 'Other');
    c = dict.list.length; dict.list.push(s); dict.map.set(s, c);
  }
  return c;
}
function normVt(s) { s = String(s || '').trim(); if (!s) return ''; if (/^van$/i.test(s)) return 'Van'; return s; }

/* ---------- lookups (names, region, segment) ---------- */
const look = { entName: new Map(), entSeg: new Map(), entRegion: new Map(), teamName: new Map(), teamEnt: new Map(), teamRegion: new Map(), user: new Map() };

/* ---------- VIN pattern decoding (NHTSA vPIC) ---------- */
const vinType = new Map();     // pattern -> mapped type ('' = not found online)
// Seed: patterns decoded ahead of time by tools/build_vin_patterns.js (so a deploy only looks up NEW patterns online).
try {
  const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'sql', 'ai_accuracy', 'vin_patterns.json'), 'utf8'));
  Object.keys(seed).forEach(function (k) { vinType.set(k, seed[k]); });
  console.log('[ai-accuracy] VIN pattern seed: ' + vinType.size + ' patterns');
} catch (e) { console.warn('[ai-accuracy] no VIN pattern seed: ' + e.message); }
const vinQueue = [];
const vinQueued = new Set();
let vinRunning = false, vinCalls = 0, vinErrors = 0, vinLastError = null;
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
function queuePatterns(codes) {
  codes.forEach(function (c) {
    const p = big.list[c];
    if (p && !vinType.has(p) && !vinQueued.has(p)) { vinQueued.add(p); vinQueue.push(p); }
  });
  if (!vinRunning && vinErrors <= 50) runVinQueue();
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
      await Promise.all(batches.map(async function (b) {
        try {
          const m = await decodeBatch(b);
          b.forEach(function (p) { vinType.set(p, m.has(p) ? m.get(p) : ''); vinQueued.delete(p); });
          vinCalls++;
        } catch (e) {
          vinErrors++; vinLastError = e.message;
          b.forEach(function (p) { vinQueued.delete(p); });       // left undecoded; queued again by the next refresh
          await new Promise(function (r) { setTimeout(r, 5000); });
        }
      }));
      if (vinErrors > 50) { console.warn('[ai-accuracy] VIN lookup paused after 50 errors: ' + vinLastError); break; }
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

// vehicle type of a raw row: online type if the pattern decoded, else our DB type, else 'Other'
function vtCode(patCode, dbvtCode) {
  const p = big.list[patCode];
  const online = p ? vinType.get(p) : undefined;
  if (online) return scode(sd.vt, online);
  return dbvtCode ? dbvtCode : scode(sd.vt, 'Other');
}
function vtSourceOf(patCode, dbvtCode) {     // 0 online, 1 database, 2 none, 3 lookup pending
  const p = big.list[patCode];
  if (p) { if (!vinType.has(p)) return 3; if (vinType.get(p)) return 0; }
  return dbvtCode ? 1 : 2;
}

function decode(j) {
  const idx = {};
  j.meta.forEach(function (m, i) { idx[m.name] = i; });
  let nf = 0, nr = 0;
  j.data.forEach(function (row) { if (row[idx.kind] === 'f') nf++; else nr++; });
  const mk = function (n, extra) {
    const o = { n: n, d: new Uint16Array(n), ent: new Int32Array(n), team: new Int32Array(n), cat: new Uint8Array(n), tag: new Uint8Array(n),
      ab: new Uint8Array(n), src: new Uint8Array(n), pat: new Int32Array(n), dbvt: new Uint8Array(n), vt: null, vs: null };
    Object.keys(extra).forEach(function (k) { o[k] = new extra[k](n); });
    return o;
  };
  const f = mk(nf, { usr: Int32Array, qcu: Int32Array, v: Uint32Array, q: Uint32Array, m: Uint32Array });
  const r = mk(nr, { act: Uint8Array, reason: Int32Array, c: Uint32Array });
  const base = firstDay() - 400;   // day offset base for Uint16
  let a = 0, b = 0;
  const pats = new Set();
  for (let i = 0; i < j.data.length; i++) {
    const row = j.data[i], isF = row[idx.kind] === 'f', o = isF ? f : r, k = isF ? a++ : b++;
    o.d[k] = dayNumOf(row[idx.d]) - base; o.ent[k] = bcode(row[idx.ent]); o.team[k] = bcode(row[idx.team]);
    o.cat[k] = scode(sd.cat, row[idx.cat]); o.tag[k] = scode(sd.tag, row[idx.tag]); o.ab[k] = scode(sd.ab, row[idx.ab]);
    o.src[k] = scode(sd.src, row[idx.src]); o.pat[k] = bcode(row[idx.pat]);
    const db = normVt(row[idx.dbvt]); o.dbvt[k] = db ? scode(sd.vt, db) : 0;
    if (o.pat[k]) pats.add(o.pat[k]);
    if (isF) {
      f.usr[k] = bcode(row[idx.usr]); f.qcu[k] = bcode(row[idx.qcu]);
      f.v[k] = Number(row[idx.verified]) || 0; f.q[k] = Number(row[idx.qc_corr]) || 0; f.m[k] = Number(row[idx.manual]) || 0;
    } else {
      r.act[k] = row[idx.act] === 're-edit' ? 1 : 0; r.reason[k] = bcode(row[idx.reason]); r.c[k] = Number(row[idx.verified]) || 0;
    }
  }
  return { f: f, r: r, base: base, pats: Array.from(pats) };
}

// A chunk whose patterns are all decoded gets its final vehicle type and drops the pattern column.
function collapseReady() {
  chunks.forEach(function (c) {
    if (!c.f || c.collapsed) return;
    if (c.pats.some(function (p) { return !vinType.has(big.list[p]); })) return;
    [c.f, c.r].forEach(function (o) {
      const vt = new Uint8Array(o.n), vs = new Uint8Array(o.n);
      for (let i = 0; i < o.n; i++) { vt[i] = vtCode(o.pat[i], o.dbvt[i]); vs[i] = vtSourceOf(o.pat[i], o.dbvt[i]); }
      o.vt = vt; o.vs = vs; o.pat = null; o.dbvt = null;
    });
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
// Runs the query; if the login refuses materialized CTEs, switches to plain CTEs once (same rows, more reads) and returns null.
async function runCH(config, live, sql) {
  try {
    return await live.runClickHouse(config, sql);
  } catch (e) {
    if (materializedOk && /enable_materialized_cte|MATERIALIZED/i.test(e.message)) {
      console.warn('[ai-accuracy] materialized CTE refused, using plain CTEs: ' + e.message.slice(0, 160));
      materializedOk = false;
      return null;
    }
    throw e;
  }
}
async function runChunk(config, live, mon) {
  await ensureIdMap(config, live);
  const startMs = mon * DAY - IST_MS;
  for (let attempt = 0; attempt < 2; attempt++) {
    const j = await runCH(config, live, 'SELECT * FROM (\n' + fillSql(startMs, startMs + 7 * DAY) + '\n)' + settings());
    if (j) return decode(j);
  }
  throw new Error('chunk query failed');
}

const regionCache = new Map();
async function refreshLookups(config, live) {
  const ents = new Set(), teams = new Set(), users = new Set();
  chunks.forEach(function (c) {
    if (!c.f) return;
    for (let i = 0; i < c.f.n; i++) { ents.add(c.f.ent[i]); teams.add(c.f.team[i]); users.add(c.f.usr[i]); users.add(c.f.qcu[i]); }
  });
  const want = function (set, map) { return Array.from(set).map(function (k) { return big.list[k]; }).filter(function (s) { return s && !map.has(s); }); };
  const st = " SETTINGS max_execution_time = 60, log_comment = 'delivery-metrics:ai-accuracy-names'";
  const ent = want(ents, look.entName), team = want(teams, look.teamName), user = want(users, look.user);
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
        console.log('[ai-accuracy] week ' + dayStr(mon) + ': ' + data.f.n + ' + ' + data.r.n + ' rows, ' + data.pats.length + ' VIN patterns, ' + (Date.now() - t0) + ' ms');
        queuePatterns(data.pats);
        collapseReady();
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
  const key = teamC * 4194304 + entC;
  let r = regionCache.get(key);
  if (r === undefined) {
    r = look.teamRegion.get(big.list[teamC]) || look.entRegion.get(big.list[entC]) || 'Unknown';
    regionCache.set(key, r);
  }
  return r;
}
function segOf(entC) { return look.entSeg.get(big.list[entC]) || 'Unknown'; }
function sqlList(arr) { return arr.map(function (s) { return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }).join(','); }

/* ---------- aggregation ---------- */
const DIMS = ['ent', 'team', 'usr', 'qcu', 'region', 'seg', 'src', 'cat', 'tag', 'ab', 'vt'];

function parseList(v) { return String(v || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean); }
function parseFilter(q) {
  const bigSet = function (v) { const a = parseList(v); if (!a.length) return null; const s = new Set(); a.forEach(function (x) { const c = big.map.get(x); s.add(c === undefined ? -1 : c); }); return s; };
  const smallSet = function (d, v) { const a = parseList(v); if (!a.length) return null; const s = new Set(); a.forEach(function (x) { const c = d.map.get(x); s.add(c === undefined ? -1 : c); }); return s; };
  const strSet = function (v) { const a = parseList(v); return a.length ? new Set(a) : null; };
  return { ent: bigSet(q.ent), team: bigSet(q.team), usr: bigSet(q.usr), qcu: bigSet(q.qcu), cat: smallSet(sd.cat, q.cat), tag: smallSet(sd.tag, q.tag),
    ab: smallSet(sd.ab, q.ab), src: smallSet(sd.src, q.src), vt: smallSet(sd.vt, q.vt), region: strSet(q.region), seg: strSet(q.seg) };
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
        const vt = o.vt ? o.vt[i] : vtCode(o.pat[i], o.dbvt[i]);
        if (flt.vt && !flt.vt.has(vt)) continue;
        const reg = regionOf(o.team[i], o.ent[i]);
        if (flt.region && !flt.region.has(reg)) continue;
        const seg = segOf(o.ent[i]);
        if (flt.seg && !flt.seg.has(seg)) continue;
        const bi0 = s === 0 ? bidx[dd] : -1, bi = bi0 >= B - NB ? bi0 - (B - NB) : -1;
        if (!isF) {
          const key = o.act[i] * 1e8 + o.reason[i];
          let a = reasons.get(key); if (!a) { a = new Float64Array(2 + NB); reasons.set(key, a); }
          a[s] += o.c[i]; if (bi >= 0) a[2 + bi] += o.c[i];
          continue;
        }
        const v = o.v[i], qq = o.q[i], m = o.m[i], w = s * 3;
        tot[w] += v; tot[w + 1] += qq; tot[w + 2] += m;
        if (bi0 >= 0) { trend[bi0 * 3] += v; trend[bi0 * 3 + 1] += qq; trend[bi0 * 3 + 2] += m; }
        if (s === 0) vsrc[o.vs ? o.vs[i] : vtSourceOf(o.pat[i], o.dbvt[i])] += v;
        add('ent', o.ent[i], w, v, qq, m, bi); add('team', o.team[i], w, v, qq, m, bi); add('usr', o.usr[i], w, v, qq, m, bi);
        add('qcu', o.qcu[i], w, v, qq, m, bi); add('region', reg, w, v, qq, m, bi); add('seg', seg, w, v, qq, m, bi);
        add('src', o.src[i], w, v, qq, m, bi); add('cat', o.cat[i], w, v, qq, m, bi); add('tag', o.cat[i] * 256 + o.tag[i], w, v, qq, m, bi);
        add('ab', o.ab[i], w, v, qq, m, bi); add('vt', vt, w, v, qq, m, bi);
        if (!meta.team.has(o.team[i])) meta.team.set(o.team[i], o.ent[i]);
        if (!meta.usr.has(o.usr[i])) meta.usr.set(o.usr[i], [o.ent[i], o.team[i]]);
      }
    }
  });

  const entName = function (c) { const id = big.list[c]; return look.entName.get(id) || id || '(none)'; };
  const rowsOf = function (k) {
    const out = [];
    dims[k].forEach(function (a, key) {
      let id, name, sub = '';
      if (k === 'ent') { id = big.list[key]; name = entName(key); sub = segOf(key); }
      else if (k === 'team') { id = big.list[key]; name = look.teamName.get(id) || id || '(no team)'; sub = entName(meta.team.get(key)); }
      else if (k === 'usr') { id = big.list[key]; name = look.user.get(id) || id || '(unknown)'; const mm = meta.usr.get(key); if (mm) sub = entName(mm[0]) + (look.teamName.get(big.list[mm[1]]) ? ' · ' + look.teamName.get(big.list[mm[1]]) : ''); }
      else if (k === 'qcu') { id = big.list[key]; name = look.user.get(id) || id || '(unknown)'; }
      else if (k === 'region' || k === 'seg') { id = key; name = key; }
      else if (k === 'tag') { const ct = sd.cat.list[Math.floor(key / 256)], tg = sd.tag.list[key % 256]; id = tg; name = tg; sub = ct; }
      else if (k === 'ab') { id = sd.ab.list[key]; name = abLabel(id); }
      else { id = sd[k].list[key]; name = id || '(none)'; }
      const p = new Array(a.length); for (let x = 0; x < a.length; x++) p[x] = a[x];
      out.push({ id: id, name: name, sub: sub, p: p });
    });
    if (k === 'ab') out.sort(function (x, y) { return AB_ORDER.indexOf(x.id) - AB_ORDER.indexOf(y.id); });
    return out;
  };
  const dimsOut = {}; DIMS.forEach(function (k) { dimsOut[k] = rowsOf(k); });
  const rs = [];
  reasons.forEach(function (a, key) { rs.push({ act: key >= 1e8 ? 'manual' : 'qc', reason: big.list[key % 1e8], p: Array.from(a) }); });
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
    vin: { decoded: vinType.size, found: Array.from(vinType.values()).filter(Boolean).length, queued: vinQueued.size, running: vinRunning, errors: vinErrors }
  };
}

let optCache = { at: 0, key: '', data: null };
function options() {
  const key = Array.from(chunks.values()).map(function (c) { return (c.at || 0) + (c.collapsed ? 'c' : ''); }).join(',') + '|' + vinType.size;
  if (optCache.data && optCache.key === key && Date.now() - optCache.at < 10 * 60000) return optCache.data;
  const tot = { ent: new Map(), cat: new Map(), tag: new Map(), ab: new Map(), src: new Map(), vt: new Map(), region: new Map(), seg: new Map() };
  const inc = function (m, k, v) { m.set(k, (m.get(k) || 0) + v); };
  chunks.forEach(function (c) {
    if (!c.f) return; const f = c.f;
    for (let i = 0; i < f.n; i++) {
      const v = f.v[i];
      inc(tot.ent, f.ent[i], v); inc(tot.cat, f.cat[i], v); inc(tot.tag, f.tag[i], v); inc(tot.ab, f.ab[i], v); inc(tot.src, f.src[i], v);
      inc(tot.vt, f.vt ? f.vt[i] : vtCode(f.pat[i], f.dbvt[i]), v); inc(tot.region, regionOf(f.team[i], f.ent[i]), v); inc(tot.seg, segOf(f.ent[i]), v);
    }
  });
  const sorted = function (m) { return Array.from(m.entries()).sort(function (a, b) { return b[1] - a[1]; }); };
  const small = function (m, d, lab) { return sorted(m).filter(function (e) { return e[0]; }).map(function (e) { const id = d.list[e[0]]; return { id: id, name: lab ? lab(id) : id, n: e[1] }; }); };
  const data = {
    ent: sorted(tot.ent).filter(function (e) { return e[0]; }).map(function (e) { const id = big.list[e[0]]; return { id: id, name: look.entName.get(id) || id, n: e[1] }; }),
    cat: small(tot.cat, sd.cat), tag: small(tot.tag, sd.tag), src: small(tot.src, sd.src), vt: small(tot.vt, sd.vt),
    ab: small(tot.ab, sd.ab, abLabel).sort(function (x, y) { return AB_ORDER.indexOf(x.id) - AB_ORDER.indexOf(y.id); }),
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
    let j = await runCH(config, live, build());
    if (!j) j = await runCH(config, live, build());
    const idx = {}; j.meta.forEach(function (m, i) { idx[m.name] = i; });
    const vtWant = parseList(q.vt), regWant = parseList(q.region);
    const pats = [];
    const rows = j.data.map(function (r) {
      const pat = r[idx.pat] || '';
      if (pat && !vinType.has(pat)) pats.push(pat);
      const online = pat ? vinType.get(pat) : '';
      const db = normVt(r[idx.dbvt]);
      const team = r[idx.team], ent = r[idx.ent];
      return {
        sku: r[idx.sku], vin: r[idx.vin], ent: ent, entName: look.entName.get(ent) || ent, team: team, teamName: look.teamName.get(team) || '',
        user: look.user.get(r[idx.usr]) || r[idx.usr], src: r[idx.src], vt: online || db || 'Other', vtFrom: online ? 'VIN lookup' : db ? 'Database' : '',
        region: look.teamRegion.get(team) || look.entRegion.get(ent) || 'Unknown', day: r[idx.first_day],
        v: Number(r[idx.verified]), q: Number(r[idx.qc_corr]), m: Number(r[idx.manual])
      };
    }).filter(function (r) { return (!vtWant.length || vtWant.indexOf(r.vt) >= 0) && (!regWant.length || regWant.indexOf(r.region) >= 0); });
    if (pats.length) queuePatterns(pats.map(bcode));
    const data = { from: dayStr(from), to: dayStr(to), rows: rows, capped: j.data.length >= 20000 };
    if (vinCache.size > 30) vinCache.clear();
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
  app.get(BASE + '/api/status', function (req, res) { res.set('Cache-Control', 'no-store').json(status()); });
}

module.exports = { BASE, matches, mount, _test: { aggregate, options, status, ensureFresh, vinRows, chunks, vinType, mapBody, collapseReady, HISTORY_WEEKS } };
