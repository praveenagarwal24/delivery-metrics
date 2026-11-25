// ai_accuracy.js — AI Accuracy (Images) page at /ai-accuracy-images.
//
// Tracks how often the AI output of an image needed a fix at QC, by enterprise, team, user (uploader), QC agent,
// hero angle, image category and vehicle type, day / week / month — the definition of Metabase dashboard 1711
// ("Studio AI Analytics - Lakshay", tab "Images - AI & QC", card 11925). See sql/ai_accuracy/images.sql.
//
// Data: sql/ai_accuracy/images.sql runs on ClickHouse ONE IST WEEK AT A TIME (13 weeks: this week + 12 complete),
// ~1.5 GB memory / ~3 s each, only when someone opens the page: this week's chunk at most once an hour, closed weeks
// at most once a day, one query at a time, a failed chunk not retried for 10 min (ClickHouse Playbook rules; no timer,
// so no runs without viewers). Rows are kept dictionary-encoded in typed arrays; every request is aggregated in JS.
// Access: same list as the main dashboard (pageForPath -> 'main').
const path = require('path');
const fs = require('fs');

const BASE = '/ai-accuracy-images';
const PAGE = path.join(__dirname, 'public', 'ai-accuracy-images.html');
const SQL = fs.readFileSync(path.join(__dirname, 'sql', 'ai_accuracy', 'images.sql'), 'utf8');
const WEEKS = 13;
const CUR_TTL = 60 * 60 * 1000;         // this week (and last week for 2 days after it closes): hourly
const OLD_TTL = 24 * 60 * 60 * 1000;    // closed weeks: daily
const FAIL_WAIT = 10 * 60 * 1000;
const IST_MS = 330 * 60 * 1000;
const DAY = 86400000;
// final = 0: the shared login defaults to final = 1; the SQL de-duplicates every table itself (argMax / GROUP BY).
const SETTINGS = '\nSETTINGS enable_materialized_cte = 1, final = 0, max_execution_time = 120,'
  + " log_comment = 'delivery-metrics:ai-accuracy-images'";

/* ---------- dictionary (one for every string column) ---------- */
const dict = new Map();
const words = [];
function code(s) {
  s = s == null ? '' : String(s);
  let c = dict.get(s);
  if (c === undefined) { c = words.length; words.push(s); dict.set(s, c); }
  return c;
}
code(''); // 0 = empty

/* ---------- names ---------- */
const names = { ent: new Map(), team: new Map(), teamEnt: new Map(), user: new Map() };
let nameRefreshAt = 0;

/* ---------- chunks ---------- */
// chunk = { key: 'YYYY-MM-DD' (IST Monday), startMs (UTC instant of IST Monday 00:00), at, failedAt, f: {...}, r: {...} }
const chunks = new Map();
let running = null;
let lastError = null;

function istDayNum(ms) { return Math.floor((ms + IST_MS) / DAY); }          // days since 1970-01-01 (IST)
function dayStr(n) { return new Date(n * DAY).toISOString().slice(0, 10); }
function dayNumOf(s) { return Math.floor(Date.parse(s + 'T00:00:00Z') / DAY); }
function mondayOf(n) { return n - ((new Date(n * DAY).getUTCDay() + 6) % 7); }
function utcStr(ms) { return new Date(ms).toISOString().slice(0, 19).replace('T', ' '); }

function weekKeys() {
  const m = mondayOf(istDayNum(Date.now()));
  const out = [];
  for (let i = 0; i < WEEKS; i++) out.push(m - 7 * i);           // newest first
  return out;
}

function ttlFor(mon) {
  const today = istDayNum(Date.now());
  // this week, and last week until Tuesday (late QC still lands on it)
  return today - mon < 9 ? CUR_TTL : OLD_TTL;
}

function staleList() {
  const now = Date.now();
  return weekKeys().filter(function (mon) {
    const c = chunks.get(mon);
    if (c && c.failedAt && now - c.failedAt < FAIL_WAIT) return false;
    return !c || !c.at || now - c.at > ttlFor(mon);
  });
}

