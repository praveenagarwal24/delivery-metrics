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
  cat: makeDict(255), tag: makeDict(255), ab: makeDict(255), src: makeDict(255), vt: makeDict(255), nb: makeDict(255)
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
// stage: only Live / Onboarding accounts count (user, 2026-11-26): rooftop Studio AI product-line stage, else the rooftop's
// own stage (enterprise_team_details), else the enterprise's (enterprise_details).
const look = { entName: new Map(), entSeg: new Map(), entRegion: new Map(), entArr: new Map(), entStage: new Map(), teamName: new Map(), teamEnt: new Map(), teamRegion: new Map(), teamArr: new Map(), teamStage: new Map(), user: new Map() };
let lookAt = 0;
const LIVE_STAGES = { Live: 1, Onboarding: 1 };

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
const V_COLS = { d: Uint16Array, ent: Uint16Array, team: Uint16Array, usr: Uint16Array, qcu: Uint16Array, src: Uint8Array, pat: Int32Array, dbvt: Uint8Array,
  v: Uint16Array, q: Uint16Array, m: Uint16Array, sf: Uint16Array, nb: Uint8Array };   // nb = images-per-VIN band   // sf = VINs failed only on sequencing (no image fix)
const R_COLS = { d: Uint16Array, ent: Uint16Array, team: Uint16Array, cat: Uint8Array, tag: Uint8Array, ab: Uint8Array, src: Uint8Array,
  pat: Int32Array, dbvt: Uint8Array, act: Uint8Array, reason: Uint16Array, c: Uint16Array };
function u16(x) { x = Number(x) || 0; return x > 65535 ? 65535 : x; }