function decode(j) {
  const n = j.data.length;
  const idx = {};
  j.meta.forEach(function (m, i) { idx[m.name] = i; });
  let nf = 0, nr = 0;
  j.data.forEach(function (row) { if (row[idx.kind] === 'f') nf++; else nr++; });
  const f = { d: new Int32Array(nf), ent: new Int32Array(nf), team: new Int32Array(nf), usr: new Int32Array(nf), qcu: new Int32Array(nf),
    cat: new Int32Array(nf), hero: new Uint8Array(nf), vt: new Int32Array(nf), v: new Int32Array(nf), q: new Int32Array(nf), m: new Int32Array(nf), n: nf };
  const r = { d: new Int32Array(nr), ent: new Int32Array(nr), team: new Int32Array(nr), cat: new Int32Array(nr), hero: new Uint8Array(nr),
    vt: new Int32Array(nr), act: new Uint8Array(nr), reason: new Int32Array(nr), c: new Int32Array(nr), n: nr };
  let a = 0, b = 0;
  for (let i = 0; i < n; i++) {
    const row = j.data[i];
    if (row[idx.kind] === 'f') {
      f.d[a] = dayNumOf(row[idx.d]); f.ent[a] = code(row[idx.ent]); f.team[a] = code(row[idx.team]); f.usr[a] = code(row[idx.usr]);
      f.qcu[a] = code(row[idx.qcu]); f.cat[a] = code(row[idx.cat]); f.hero[a] = Number(row[idx.hero]) ? 1 : 0; f.vt[a] = code(row[idx.vtype]);
      f.v[a] = Number(row[idx.verified]) || 0; f.q[a] = Number(row[idx.qc_corr]) || 0; f.m[a] = Number(row[idx.manual]) || 0;
      a++;
    } else {
      r.d[b] = dayNumOf(row[idx.d]); r.ent[b] = code(row[idx.ent]); r.team[b] = code(row[idx.team]); r.cat[b] = code(row[idx.cat]);
      r.hero[b] = Number(row[idx.hero]) ? 1 : 0; r.vt[b] = code(row[idx.vtype]); r.act[b] = row[idx.act] === 're-edit' ? 1 : 0;
      r.reason[b] = code(row[idx.reason]); r.c[b] = Number(row[idx.verified]) || 0;
      b++;
    }
  }
  return { f: f, r: r };
}

// First image_reedit id created at/after a time. image_reedit is sorted by id (no prunable time column, Query Doctor
// QD001), and ids rise with created_on, so binary-search on id: each probe reads one granule (8192 rows).
const idCache = new Map();
async function reeditIdAt(config, live, ms) {
  const key = utcStr(ms);
  if (idCache.has(key)) return idCache.get(key);
  const STEP = 2000;
  let lo = 0, hi = 4294967295 - STEP;
  while (hi - lo > STEP) {
    const mid = Math.floor((lo + hi) / 2);
    const j = await live.runClickHouse(config, 'SELECT toString(min(created_on)), count() FROM eventila.image_reedit WHERE id >= ' + mid
      + ' AND id < ' + (mid + STEP) + " SETTINGS final = 0, max_execution_time = 20, log_comment = 'delivery-metrics:ai-accuracy-idprobe'");
    const row = j.data[0] || [];
    // no rows here = past the newest id (or a rare gap) -> treat as after the time
    if (!Number(row[1]) || String(row[0]) >= key) hi = mid; else lo = mid;
  }
  if (idCache.size > 100) idCache.clear();
  idCache.set(key, lo);
  return lo;
}

let materializedOk = true;
async function runChunk(config, live, mon) {
  const startMs = mon * DAY - IST_MS;
  const minId = await reeditIdAt(config, live, startMs - 30 * DAY);
  let sql = SQL.split('{{START}}').join(utcStr(startMs)).split('{{END}}').join(utcStr(startMs + 7 * DAY))
    .split('{{REEDIT_MIN_ID}}').join(String(minId));
  let settings = SETTINGS;
  if (!materializedOk) { sql = sql.replace(/ AS MATERIALIZED \(/g, ' AS ('); settings = settings.replace('enable_materialized_cte = 1, ', ''); }
  const wrap = function (s, st) { return 'SELECT * FROM (\n' + s + '\n)' + st; };
  let j;
  try {
    j = await live.runClickHouse(config, wrap(sql, settings));
  } catch (e) {
    // The shared login may refuse the setting: fall back ONCE to plain CTEs (more reads, same rows).
    if (materializedOk && /enable_materialized_cte|MATERIALIZED|readonly|Setting/i.test(e.message)) {
      console.warn('[ai-accuracy] materialized CTE refused, using plain CTEs: ' + e.message.slice(0, 160));
      materializedOk = false;
      return runChunk(config, live, mon);
    }
    throw e;
  }
  return decode(j);
}

async function refreshNames(config, live) {
  const ids = { ent: new Set(), team: new Set(), user: new Set() };
  chunks.forEach(function (c) {
    if (!c.f) return;
    for (let i = 0; i < c.f.n; i++) {
      ids.ent.add(c.f.ent[i]); ids.team.add(c.f.team[i]); ids.user.add(c.f.usr[i]); ids.user.add(c.f.qcu[i]);
    }
  });
  const want = function (set, map) { return Array.from(set).map(function (k) { return words[k]; }).filter(function (s) { return s && !map.has(s); }); };
  const q = function (arr) { return arr.map(function (s) { return "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }).join(','); };
  const ent = want(ids.ent, names.ent), team = want(ids.team, names.team), user = want(ids.user, names.user);
  const st = " SETTINGS max_execution_time = 60, log_comment = 'delivery-metrics:ai-accuracy-names'";
  try {
    if (ent.length) {
      const j = await live.runClickHouse(config, 'SELECT enterprise_id, any(name) FROM eventila.enterprise_details FINAL WHERE enterprise_id IN (' + q(ent) + ') GROUP BY enterprise_id' + st);
      j.data.forEach(function (r) { names.ent.set(r[0], r[1] || ''); });
    }
    if (team.length) {
      const j = await live.runClickHouse(config, 'SELECT team_id, any(team_name), any(enterprise_id) FROM eventila.enterprise_team_details FINAL WHERE team_id IN (' + q(team) + ') GROUP BY team_id' + st);
      j.data.forEach(function (r) { names.team.set(r[0], r[1] || ''); names.teamEnt.set(r[0], r[2] || ''); });
    }
    for (let i = 0; i < user.length; i += 5000) {
      const part = user.slice(i, i + 5000);
      const j = await live.runClickHouse(config, "SELECT user_id, any(if(email_id != '', email_id, user_name)) FROM eventila.user_details WHERE user_id IN (" + q(part) + ') AND _peerdb_is_deleted = 0 GROUP BY user_id' + st);
      j.data.forEach(function (r) { names.user.set(r[0], r[1] || ''); });
    }
    // remember misses so they are not asked again
    ent.forEach(function (s) { if (!names.ent.has(s)) names.ent.set(s, ''); });
    team.forEach(function (s) { if (!names.team.has(s)) names.team.set(s, ''); });
    user.forEach(function (s) { if (!names.user.has(s)) names.user.set(s, ''); });
    nameRefreshAt = Date.now();
  } catch (e) {
    console.error('[ai-accuracy] name lookup failed:', e.message);
  }
}

// Refresh the stale chunks, newest first, one at a time. No-op if a refresh is running.
function ensureFresh(config, live) {
  if (running) return running;
  const todo = staleList();
  if (!todo.length) return Promise.resolve();
  running = (async function () {
    const keep = new Set(weekKeys());
    chunks.forEach(function (c, k) { if (!keep.has(k)) chunks.delete(k); });
    for (const mon of todo) {
      const t0 = Date.now();
      try {
        const data = await runChunk(config, live, mon);
        chunks.set(mon, { at: Date.now(), failedAt: 0, f: data.f, r: data.r });
        lastError = null;
        console.log('[ai-accuracy] week ' + dayStr(mon) + ': ' + data.f.n + ' + ' + data.r.n + ' rows in ' + (Date.now() - t0) + ' ms');
      } catch (e) {
        const old = chunks.get(mon) || {};
        chunks.set(mon, Object.assign({}, old, { failedAt: Date.now() }));
        lastError = { at: new Date().toISOString(), week: dayStr(mon), message: e.message.slice(0, 300) };
        console.error('[ai-accuracy] week ' + dayStr(mon) + ' failed:', e.message);
      }
    }
    await refreshNames(config, live);
  })().finally(function () { running = null; });
  return running;
}

/* ---------- periods ---------- */
function periodsFor(grain) {
  const today = istDayNum(Date.now());
  const first = mondayOf(today) - 7 * (WEEKS - 1);
  const out = [];
  if (grain === 'day') {
    for (let i = 0; i < 28; i++) { const d = today - i; out.push({ key: dayStr(d), label: i === 0 ? 'Today' : 'D-' + i, from: d, to: d, partial: i === 0 }); }
  } else if (grain === 'month') {
    let y = new Date(today * DAY).getUTCFullYear(), m = new Date(today * DAY).getUTCMonth();
    for (let i = 0; i < 4; i++) {
      const from = Math.floor(Date.UTC(y, m, 1) / DAY), to = Math.floor(Date.UTC(y, m + 1, 1) / DAY) - 1;
      if (from < first && i > 0) break;                              // only whole months (the 13 weeks hold ~3)
      out.push({ key: dayStr(from).slice(0, 7), label: i === 0 ? 'MTD' : 'M-' + i, from: from, to: Math.min(to, today), partial: i === 0 });
      m--; if (m < 0) { m = 11; y--; }
    }
  } else {
    for (let i = 0; i < WEEKS; i++) { const f = mondayOf(today) - 7 * i; out.push({ key: dayStr(f), label: i === 0 ? 'W0' : 'W-' + i, from: f, to: f + 6, partial: i === 0 }); }
  }
  return out;  // newest first
}

/* ---------- aggregation ---------- */
const DIMS = ['ent', 'team', 'usr', 'qcu', 'hero', 'cat', 'vt'];

function parseFilter(q) {
  const set = function (v) {
    const a = String(v || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    if (!a.length) return null;
    const s = new Set();
    a.forEach(function (x) { const c = dict.get(x); s.add(c === undefined ? -1 : c); });
    return s;
  };
  const hero = q.hero === '1' ? 1 : q.hero === '0' ? 0 : -1;
  return { ent: set(q.ent), team: set(q.team), usr: set(q.usr), qcu: set(q.qcu), cat: set(q.cat), vt: set(q.vt), hero: hero };
}

function aggregate(q) {
  const grain = q.grain === 'day' || q.grain === 'month' ? q.grain : 'week';
  const periods = periodsFor(grain);
  const P = periods.length;
  const minDay = periods[P - 1].from, maxDay = periods[0].to;
  // day -> period index
  const span = maxDay - minDay + 1;
  const pidx = new Int16Array(span).fill(-1);
  periods.forEach(function (p, i) { for (let d = p.from; d <= p.to; d++) if (d >= minDay && d <= maxDay) pidx[d - minDay] = i; });
  const flt = parseFilter(q);

  const trend = new Float64Array(P * 3);
  const dim = {};
  DIMS.forEach(function (k) { dim[k] = new Map(); });
  const add = function (k, key, p, v, qq, m) {
    let a = dim[k].get(key);
    if (!a) { a = new Float64Array(P * 3); dim[k].set(key, a); }
    a[p * 3] += v; a[p * 3 + 1] += qq; a[p * 3 + 2] += m;
  };
  const reasons = new Map();
  const teamEntSeen = new Map(), usrSeen = new Map(), qcuEnt = new Map();

  chunks.forEach(function (c) {
    if (!c.f) return;
    const f = c.f;
    for (let i = 0; i < f.n; i++) {
      const dd = f.d[i] - minDay;
      if (dd < 0 || dd >= span) continue;
      const p = pidx[dd];
      if (p < 0) continue;
      if (flt.ent && !flt.ent.has(f.ent[i])) continue;
      if (flt.team && !flt.team.has(f.team[i])) continue;
      if (flt.usr && !flt.usr.has(f.usr[i])) continue;
      if (flt.qcu && !flt.qcu.has(f.qcu[i])) continue;
      if (flt.cat && !flt.cat.has(f.cat[i])) continue;
      if (flt.vt && !flt.vt.has(f.vt[i])) continue;
      if (flt.hero >= 0 && f.hero[i] !== flt.hero) continue;
      const v = f.v[i], qq = f.q[i], m = f.m[i];
      trend[p * 3] += v; trend[p * 3 + 1] += qq; trend[p * 3 + 2] += m;
      add('ent', f.ent[i], p, v, qq, m);
      add('team', f.team[i], p, v, qq, m);
      add('usr', f.usr[i], p, v, qq, m);
      add('qcu', f.qcu[i], p, v, qq, m);
      add('hero', f.hero[i], p, v, qq, m);
      add('cat', f.cat[i], p, v, qq, m);
      add('vt', f.vt[i], p, v, qq, m);
      if (!teamEntSeen.has(f.team[i])) teamEntSeen.set(f.team[i], f.ent[i]);
      if (!usrSeen.has(f.usr[i])) usrSeen.set(f.usr[i], [f.ent[i], f.team[i]]);
      if (!qcuEnt.has(f.qcu[i])) qcuEnt.set(f.qcu[i], 1);
    }
    if (flt.usr || flt.qcu) return;  // reasons have no user columns
    const r = c.r;
    for (let i = 0; i < r.n; i++) {
      const dd = r.d[i] - minDay;
      if (dd < 0 || dd >= span) continue;
      const p = pidx[dd];
      if (p < 0) continue;
      if (flt.ent && !flt.ent.has(r.ent[i])) continue;
      if (flt.team && !flt.team.has(r.team[i])) continue;
      if (flt.cat && !flt.cat.has(r.cat[i])) continue;
      if (flt.vt && !flt.vt.has(r.vt[i])) continue;
      if (flt.hero >= 0 && r.hero[i] !== flt.hero) continue;
      const key = r.act[i] * 1e7 + r.reason[i];
      let a = reasons.get(key);
      if (!a) { a = new Float64Array(P); reasons.set(key, a); }
      a[p] += r.c[i];
    }
  });

  const entName = function (id) { return names.ent.get(id) || ''; };
  const toRows = function (k) {
    const out = [];
    dim[k].forEach(function (a, key) {
      let id, name, sub = '';
      if (k === 'hero') { id = String(key); name = key ? 'Hero angle (frame 1)' : 'Other angles'; }
      else {
        id = words[key];
        if (k === 'ent') name = entName(id) || id || '(none)';
        else if (k === 'team') { name = names.team.get(id) || id || '(no team)'; sub = entName(words[teamEntSeen.get(key)]) || words[teamEntSeen.get(key)] || ''; }
        else if (k === 'usr') { name = names.user.get(id) || id || '(unknown)'; const s = usrSeen.get(key); sub = s ? (entName(words[s[0]]) || words[s[0]]) + (names.team.get(words[s[1]]) ? ' · ' + names.team.get(words[s[1]]) : '') : ''; }
        else if (k === 'qcu') name = names.user.get(id) || id || '(unknown)';
        else name = id || '(none)';
      }
      out.push({ id: id, name: name, sub: sub, p: Array.from(a) });
    });
    return out;
  };
  const dims = {};
  DIMS.forEach(function (k) { dims[k] = toRows(k); });
  const rs = [];
  reasons.forEach(function (a, key) { rs.push({ act: key >= 1e7 ? 'manual' : 'qc', reason: words[key % 1e7], p: Array.from(a) }); });

  return {
    grain: grain,
    periods: periods.map(function (p) { return { key: p.key, label: p.label, from: dayStr(p.from), to: dayStr(p.to), partial: !!p.partial }; }),
    trend: Array.from(trend),
    dims: dims,
    reasons: rs,
    reasonsHidden: !!(flt.usr || flt.qcu),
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
    oldestAt: ats.length ? new Date(Math.min.apply(null, ats)).toISOString() : null,
    lastError: lastError
  };
}

// Filter option lists (whole window, unfiltered).
function options() {
  const ent = new Map(), cat = new Map(), vt = new Map();
  chunks.forEach(function (c) {
    if (!c.f) return;
    for (let i = 0; i < c.f.n; i++) {
      ent.set(c.f.ent[i], (ent.get(c.f.ent[i]) || 0) + c.f.v[i]);
      cat.set(c.f.cat[i], (cat.get(c.f.cat[i]) || 0) + c.f.v[i]);
      vt.set(c.f.vt[i], (vt.get(c.f.vt[i]) || 0) + c.f.v[i]);
    }
  });
  const list = function (m, nm) {
    return Array.from(m.entries()).filter(function (e) { return e[0] !== 0; }).sort(function (a, b) { return b[1] - a[1]; })
      .map(function (e) { const id = words[e[0]]; return { id: id, name: nm ? (nm(id) || id) : (id || '(none)'), n: e[1] }; });
  };
  return { ent: list(ent, function (id) { return names.ent.get(id); }), cat: list(cat), vt: list(vt) };
}

function matches(p) {
  return typeof p === 'string' && (p === BASE || p.indexOf(BASE + '/') === 0);
}

// Mount after the per-page gate (pageForPath maps BASE to 'main', so the main dashboard's list applies).
function mount(app, config, deps) {
  const live = deps.live;
  app.get([BASE, BASE + '/'], function (req, res) {
    res.set('Cache-Control', 'no-cache').sendFile(PAGE);
  });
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
  app.get(BASE + '/api/status', function (req, res) {
    res.set('Cache-Control', 'no-store').json(status());
  });
}

module.exports = { BASE, matches, mount, _test: { aggregate, decode, chunks, periodsFor, weekKeys, code, names, options, runChunk, ensureFresh } };