// Streams one chunk query into typed columns.
async function loadChunk(config, live, sql) {
  const base = firstDay() - 400;   // day offset base for Uint16 days
  const fc = {}, rc = {}, sc = {}, vc = {};
  Object.keys(V_COLS).forEach(function (k) { vc[k] = new Col(V_COLS[k]); });
  Object.keys(F_COLS).forEach(function (k) { fc[k] = new Col(F_COLS[k]); });
  Object.keys(S_COLS).forEach(function (k) { sc[k] = new Col(S_COLS[k]); });
  Object.keys(R_COLS).forEach(function (k) { rc[k] = new Col(R_COLS[k]); });
  const pats = new Set();
  let I = null;
  await live.streamClickHouse(config, sql, function (names) {
    I = {}; names.forEach(function (n, i) { I[n] = i; });
    ['kind', 'd', 'ent', 'team', 'usr', 'qcu', 'cat', 'tag', 'ab', 'src', 'pat', 'dbvt', 'act', 'reason', 'verified', 'qc_corr', 'manual', 'seqf']
      .forEach(function (n) { if (I[n] === undefined) throw new Error('chunk SQL lost column ' + n); });
  }, function (f) {
    if (f[I.kind] === 'v') {   // VIN level: VINs / VINs QC-tool fixed / VINs with manual re-edit
      vc.d.push(dayNumOf(f[I.d]) - base); vc.ent.push(code(D.ent, f[I.ent])); vc.team.push(code(D.team, f[I.team]));
      vc.usr.push(code(D.user, f[I.usr])); vc.qcu.push(code(D.user, f[I.qcu])); vc.src.push(code(D.src, f[I.src]));
      const vp = f[I.pat]; vc.pat.push(vp ? code(D.pat, vp) : 0); if (vp) pats.add(vp);
      const vdb = normVt(f[I.dbvt]); vc.dbvt.push(vdb ? code(D.vt, vdb) : 0);
      vc.v.push(u16(f[I.verified])); vc.q.push(u16(f[I.qc_corr])); vc.m.push(u16(f[I.manual])); vc.sf.push(u16(f[I.seqf])); vc.nb.push(code(D.nb, f[I.ab]));
      return;
    }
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
  const f = { n: fc.d.n }, r = { n: rc.d.n }, sq = { n: sc.d.n }, vl = { n: vc.d.n };
  Object.keys(vc).forEach(function (k) { vl[k] = vc[k].done(); });
  Object.keys(fc).forEach(function (k) { f[k] = fc[k].done(); });
  Object.keys(sc).forEach(function (k) { if (k === 'n') sq.cnt = sc.n.done(); else sq[k] = sc[k].done(); });
  Object.keys(rc).forEach(function (k) { r[k] = rc[k].done(); });
  return { f: f, r: r, s: sq, vl: vl, base: base, pats: Array.from(pats) };
}

// A week whose VIN patterns are all decoded gets its final vehicle type (+ type source), drops the pattern column and
// merges rows that became identical.
const U16_KEYS = { d: 1, ent: 1, team: 1, usr: 1, qcu: 1, reason: 1 };
function collapseOne(o, kind) {
  const keys = kind === 'f' ? ['d', 'ent', 'team', 'usr', 'qcu', 'cat', 'tag', 'ab', 'src'] : kind === 'v' ? ['d', 'ent', 'team', 'usr', 'qcu', 'src', 'nb'] : kind === 's' ? ['d', 'ent', 'team', 'usr', 'qcu', 'src'] : ['d', 'ent', 'team', 'cat', 'tag', 'ab', 'src', 'act', 'reason'];
  const sums = kind === 'f' ? ['v', 'q', 'm'] : kind === 'v' ? ['v', 'q', 'm', 'sf'] : kind === 's' ? ['cnt', 'fail'] : ['c'];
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
  chunks.forEach(function (c, mon) {
    if (!c.f || c.collapsed) return;
    if (c.pats.some(function (p) { return !vinType.has(p); })) return;
    c.f = collapseOne(c.f, 'f'); c.r = collapseOne(c.r, 'r'); if (c.s) c.s = collapseOne(c.s, 's'); if (c.vl) c.vl = collapseOne(c.vl, 'v');
    c.collapsed = true; c.pats = []; dataVer++;
    if (persistConfig) saveChunk(persistConfig, mon);
  });
}


/* ---------- saved weeks (RDS): a restart / deploy reuses them instead of re-reading ClickHouse ---------- */
// Table <schema>.ai_accuracy_chunks (first writable login of: Throughput, Guidelines, shared PG_* — see openStore): one row per
// collapsed week (gzip of its typed arrays) + a '_dicts' row (the code dictionaries; they only grow, so the newest copy
// decodes every saved week). `ver` = 'v2-<SQL hash>-<column layout>'. A week saved under another SQL hash but the same
// layout is still restored (shown at once, flagged oldLogic) and re-read from ClickHouse in the background, newest first,
// so a query change no longer means minutes of an empty page. A different layout (columns changed) is ignored: reload.
// Bump STORE_FORMAT when collapseOne / packChunk change what a saved week holds without changing the *_COLS lists.
const zlib = require('zlib');
const crypto = require('crypto');
const STORE_FORMAT = 1;
const SQL_HASH = crypto.createHash('md5').update(SQL).digest('hex').slice(0, 12);
const LAYOUT = crypto.createHash('md5').update(JSON.stringify([STORE_FORMAT].concat([F_COLS, S_COLS, V_COLS, R_COLS].map(function (o) { return Object.keys(o); })))).digest('hex').slice(0, 8);
const PERSIST_VER = 'v2-' + SQL_HASH + '-' + LAYOUT;
// v1 rows (before 2026-11-27) carried only the SQL hash; they were written with this column layout.
const V1_LAYOUT = ['d,ent,team,usr,qcu,cat,tag,ab,src,pat,dbvt,v,q,m', 'd,ent,team,usr,qcu,src,pat,dbvt,n,fail', 'd,ent,team,usr,qcu,src,pat,dbvt,v,q,m,sf,nb',
  'd,ent,team,cat,tag,ab,src,pat,dbvt,act,reason,c'].join('|');
function verInfo(ver) {   // -> { sql, layoutOk }
  const m = /^v2-([0-9a-f]+)-([0-9a-f]+)$/.exec(ver || '');
  if (m) return { sql: m[1], layoutOk: m[2] === LAYOUT };
  const m1 = /^v1-([0-9a-f]+)$/.exec(ver || '');
  const cur = [F_COLS, S_COLS, V_COLS, R_COLS].map(function (o) { return Object.keys(o).join(','); }).join('|');
  if (m1) return { sql: m1[1], layoutOk: STORE_FORMAT === 1 && cur === V1_LAYOUT };
  return { sql: '', layoutOk: false };
}
const TYPED = { Uint8Array: Uint8Array, Uint16Array: Uint16Array, Int32Array: Int32Array, Uint32Array: Uint32Array };
let pgPool = null, persistOk = false, restoring = null, saveChain = Promise.resolve();
let TBL = 'vinassign.ai_accuracy_chunks';
const persistInfo = { store: null, ok: false, error: null, restored: 0, saved: 0, lastSaveAt: null, lastSaveError: null };
// Candidate logins, most likely writable first: the shared PG_* login is read-only (CLAUDE.md), the Throughput and Delivery
// Guidelines logins own their schemas. The first one that can create the table is used.
function pgCandidates(config) {
  const host = config.PG_HOST || config.PGHOST || config.DB_HOST;
  const base = function (pfx) {
    const h = config[pfx + 'PG_HOST'] || host; if (!h) return null;
    return { host: h, port: Number(config[pfx + 'PG_PORT'] || config.PG_PORT || config.PGPORT || config.DB_PORT || 5432),
      database: config[pfx + 'PG_DATABASE'] || config.PG_DATABASE || config.PGDATABASE || config.DB_NAME || 'delivery',
      ssl: String(config.PG_SSL) === 'false' ? false : { rejectUnauthorized: false }, max: 2, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 };
  };
  const out = [];
  if (config.THROUGHPUT_PG_USER) { const c = base('THROUGHPUT_'); if (c) out.push({ name: 'throughput login', schema: 'throughput', conn: Object.assign(c, { user: config.THROUGHPUT_PG_USER, password: config.THROUGHPUT_PG_PASSWORD }) }); }
  if (config.GUIDELINES_PG_USER) { const c = base('GUIDELINES_'); if (c) out.push({ name: 'guidelines login', schema: 'guidelines', conn: Object.assign(c, { user: config.GUIDELINES_PG_USER, password: config.GUIDELINES_PG_PASSWORD }) }); }
  { const c = base(''); if (c) out.push({ name: 'shared login', schema: 'vinassign', conn: Object.assign(c, { user: config.PG_USER || config.PGUSER || config.DB_USER, password: config.PG_PASSWORD || config.PGPASSWORD || config.DB_PASSWORD }) }); }
  return out;
}
function pg() { return pgPool || false; }
function packChunk(c) {
  const head = { at: c.at, base: c.base, tables: {} }, bufs = [];
  ['f', 'r', 's', 'vl'].forEach(function (t) {
    const o = c[t]; if (!o) return;
    const cols = {};
    Object.keys(o).forEach(function (k) {
      const a = o[k]; if (!a || !a.buffer || !TYPED[a.constructor.name]) return;
      cols[k] = [a.constructor.name, a.length];
      bufs.push(Buffer.from(a.buffer, a.byteOffset, a.byteLength));
    });
    head.tables[t] = { n: o.n, cols: cols };
  });
  const h = Buffer.from(JSON.stringify(head));
  const len = Buffer.alloc(4); len.writeUInt32LE(h.length, 0);
  return zlib.gzipSync(Buffer.concat([len, h].concat(bufs)), { level: 6 });
}
function unpackChunk(buf) {
  const raw = zlib.gunzipSync(buf);
  const hl = raw.readUInt32LE(0), head = JSON.parse(raw.slice(4, 4 + hl).toString());
  let off = 4 + hl;
  const c = { at: head.at, failedAt: 0, base: head.base, pats: [], collapsed: true };
  Object.keys(head.tables).forEach(function (t) {
    const td = head.tables[t], o = { n: td.n };
    Object.keys(td.cols).forEach(function (k) {
      const T = TYPED[td.cols[k][0]], n = td.cols[k][1], bytes = n * T.BYTES_PER_ELEMENT;
      const a = new T(n); new Uint8Array(a.buffer).set(raw.subarray(off, off + bytes)); off += bytes;   // copy: aligned + detached from raw
      o[k] = a;
    });
    c[t] = o;
  });
  return c;
}
function dictSnapshot() { const o = {}; Object.keys(D).forEach(function (k) { if (k !== 'pat') o[k] = D[k].list; }); return o; }
// Picks the first login that can create (or already has) the table; schema is never created here (that needs CREATE on
// the database, which these logins don't have — see throughput.js).
async function openStore(config) {
  const errs = [];
  let Pool;
  try { Pool = require('pg').Pool; } catch (e) { throw new Error('pg module missing'); }
  for (const cand of pgCandidates(config)) {
    const p = new Pool(cand.conn);
    p.on('error', function () {});
    try {
      const ns = await p.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [cand.schema]);
      if (!ns.rows.length) throw new Error('schema ' + cand.schema + ' missing');
      const tbl = cand.schema + '.ai_accuracy_chunks';
      await p.query('CREATE TABLE IF NOT EXISTS ' + tbl + ' (week text PRIMARY KEY, ver text NOT NULL, saved_at timestamptz NOT NULL DEFAULT now(), data bytea NOT NULL)');
      await p.query('INSERT INTO ' + tbl + " (week, ver, data) VALUES ('_probe', 'probe', '\\x00') ON CONFLICT (week) DO UPDATE SET saved_at = now()");   // proves write access
      pgPool = p; TBL = tbl; persistInfo.store = cand.name + ' → ' + tbl;
      return;
    } catch (e) {
      errs.push(cand.name + ': ' + e.message);
      p.end().catch(function () {});
    }
  }
  throw new Error(errs.join(' | ') || 'no PG_* settings');
}
// Read the saved weeks back (once, at start). Dictionaries must still be empty: saved codes index into the saved lists.
function restoreSaved(config) {
  if (restoring) return restoring;
  restoring = (async function () {
    const t0 = Date.now();
    try {
      await openStore(config);
      const p = pg();
      persistOk = true; persistInfo.ok = true;
      const d0 = await p.query('SELECT ver, data FROM ' + TBL + " WHERE week = '_dicts'");
      const d = { rows: d0.rows.filter(function (row) { return verInfo(row.ver).layoutOk; }) };
      if (!d.rows.length || chunks.size) return;
      const lists = JSON.parse(zlib.gunzipSync(d.rows[0].data).toString());
      Object.keys(lists).forEach(function (k) { if (!D[k]) return; D[k].list = lists[k]; D[k].map = new Map(lists[k].map(function (x, i) { return [x, i]; })); });
      const keep = new Set(weekKeys().map(dayStr));
      const r = await p.query('SELECT week, ver, data FROM ' + TBL + " WHERE week NOT IN ('_dicts', '_probe')");
      let n = 0, old = 0;
      r.rows.forEach(function (row) {
        if (!keep.has(row.week)) return;
        const vi = verInfo(row.ver);
        if (!vi.layoutOk) return;
        try {
          const c = unpackChunk(row.data);
          if (vi.sql !== SQL_HASH) { c.at = 0; c.oldLogic = true; old++; }   // previous query: show now, re-read in the background
          chunks.set(dayNumOf(row.week), c); n++;
        } catch (e) { console.warn('[ai-accuracy] saved week ' + row.week + ' unreadable: ' + e.message); }
      });
      persistInfo.restored = n; persistInfo.restoredOld = old;
      if (n) { dataVer++; console.log('[ai-accuracy] restored ' + n + ' saved weeks from ' + TBL + (old ? ' (' + old + ' from the previous query, re-reading them)' : '') + ' in ' + (Date.now() - t0) + ' ms'); }
    } catch (e) {
      persistInfo.error = String(e.message).slice(0, 400);
      console.warn('[ai-accuracy] saved weeks not available (' + e.message + '); loading from ClickHouse');
    }
  })();
  return restoring;
}
// Save one collapsed week (+ the dictionaries first, so every saved code is in the saved lists). Serialised, best effort.
function saveChunk(config, mon) {
  saveChain = saveChain.then(async function () {
    const p = pg(), c = chunks.get(mon);
    if (!p || !persistOk || !c || !c.collapsed) return;
    try {
      const dz = zlib.gzipSync(Buffer.from(JSON.stringify(dictSnapshot())));
      const cz = packChunk(c);
      await p.query('INSERT INTO ' + TBL + " (week, ver, saved_at, data) VALUES ('_dicts', $1, now(), $2) ON CONFLICT (week) DO UPDATE SET ver = EXCLUDED.ver, saved_at = now(), data = EXCLUDED.data", [PERSIST_VER, dz]);
      await p.query('INSERT INTO ' + TBL + ' (week, ver, saved_at, data) VALUES ($1, $2, to_timestamp($3 / 1000.0), $4) ON CONFLICT (week) DO UPDATE SET ver = EXCLUDED.ver, saved_at = EXCLUDED.saved_at, data = EXCLUDED.data', [dayStr(mon), PERSIST_VER, c.at, cz]);
      const keep = weekKeys().map(dayStr).concat(['_dicts', '_probe']);
      await p.query('DELETE FROM ' + TBL + ' WHERE NOT (week = ANY($1))', [keep]);
      persistInfo.saved++; persistInfo.lastSaveAt = new Date().toISOString(); persistInfo.lastSaveError = null;
    } catch (e) {
      persistInfo.lastSaveError = String(e.message).slice(0, 300);
      console.warn('[ai-accuracy] could not save week ' + dayStr(mon) + ': ' + e.message);
    }
  });
  return saveChain;
}
let persistConfig = null;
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
  if (lookAt && Date.now() - lookAt > DAY) Object.keys(look).forEach(function (k) { look[k].clear(); });   // re-read stages / ARR daily
  const want = function (d, map) { return d.list.filter(function (s) { return s && !map.has(s); }); };
  const st = " SETTINGS max_execution_time = 60, log_comment = 'delivery-metrics:ai-accuracy-names'";
  const ent = want(D.ent, look.entName), team = want(D.team, look.teamName), user = want(D.user, look.user);
  try {
    for (let i = 0; i < ent.length; i += 3000) {
      const part = ent.slice(i, i + 3000);
      const j = await live.runClickHouse(config, "SELECT enterprise_id, any(name), any(ifNull(customer_segment, '')), any(ifNull(stage, '')) FROM eventila.enterprise_details FINAL WHERE enterprise_id IN (" + sqlList(part) + ') GROUP BY enterprise_id' + st);
      j.data.forEach(function (r) { look.entName.set(r[0], r[1] || ''); look.entSeg.set(r[0], r[2] || ''); look.entStage.set(r[0], r[3] || ''); });
      // region + contracted Studio AI ARR (sum over the enterprise's non-test rooftops; as Image Insight cards 12135/12137)
      const k = await live.runClickHouse(config, "SELECT enterprise_id, anyIf(region, ifNull(region, '') NOT IN ('', 'Unknown')), sumIf(contracted_arr, ifNull(is_test_account, 0) = 0) FROM aggregated_data.aggregated_product_line_details FINAL WHERE _peerdb_is_deleted = 0 AND product_line_name = 'studioAi' AND enterprise_id IN (" + sqlList(part) + ') GROUP BY enterprise_id' + st);
      k.data.forEach(function (r) { if (r[1]) look.entRegion.set(r[0], r[1]); look.entArr.set(r[0], Number(r[2]) || 0); });
      part.forEach(function (s) { if (!look.entName.has(s)) look.entName.set(s, ''); });
    }
    for (let i = 0; i < team.length; i += 3000) {
      const part = team.slice(i, i + 3000);
      const j = await live.runClickHouse(config, "SELECT team_id, any(team_name), any(enterprise_id), any(ifNull(stage, '')) FROM eventila.enterprise_team_details FINAL WHERE team_id IN (" + sqlList(part) + ') GROUP BY team_id' + st);
      const own = new Map();
      j.data.forEach(function (r) { look.teamName.set(r[0], r[1] || ''); look.teamEnt.set(r[0], r[2] || ''); if (r[3]) own.set(r[0], r[3]); });
      const k = await live.runClickHouse(config, "SELECT team_id, anyIf(region, ifNull(region, '') NOT IN ('', 'Unknown')), sumIf(contracted_arr, ifNull(is_test_account, 0) = 0), anyIf(stage, ifNull(stage, '') != '') FROM aggregated_data.aggregated_product_line_details FINAL WHERE _peerdb_is_deleted = 0 AND product_line_name = 'studioAi' AND team_id IN (" + sqlList(part) + ') GROUP BY team_id' + st);
      k.data.forEach(function (r) { if (r[1]) look.teamRegion.set(r[0], r[1]); look.teamArr.set(r[0], Number(r[2]) || 0); if (r[3]) look.teamStage.set(r[0], r[3]); });
      own.forEach(function (stg, id) { if (!look.teamStage.has(id)) look.teamStage.set(id, stg); });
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
  if (!lookAt || Date.now() - lookAt > DAY) lookAt = Date.now();
  lookVer++;
}

function ensureFresh(config, live) {
  if (running) return running;
  persistConfig = config;
  if (!restoring) { running = restoreSaved(config).then(function () { running = null; return refreshLookups(config, live); }).then(function () { return ensureFresh(config, live); }); return running; }
  const todo = staleList();
  if (!todo.length) return Promise.resolve();
  running = (async function () {
    const keep = new Set(weekKeys());
    chunks.forEach(function (c, k) { if (!keep.has(k)) chunks.delete(k); });
    for (let n = 0; n < todo.length; n++) {
      const mon = todo[n], t0 = Date.now();
      try {
        const data = await runChunk(config, live, mon);
        chunks.set(mon, { at: Date.now(), failedAt: 0, f: data.f, r: data.r, s: data.s, vl: data.vl, base: data.base, pats: data.pats, collapsed: false });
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
let codeCache = { ver: -1, teamRegion: null, entSeg: null, entArr: null, teamOk: null, entOk: null };
function codeCaches() {
  if (codeCache.ver === lookVer && codeCache.teamRegion && codeCache.teamRegion.length >= D.team.list.length && codeCache.entSeg.length >= D.ent.list.length) return codeCache;
  const tr = new Int16Array(D.team.list.length + 1024).fill(-1);
  const es = new Uint8Array(D.ent.list.length + 1024).fill(code(SMALL.seg, 'Unknown')), ea = new Uint8Array(D.ent.list.length + 1024);
  for (let e = 0; e < D.ent.list.length; e++) { const id = D.ent.list[e]; es[e] = code(SMALL.seg, look.entSeg.get(id) || 'Unknown'); ea[e] = arrBand(look.entArr.get(id)); }
  // 1 = Live / Onboarding, 0 = other stage, 2 = not known (rooftop -> falls back to the enterprise)
  const tok = new Uint8Array(D.team.list.length + 1024).fill(2), eok = new Uint8Array(D.ent.list.length + 1024).fill(lookVer ? 0 : 1);
  for (let t = 0; t < D.team.list.length; t++) { const sg = look.teamStage.get(D.team.list[t]); if (sg) tok[t] = LIVE_STAGES[sg] ? 1 : 0; }
  for (let e = 0; e < D.ent.list.length; e++) { const sg = look.entStage.get(D.ent.list[e]); if (sg) eok[e] = LIVE_STAGES[sg] ? 1 : 0; }
  codeCache = { ver: lookVer, teamRegion: tr, entSeg: es, entArr: ea, teamOk: tok, entOk: eok };
  return codeCache;
}
function isLive(cc, teamC, entC) { const t = cc.teamOk[teamC]; return t === 2 || t === undefined ? cc.entOk[entC] === 1 : t === 1; }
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
let NOCT = -1;   // set below: the cat|tag code of ('', '')
function ctCode(cat, tag) { const k = cat * 256 + tag; let c = ctIdx[k]; if (c < 0) { c = ctList.length; ctList.push(k); ctIdx[k] = c; } return c; }
NOCT = ctCode(0, 0);

/* ---------- aggregation ---------- */
const DIMS = ['ent', 'team', 'usr', 'qcu', 'region', 'seg', 'arr', 'src', 'cat', 'tag', 'ab', 'vt', 'nb'];
let dataVer = 0, lookVer = 0;

function parseList(v) { return String(v || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean); }
function parseFilter(q) {
  const set = function (d, v) { const a = parseList(v); if (!a.length) return null; const s = new Set(); a.forEach(function (x) { const c = d.map.get(x); s.add(c === undefined ? -1 : c); }); return s; };
  const arr = parseList(q.arr);
  return { ent: set(D.ent, q.ent), team: set(D.team, q.team), usr: set(D.user, q.usr), qcu: set(D.user, q.qcu), cat: set(D.cat, q.cat), tag: set(D.tag, q.tag),
    ab: set(D.ab, q.ab), src: set(D.src, q.src), vt: set(D.vt, q.vt), nb: set(D.nb, q.nb), region: set(SMALL.region, q.region), seg: set(SMALL.seg, q.seg),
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
  const vinLevel = q.level === 'vin', multiOnly = vinLevel && q.multi === '1', single = D.nb.map.get('1');
  const ckey = JSON.stringify([dataVer, lookVer, Math.floor(Date.now() / 600000), q.level, q.multi, q.from, q.to, q.grain, q.ent, q.team, q.usr, q.qcu, q.cat, q.tag, q.ab, q.src, q.vt, q.region, q.seg, q.arr, q.pa, q.pb]);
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
  const trend = new Float64Array(B * 3), tot = new Float64Array(6), vsrc = new Float64Array(4), seqOnly = [0, 0];
  const acc = {
    ent: new Acc(D.ent.list.length, W), team: new Acc(D.team.list.length, W), usr: new Acc(D.user.list.length, W), qcu: new Acc(D.user.list.length, W),
    region: new Acc(256, W), seg: new Acc(256, W), arr: new Acc(ARR_BANDS.length, W), src: new Acc(256, W), cat: new Acc(256, W),
    tag: new Acc(65536, W), ab: new Acc(256, W), vt: new Acc(256, W), nb: new Acc(256, W)
  };
  const vtSrc = new Float64Array(256 * 4);       // vt -> images by type source [Internet, Spyne, not found, pending]
  const teamEnt = new Int32Array(D.team.list.length + 1).fill(-1), usrMeta = new Int32Array((D.user.list.length + 1) * 2).fill(-1);
  const reasons = new Map();
  // Analytics bubble chart with a dimension on the Y axis: totals per (bubble value, Y value) pair, current + previous period
  const PAIR_OK = ['ent', 'team', 'src', 'cat', 'tag', 'ab', 'vt', 'region', 'seg', 'arr'];
  const pa = PAIR_OK.indexOf(q.pa) >= 0 ? q.pa : null, pb = PAIR_OK.indexOf(q.pb) >= 0 && q.pb !== q.pa ? q.pb : null;
  const pairOn = !!(pa && pb) && !(vinLevel && ['cat', 'tag', 'ab'].some(function (k) { return k === pa || k === pb; }));
  const pairs = new Map();

  for (const c of chunks.values()) {
    if (!c.f) continue;
    const main = vinLevel ? c.vl : c.f;   // VIN level: one row group per VIN (no category / sub-ROI / angle)
    if (!main) continue;
    for (const o of [main, c.r]) {
      const isF = o === main, hasImg = !!o.cat;
      if (!isF && (flt.usr || flt.qcu)) continue;   // reasons have no user columns
      const n = o.n, d = o.d, base = c.base - lo;
      for (let i = 0; i < n; i++) {
        const dd = d[i] + base;
        if (dd < 0 || dd >= span) continue;
        const s = slot[dd]; if (s < 0) continue;
        const ent = o.ent[i], team = o.team[i];
        if (!isLive(cc, team, ent)) continue;   // Live / Onboarding accounts only
        if (o.nb && multiOnly && o.nb[i] === single) continue;   // VIN view: hide single-image VINs
        if (o.nb && flt.nb && !flt.nb.has(o.nb[i])) continue;
        if (flt.ent && !flt.ent.has(ent)) continue;
        if (flt.team && !flt.team.has(team)) continue;
        if (isF && flt.usr && !flt.usr.has(o.usr[i])) continue;
        if (isF && flt.qcu && !flt.qcu.has(o.qcu[i])) continue;
        if (hasImg) {
          if (flt.cat && !flt.cat.has(o.cat[i])) continue;
          if (flt.tag && !flt.tag.has(o.tag[i])) continue;
          if (flt.ab && !flt.ab.has(o.ab[i])) continue;
        }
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
        const sfv = o.sf ? o.sf[i] : 0;   // VIN level: failed only on sequencing -> counted with the QC-tool failures
        const v = o.v[i], qq = o.q[i] + sfv, m = o.m[i], w = s * 3;
        if (sfv) seqOnly[s] += sfv;
        tot[w] += v; tot[w + 1] += qq; tot[w + 2] += m;
        if (bi0 >= 0) { trend[bi0 * 3] += v; trend[bi0 * 3 + 1] += qq; trend[bi0 * 3 + 2] += m; }
        if (s === 0) { const vs = o.vs ? o.vs[i] : vsOf(o.pat[i], o.dbvt[i]); vsrc[vs] += v; vtSrc[vt * 4 + vs] += v; }
        acc.ent.add(ent, w, v, qq, m, bi); acc.team.add(team, w, v, qq, m, bi); acc.usr.add(o.usr[i], w, v, qq, m, bi); acc.qcu.add(o.qcu[i], w, v, qq, m, bi);
        acc.region.add(reg, w, v, qq, m, bi); acc.seg.add(seg, w, v, qq, m, bi); acc.arr.add(ab, w, v, qq, m, bi);
        acc.src.add(o.src[i], w, v, qq, m, bi); acc.vt.add(vt, w, v, qq, m, bi);
        if (o.nb) acc.nb.add(o.nb[i], w, v, qq, m, bi);
        if (hasImg) { acc.cat.add(o.cat[i], w, v, qq, m, bi); acc.tag.add(ctCode(o.cat[i], o.tag[i]), w, v, qq, m, bi); acc.ab.add(o.ab[i], w, v, qq, m, bi); }
        if (pairOn) {
          const pv = function (k) { return k === 'ent' ? ent : k === 'team' ? team : k === 'src' ? o.src[i] : k === 'vt' ? vt : k === 'region' ? reg : k === 'seg' ? seg : k === 'arr' ? ab
            : k === 'cat' ? o.cat[i] : k === 'tag' ? ctCode(o.cat[i], o.tag[i]) : o.ab[i]; };
          const pk = pv(pa) * 1048576 + pv(pb);
          let a = pairs.get(pk); if (!a) { a = new Float64Array(6); pairs.set(pk, a); }
          a[w] += v; a[w + 1] += qq; a[w + 2] += m;
        }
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
        if (!isLive(cc, team, ent)) continue;   // Live / Onboarding accounts only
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
  const labelOf = function (k, key) {
      let id, name, sub = '', arr;
      if (k === 'ent') { id = D.ent.list[key]; name = entName(key); sub = SMALL.seg.list[cc.entSeg[key]] || ''; arr = look.entArr.get(id) || 0; }
      else if (k === 'team') { id = D.team.list[key]; name = look.teamName.get(id) || id || '(no team)'; sub = teamEnt[key] >= 0 ? entName(teamEnt[key]) : ''; arr = look.teamArr.get(id) || 0; }
      else if (k === 'usr') { id = D.user.list[key]; name = look.user.get(id) || id || '(unknown)'; const e = usrMeta[key * 2], t = usrMeta[key * 2 + 1]; if (e >= 0) sub = entName(e) + (look.teamName.get(D.team.list[t]) ? ' · ' + look.teamName.get(D.team.list[t]) : ''); }
      else if (k === 'qcu') { id = D.user.list[key]; name = look.user.get(id) || id || '(unknown)'; }
      else if (k === 'region' || k === 'seg') { id = SMALL[k].list[key]; name = id; }
      else if (k === 'arr') { id = ARR_BANDS[key]; name = id; }
      else if (k === 'tag') { const ck = ctList[key], ct = D.cat.list[Math.floor(ck / 256)], tg = D.tag.list[ck % 256]; id = tg; name = tg; sub = ct; }
      else if (k === 'ab') { id = D.ab.list[key]; name = abLabel(id); }
      else if (k === 'nb') { id = D.nb.list[key]; name = id === '1' ? '1 image' : id + ' images'; }
      else { id = D[k].list[key]; name = id || '(none)'; }
      const row = { id: id, name: name, sub: sub };
      if (arr !== undefined) row.arr = arr;
      if (k === 'team') { const eid = teamEnt[key] >= 0 ? D.ent.list[teamEnt[key]] : look.teamEnt.get(id); if (eid) row.eid = eid; }
      return row;
  };
  const rowsOf = function (k, A) {
    A = A || acc[k]; const out = [];
    A.seen.forEach(function (key) {
      const row = labelOf(k, key); row.p = A.row(key);
      if (k === 'vt' && A === acc.vt) row.vsrc = Array.from(vtSrc.subarray(key * 4, key * 4 + 4));
      out.push(row);
    });
    if (k === 'ab') out.sort(function (x, y) { return AB_ORDER.indexOf(x.id) - AB_ORDER.indexOf(y.id); });
    if (k === 'arr') out.sort(function (x, y) { return ARR_BANDS.indexOf(x.id) - ARR_BANDS.indexOf(y.id); });
    if (k === 'nb') out.sort(function (x, y) { return ['1', '2-5', '6-20', '21+'].indexOf(x.id) - ['1', '2-5', '6-20', '21+'].indexOf(y.id); });
    return out;
  };
  const dimsOut = {}; DIMS.forEach(function (k) { dimsOut[k] = rowsOf(k); });
  let pairOut = null;
  if (pairOn) {
    pairOut = { a: pa, b: pb, rows: [] };
    pairs.forEach(function (arr6, pk) { pairOut.rows.push({ a: labelOf(pa, Math.floor(pk / 1048576)), b: labelOf(pb, pk % 1048576), p: Array.from(arr6) }); });
  }
  const sqDims = {}; SQ_DIMS.forEach(function (k) { sqDims[k] = rowsOf(k, sqAcc[k]).map(function (r) { delete r.vsrc; return r; }); });
  const rs = [];
  reasons.forEach(function (a, key) { rs.push({ act: key >= 1e6 ? 'manual' : 'qc', reason: D.reason.list[key % 1e6], p: Array.from(a) }); });
  const out = {
    range: { from: dayStr(from), to: dayStr(to), prevFrom: pto >= pfrom ? dayStr(pfrom) : null, prevTo: pto >= pfrom ? dayStr(pto) : null, days: len, held: dayStr(held), today: dayStr(today) },
    grain: grain,
    buckets: buckets.map(function (b) { return { from: dayStr(b.from), to: dayStr(b.to), label: b.label }; }),
    trendBuckets: NB,
    level: vinLevel ? 'vin' : 'image', seqOnly: seqOnly,
    tot: Array.from(tot), trend: Array.from(trend), dims: dimsOut, pair: pairOut, reasons: rs, reasonsHidden: !!(flt.usr || flt.qcu),
    vtSource: { online: vsrc[0], db: vsrc[1], none: vsrc[2], pending: vsrc[3] },
    // sequencing: tot = [VINs, reordered, -, prev VINs, prev reordered, -]; trend per bucket [VINs, reordered, -]
    seq: { tot: Array.from(sqTot), trend: Array.from(sqTrend), dims: sqDims, ignoresFilters: !!(flt.cat || flt.tag || flt.ab) }
  };
  if (aggCache.size > 40) aggCache.clear();
  aggCache.set(ckey, out);
  return out;
}

/* ---------- Analytics: cohorts (combinations of criteria) ---------- */
// For the chosen range + filters: roll the image rows up into a cube over 8 criteria (source, region, segment, ARR band,
// category, sub-ROI, angle, vehicle type), then score every 2- and 3-criteria combination from the cube. Returns the
// cohorts already at >= 95% AI accuracy (what works) and the ones pulling accuracy down most (what to fix), each with
// volume, share, previous-period accuracy and its top correction reason. Cached like aggregate().
const COH_DIMS = ['src', 'region', 'seg', 'arr', 'cat', 'tag', 'ab', 'vt'];
const COH_LABEL = { src: 'Source', region: 'Region', seg: 'Segment', arr: 'ARR', cat: 'Category', tag: 'Sub-ROI', ab: 'Angle', vt: 'Vehicle type' };
const cohCache = new Map();
async function cohorts(q) {
  const vinLevel = q.level === 'vin', multiOnly = vinLevel && q.multi === '1', single = D.nb.map.get('1');
  const ckey = JSON.stringify([dataVer, lookVer, Math.floor(Date.now() / 600000), q.level, q.multi, q.from, q.to, q.ent, q.team, q.usr, q.cat, q.tag, q.ab, q.src, q.vt, q.region, q.seg, q.arr]);
  if (cohCache.has(ckey)) return cohCache.get(ckey);
  const today = istDayNum(Date.now()), held = firstDay();
  let from = q.from ? dayNumOf(q.from) : today - 29, to = q.to ? dayNumOf(q.to) : today;
  if (!isFinite(from)) from = today - 29;
  if (!isFinite(to) || to > today) to = today;
  if (from < held) from = held;
  if (from > to) from = to;
  const len = to - from + 1, pto = from - 1, pfrom = from - len >= held ? from - len : from;
  const lo = Math.min(pfrom, from), span = to - lo + 1;
  const slot = new Int8Array(span).fill(-1);
  for (let d = from; d <= to; d++) slot[d - lo] = 0;
  if (pto >= pfrom) for (let d = pfrom; d <= pto; d++) slot[d - lo] = 1;
  const flt = parseFilter(q), cc = codeCaches();
  // cube key = 8 small codes packed in a string; value = [v, q, m, pv, pq, pm] + reasons map
  const cube = new Map(), rcube = new Map();
  const keyOf = function (o, i, vt, reg, seg, ab) { return o.cat ? o.src[i] + '.' + reg + '.' + seg + '.' + ab + '.' + o.cat[i] + '.' + ctCode(o.cat[i], o.tag[i]) + '.' + o.ab[i] + '.' + vt : o.src[i] + '.' + reg + '.' + seg + '.' + ab + '.0.' + NOCT + '.0.' + vt; };
  let tv = 0, tq = 0, tm = 0;
  for (const c of chunks.values()) {
    const main = vinLevel ? c.vl : c.f;
    if (!main) continue;
    for (const o of (vinLevel ? [main] : [main, c.r])) {   // VIN level: no per-VIN reasons
      const isF = o === main, hasImg = !!o.cat;
      if (!isF && flt.usr) continue;
      const base = c.base - lo;
      for (let i = 0; i < o.n; i++) {
        const dd = o.d[i] + base; if (dd < 0 || dd >= span) continue;
        const s = slot[dd]; if (s < 0) continue;
        const ent = o.ent[i], team = o.team[i];
        if (!isLive(cc, team, ent)) continue;   // Live / Onboarding accounts only
        if (o.nb && multiOnly && o.nb[i] === single) continue;
        if (flt.ent && !flt.ent.has(ent)) continue;
        if (flt.team && !flt.team.has(team)) continue;
        if (isF && flt.usr && !flt.usr.has(o.usr[i])) continue;
        if (hasImg && flt.cat && !flt.cat.has(o.cat[i])) continue;
        if (hasImg && flt.tag && !flt.tag.has(o.tag[i])) continue;
        if (hasImg && flt.ab && !flt.ab.has(o.ab[i])) continue;
        if (flt.src && !flt.src.has(o.src[i])) continue;
        const vt = o.vt ? o.vt[i] : vtOf(o.pat[i], o.dbvt[i]);
        if (flt.vt && !flt.vt.has(vt)) continue;
        const reg = regionCode(cc, team, ent); if (flt.region && !flt.region.has(reg)) continue;
        const seg = cc.entSeg[ent]; if (flt.seg && !flt.seg.has(seg)) continue;
        const ab = cc.entArr[ent]; if (flt.arr && !flt.arr.has(ab)) continue;
        const k = keyOf(o, i, vt, reg, seg, ab);
        if (isF) {
          let a = cube.get(k); if (!a) { a = new Float64Array(6); cube.set(k, a); }
          const qx = o.q[i] + (o.sf ? o.sf[i] : 0);
          const w = s * 3; a[w] += o.v[i]; a[w + 1] += qx; a[w + 2] += o.m[i];
          if (s === 0) { tv += o.v[i]; tq += qx; tm += o.m[i]; }
        } else if (s === 0) {
          let r = rcube.get(k); if (!r) { r = new Map(); rcube.set(k, r); }
          const rk = o.act[i] * 1e6 + o.reason[i]; r.set(rk, (r.get(rk) || 0) + o.c[i]);
        }
      }
    }
    await tick();
  }
  const A = tv ? (tv - tq - tm) / tv : null;
  const out = { level: vinLevel ? 'vin' : 'image', range: { from: dayStr(from), to: dayStr(to), prevFrom: pto >= pfrom ? dayStr(pfrom) : null }, total: [tv, tq, tm], good: [], bad: [], cubeSize: cube.size };
  if (!tv) return out;
  // unpack cube keys once
  const cells = [];
  cube.forEach(function (a, k) { const p = k.split('.').map(Number); cells.push({ p: p, a: a, r: rcube.get(k) }); });
  // label of a criterion value; null = not a useful cohort criterion
  const labelOf = function (di, code) {
    const dim = COH_DIMS[di];
    if (dim === 'src') return D.src.list[code] || null;
    if (dim === 'region') { const x = SMALL.region.list[code]; return x && x !== 'Unknown' ? x : null; }
    if (dim === 'seg') { const x = SMALL.seg.list[code]; return x && x !== 'Unknown' ? x : null; }
    if (dim === 'arr') return ARR_BANDS[code] && code > 0 ? ARR_BANDS[code] : null;
    if (dim === 'cat') return D.cat.list[code] || null;
    if (dim === 'tag') { const ck = ctList[code]; const tg = D.tag.list[ck % 256]; return tg && tg !== '(none)' ? tg + ' (' + D.cat.list[Math.floor(ck / 256)] + ')' : null; }
    if (dim === 'ab') { const x = D.ab.list[code]; return x && x !== 'none' ? abLabel(x) : null; }
    if (dim === 'vt') { const x = D.vt.list[code]; return x && x !== 'Other' ? x : null; }
    return null;
  };
  const combos = [];
  for (let a = 0; a < 8; a++) for (let b = a + 1; b < 8; b++) {
    combos.push([a, b]);
    for (let c = b + 1; c < 8; c++) combos.push([a, b, c]);
  }
  const minV = vinLevel ? Math.max(200, tv * 0.005) : Math.max(1000, tv * 0.005);
  const cand = [];
  for (const cb of combos) {
    if (cb.indexOf(4) >= 0 && (cb.indexOf(5) >= 0 || cb.indexOf(6) >= 0)) continue;   // sub-ROI names its category; angles are exterior only
    const g = new Map();
    for (const cell of cells) {
      let k = ''; for (const d of cb) k += cell.p[d] + '.';
      let x = g.get(k); if (!x) { x = { p: cell.p, a: new Float64Array(6), cells: [] }; g.set(k, x); }
      for (let j = 0; j < 6; j++) x.a[j] += cell.a[j];
      if (cell.r) x.cells.push(cell.r);
    }
    g.forEach(function (x) {
      const v = x.a[0]; if (v < minV) return;
      const crit = []; for (const d of cb) { const l = labelOf(d, x.p[d]); if (!l) return; crit.push({ dim: COH_DIMS[d], label: COH_LABEL[COH_DIMS[d]], value: l, code: x.p[d] }); }
      const acc = (v - x.a[1] - x.a[2]) / v;
      // vals: values used for the variety rule; a sub-ROI also counts as its category (misc -> Miscellaneous)
      const vals = crit.map(function (c) { return c.dim + '=' + c.code; });
      crit.forEach(function (c) { if (c.dim === 'tag') vals.push('cat=' + Math.floor(ctList[c.code] / 256)); });
      cand.push({ vals: vals, crit: crit, sig: crit.map(function (c) { return c.dim + '=' + c.code; }), v: v, q: x.a[1], m: x.a[2], pv: x.a[3], pq: x.a[4], pm: x.a[5], acc: acc, rs: x.cells });
    });
    await tick();
  }
  const subset = function (a, b) { return a.sig.every(function (s) { return b.sig.indexOf(s) >= 0; }); };   // a's criteria all in b
  const pick = function (list, n, scoreOf) {
    list.sort(function (x, y) { return scoreOf(y) - scoreOf(x); });
    const got = [];
    for (const c of list) {
      if (got.length >= n) break;
      if (got.some(function (g) { return subset(g, c) || subset(c, g); })) continue;   // no parent / child of a pick
      // variety: a criterion value (e.g. Region = EMEA) in at most 2 picks, the same set of criteria types in at most 2
      if (c.vals.some(function (sg) { return got.filter(function (g) { return g.vals.indexOf(sg) >= 0; }).length >= 2; })) continue;
      const types = c.crit.map(function (x) { return x.dim; }).join('+');
      if (got.filter(function (g) { return g.crit.map(function (x) { return x.dim; }).join('+') === types; }).length >= 2) continue;
      got.push(c);
    }
    return got;
  };
  const good = cand.filter(function (c) { return c.acc >= 0.95; });
  out.goodThreshold = 0.95;
  let goodPick = pick(good, 10, function (c) { return c.v * (c.acc - A) * (c.crit.length === 3 ? 1.15 : 1); });
  if (!goodPick.length) {   // nothing reaches 95% in this view: show the best cohorts instead
    out.goodThreshold = null;
    goodPick = pick(cand.filter(function (c) { return c.acc > A; }), 8, function (c) { return c.acc * 1e6 + Math.min(c.v, 1e6) / 1e6; });
  }
  const badPick = pick(cand.filter(function (c) { return c.acc < A - 0.03; }), 8, function (c) { return (A - c.acc) * c.v * (c.crit.length === 3 ? 1.15 : 1); });
  const fmt = function (c) {
    const rs = new Map(); c.rs.forEach(function (m) { m.forEach(function (n, k) { rs.set(k, (rs.get(k) || 0) + n); }); });
    const top = Array.from(rs.entries()).sort(function (a, b) { return b[1] - a[1]; }).slice(0, 2).map(function (e) { return { reason: D.reason.list[e[0] % 1e6], manual: e[0] >= 1e6, n: e[1] }; });
    return { crit: c.crit.map(function (x) { return { dim: x.dim, label: x.label, value: x.value, id: x.dim === 'tag' ? D.tag.list[ctList[x.code] % 256] : x.dim === 'ab' ? D.ab.list[x.code] : x.dim === 'region' ? SMALL.region.list[x.code] : x.dim === 'seg' ? SMALL.seg.list[x.code] : x.dim === 'arr' ? ARR_BANDS[x.code] : D[x.dim].list[x.code] }; }),
      v: c.v, q: c.q, m: c.m, acc: c.acc, prevAcc: c.pv >= 100 ? (c.pv - c.pq - c.pm) / c.pv : null, share: c.v / tv, top: top, gain: (A - c.acc) * c.v / tv };
  };
  out.good = goodPick.map(fmt); out.bad = badPick.map(fmt); out.avg = A; out.candidates = cand.length;
  if (cohCache.size > 20) cohCache.clear();
  cohCache.set(ckey, out);
  return out;
}

function status() {
  const keys = weekKeys();
  const loaded = keys.filter(function (k) { const c = chunks.get(k); return c && c.f; });
  const ats = loaded.map(function (k) { return chunks.get(k).at; }).filter(Boolean);
  return {
    weeks: keys.length, loaded: loaded.length, refreshing: !!running,
    oldLogic: loaded.filter(function (k) { return chunks.get(k).oldLogic; }).length,
    newestAt: ats.length ? new Date(Math.max.apply(null, ats)).toISOString() : null,
    held: dayStr(firstDay()), lastError: lastError,
    vin: { decoded: vinType.size, queued: vinQueued.size, running: vinRunning, errors: vinErrors, lastError: vinLastError },
    saved: persistInfo, collapsed: Array.from(chunks.values()).filter(function (c) { return c.collapsed; }).length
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
      if (!isLive(cc, f.team[i], f.ent[i])) continue;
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
        const stg = look.teamStage.get(team) || look.entStage.get(ent) || '';
        if (lookVer && !LIVE_STAGES[stg]) return;   // Live / Onboarding accounts only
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
  // Warm-up: load the data once when the server starts (after every deploy), so the first visitor doesn't wait for
  // ~18 weeks. One load per start — not a timer; later refreshes stay on view only.
  if (live.configured(config) && !process.env.AI_ACC_NO_WARMUP) setTimeout(function () { ensureFresh(config, live).catch(function () {}); }, 30000);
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
  app.get(BASE + '/api/cohorts', function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!live.configured(config)) return res.status(500).json({ error: 'ClickHouse is not configured.' });
    ensureFresh(config, live).catch(function () {});
    cohorts(req.query || {}).then(function (out) { res.json(out); }).catch(function (e) {
      console.error('[ai-accuracy] cohorts failed:', e);
      res.status(500).json({ error: 'Could not build the cohorts.' });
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

module.exports = { BASE, matches, mount, _test: { packChunk, unpackChunk, cohorts, aggregate, options, status, ensureFresh, restoreSaved, staleList, PERSIST_VER, verInfo, vinRows, chunks, vinType, mapBody, collapseReady, HISTORY_MONTHS, D, look } };
