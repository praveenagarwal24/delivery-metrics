/* production.js — /production-dashboard: a replica of Metabase dashboard 1093 ("Production Dashboard").
 *
 * Layout, card SQL, filter wiring and chart settings are a snapshot in sql/production/cards.json
 * (tools/build_production_cards.py). The SQL never leaves the server: the page asks for a
 * dashcard's result by id with the filter values, and this module fills the {{tags}} the way
 * Metabase does (field filters -> fully-qualified column conditions, [[optional]] blocks) and runs
 * it read-only on ClickHouse (live.runClickHouse, the container's CLICKHOUSE_* login).
 *
 * Refresh is manual: a result is cached (per dashcard + filter values) until someone presses
 * Refresh on the page (?refresh=1). At most 3 queries run on ClickHouse at once; identical
 * concurrent requests share one run. Like Metabase dashboards, results are cut at 2000 rows
 * (CSV export of the full result: ?format=csv).
 *
 * Access: page 'production' in server.js — public/access-production.json plus users approved at
 * runtime through the request -> approve flow (RDS vinassign.page_access_requests); only the
 * addresses in public/access-production-admin.json may approve, deny, grant or revoke.
 */
const fs = require('fs');
const path = require('path');

const BASE = '/production-dashboard';
const PAGE = 'production';
const ROW_CAP = 2000;
const CSV_CAP = 200000;
const MAX_PARALLEL = 3;
const targets = require('./efficiency_targets');
const TARGET_TPL = {};
targets.CATALOG.forEach(function (c) {
  const f = path.join(__dirname, 'sql', 'efficiency', 'metabase', c.card + '.sql');
  if (fs.existsSync(f)) TARGET_TPL[c.card] = fs.readFileSync(f, 'utf8');
});

let DASH = null;
function dash() {
  if (!DASH) {
    DASH = JSON.parse(fs.readFileSync(path.join(__dirname, 'sql', 'production', 'cards.json'), 'utf8'));
    // sql/production/optimized.json: { cardId: { sql, proof } } — query-doctor rewrites proven to
    // return exactly the same rows as the Metabase SQL. Kept apart from cards.json so a re-snapshot
    // doesn't wipe them; {{tags}} / [[optional]] blocks in them work the same way.
    const op = path.join(__dirname, 'sql', 'production', 'optimized.json');
    if (fs.existsSync(op)) {
      const o = JSON.parse(fs.readFileSync(op, 'utf8'));
      Object.keys(o).forEach(function (id) {
        const c = DASH.cards[id];
        if (!c || !o[id] || !o[id].sql) return;
        // proven against this exact Metabase SQL only: if a re-snapshot changed the card, run the new Metabase SQL
        if (o[id].metabase_sql_md5 && o[id].metabase_sql_md5 !== require('crypto').createHash('md5').update(c.sql).digest('hex')) {
          console.warn('[production] card ' + id + ' changed in Metabase; optimized SQL ignored until re-proven');
          return;
        }
        c.sql_metabase = c.sql; c.sql = o[id].sql; c.optimized = true;
        // tag_cols: a field filter's column under the name the rewrite gives it (e.g. a subquery alias)
        Object.keys(o[id].tag_cols || {}).forEach(function (t) { if (c.tags && c.tags[t]) c.tags[t] = Object.assign({}, c.tags[t], { col: o[id].tag_cols[t] }); });
      });
    }
  }
  return DASH;
}

/* ---------- filter -> SQL (mirrors Metabase's ClickHouse compiler) ---------- */

function sqlStr(v) { return "'" + String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }
function isDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s); }
function nextDay(s) { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); }
function ts(s) { return '`parseDateTimeBestEffort`(' + sqlStr(s + ' 00:00:00.000') + ", 'UTC')"; }

// One tag's condition, or null when it has no value (-> 1 = 1 / optional block dropped).
function tagCondition(tag, paramType, value) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return null;
  const col = tag.col;
  const type = paramType || tag.widget || '';
  if (type.indexOf('date/') === 0) {
    const v = String(value);
    let a = '', b = '';
    if (v.indexOf('~') >= 0) { a = v.split('~')[0]; b = v.split('~')[1]; } else { a = v; b = v; }
    const parts = [];
    if (a) { if (!isDate(a)) throw new Error('bad date ' + a); parts.push(col + ' >= ' + ts(a)); }
    if (b) { if (!isDate(b)) throw new Error('bad date ' + b); parts.push(col + ' < ' + ts(nextDay(b))); }
    return parts.length ? parts.join(' AND ') : null;
  }
  const vals = (Array.isArray(value) ? value : [value]).map(String).filter(function (s) { return s !== ''; });
  if (!vals.length) return null;
  if (type === 'string/contains') {
    const fn = tag.options && tag.options['case-sensitive'] === false ? 'positionCaseInsensitiveUTF8' : 'positionUTF8';
    return '(' + vals.map(function (s) { return '(`' + fn + '`(' + col + ', ' + sqlStr(s) + ') > 0)'; }).join(' OR ') + ')';
  }
  if (vals.length === 1) return col + ' = ' + sqlStr(vals[0]);
  return col + ' IN (' + vals.map(sqlStr).join(', ') + ')';
}

// Fill a dashcard's SQL. values = { dashboardParamId: value }.
function buildSql(dc, values) {
  const d = dash();
  const card = d.cards[String(dc.card_id)];
  const ptypes = {}; const pdefault = {};
  d.params.forEach(function (p) { ptypes[p.id] = p.type; pdefault[p.id] = p.default; });
  const cond = {};
  Object.keys(card.tags || {}).forEach(function (name) {
    const tag = card.tags[name];
    const pid = dc.params && dc.params[name];
    let v = null, ptype = null;
    if (pid) {
      ptype = ptypes[pid];
      v = values && Object.prototype.hasOwnProperty.call(values, pid) ? values[pid] : null;
      if ((v == null || v === '' || (Array.isArray(v) && !v.length)) && pdefault[pid] != null) v = pdefault[pid];
    } else if (tag.default != null) {
      v = tag.default;
    }
    cond[name] = tag.type === 'dimension' ? tagCondition(tag, ptype, v) : (v == null ? null : sqlStr(v));
  });
  // The 5 Efficiency cards' target numbers come from the admin targets (efficiency_targets.js), like the Efficiency page.
  let sql = TARGET_TPL[dc.card_id] ? targets.render(TARGET_TPL[dc.card_id], targets.current()) : card.sql;
  // [[ ... ]] optional blocks: kept only when every tag inside has a value.
  sql = sql.replace(/\[\[([\s\S]*?)\]\]/g, function (_, inner) {
    const names = []; inner.replace(/\{\{\s*([^}]+?)\s*\}\}/g, function (m, n) { names.push(n); return m; });
    return names.every(function (n) { return cond[n] != null; }) ? inner : '';
  });
  sql = sql.replace(/\{\{\s*([^}]+?)\s*\}\}/g, function (_, n) { return cond[n] != null ? cond[n] : '1 = 1'; });
  return sql.replace(/;\s*$/, '');
}

/* ---------- running + cache ---------- */

const cache = new Map();     // key -> { at, ms, cols, rows, truncated, error }
const inflight = new Map();  // key -> Promise
let running = 0; const queue = [];
function slot() { return new Promise(function (res) { if (running < MAX_PARALLEL) { running++; res(); } else queue.push(res); }); }
function release() { const n = queue.shift(); if (n) n(); else running--; }

async function runSql(live, config, sql, cap) {
  await slot();
  try {
    const j = await live.runClickHouse(config,
      'SELECT * FROM (\n' + sql + '\n) LIMIT ' + (cap + 1) + '\nSETTINGS max_execution_time = 230, final = 1');
    return j;
  } finally { release(); }
}

function shape(card, j, cap) {
  const meta = j.meta || [];
  const named = (card.cols || []).length === meta.length ? card.cols : null;
  const cols = meta.map(function (m, i) {
    return { name: named ? named[i].name : m.name, label: named ? named[i].label : m.name, type: m.type };
  });
  const rows = j.data || [];
  return { cols: cols, rows: rows.slice(0, cap), truncated: rows.length > cap };
}

function cacheKey(dcId, values) { return dcId + '|' + JSON.stringify(values || {}) + '|' + targets.versionOf(targets.current()); }   // a target change = fresh results

// Only the filter values this dashcard actually uses go into the key (unfiltered cards share one entry).
function relevantValues(dc, values) {
  const out = {};
  Object.keys(dc.params || {}).forEach(function (t) { const pid = dc.params[t]; if (values && values[pid] != null) out[pid] = values[pid]; });
  return out;
}

async function cardResult(live, config, dc, values, refresh) {
  if (TARGET_TPL[dc.card_id]) await targets.load(config).catch(function () {});   // cached 30 s
  const v = relevantValues(dc, values);
  const key = cacheKey(dc.id, v);
  if (!refresh && cache.has(key)) return cache.get(key);
  if (inflight.has(key)) return inflight.get(key);
  const card = dash().cards[String(dc.card_id)];
  const p = (async function () {
    const t0 = Date.now();
    let out;
    try {
      const j = await runSql(live, config, buildSql(dc, v), ROW_CAP);
      out = shape(card, j, ROW_CAP);
    } catch (e) {
      out = { cols: [], rows: [], error: String(e && e.message || e).slice(0, 400) };
      console.warn('[production] card ' + dc.card_id + ' failed: ' + out.error);
    }
    out.at = new Date().toISOString(); out.ms = Date.now() - t0;
    cache.set(key, out);
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    return out;
  })();
  inflight.set(key, p);
  try { return await p; } finally { inflight.delete(key); }
}

function csvCell(v) {
  if (v == null) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/* ---------- routes ---------- */

// helpers = { live, isAdmin(email), access: { request, list, decide, grant }, refreshApproved() }
function mount(app, config, helpers) {
  targets.load(config).catch(function () {});   // so targets.current() has the saved targets, not only the seed
  const live = helpers.live;

  // This URL belongs to the Metabase 1093 replica. Served explicitly (before express.static), so no other
  // file under public/ (e.g. a public/production-dashboard/ folder) can ever take /production-dashboard over.
  const PAGE_FILE = path.join(__dirname, 'public', 'production-dashboard.html');
  app.get([BASE, BASE + '/', BASE + '/index.html', BASE + '.html'], function (req, res) {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(PAGE_FILE);
  });
  if (fs.existsSync(path.join(__dirname, 'public', 'production-dashboard'))) {
    console.warn('[production] public/production-dashboard/ exists but ' + BASE + ' is reserved for the Metabase 1093 replica; that folder is not served at this URL.');
  }

  function parseValues(req) {
    try { const v = JSON.parse(String(req.query.p || '{}')); return v && typeof v === 'object' ? v : {}; }
    catch (e) { return {}; }
  }
  function findDc(id) { return dash().dashcards.find(function (x) { return String(x.id) === String(id); }); }

  // Layout + chart settings (never the SQL).
  app.get(BASE + '/api/meta', function (req, res) {
    res.set('Cache-Control', 'no-store');
    const d = dash();
    const cards = {};
    Object.keys(d.cards).forEach(function (k) {
      const c = d.cards[k];
      cards[k] = { id: c.id, name: c.name, display: c.display, viz: c.viz, cols: c.cols };
    });
    res.json({
      name: d.name, tabs: d.tabs, params: d.params, cards: cards,
      dashcards: d.dashcards.map(function (x) { return { id: x.id, card_id: x.card_id, tab: x.tab, row: x.row, col: x.col, w: x.w, h: x.h, viz: x.viz, params: x.params }; }),
      user: req.session.user.email, isAdmin: helpers.isAdmin(req.session.user.email),
      configured: live.configured(config)
    });
  });

  app.get(BASE + '/api/card/:dc', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const dc = findDc(req.params.dc);
    if (!dc) return res.status(404).json({ error: 'no such card' });
    if (!live.configured(config)) return res.status(503).json({ error: 'ClickHouse not configured' });
    const values = parseValues(req);
    if (req.query.format === 'csv') {
      try {
        const card = dash().cards[String(dc.card_id)];
        const j = await runSql(live, config, buildSql(dc, relevantValues(dc, values)), CSV_CAP);
        const r = shape(card, j, CSV_CAP);
        const name = (card.name || 'card').replace(/[^\w.-]+/g, '_').slice(0, 80);
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', 'attachment; filename="' + name + '.csv"');
        res.send([r.cols.map(function (c) { return csvCell(c.label); }).join(',')]
          .concat(r.rows.map(function (row) { return row.map(csvCell).join(','); })).join('\n'));
      } catch (e) { res.status(500).json({ error: String(e && e.message || e).slice(0, 400) }); }
      return;
    }
    // ?cached=1 (tab switch / page open): never runs a query; returns the last result or notLoaded.
    if (req.query.cached === '1') {
      const key = cacheKey(dc.id, relevantValues(dc, values));
      if (cache.has(key)) return res.json(cache.get(key));
      if (inflight.has(key)) { try { return res.json(await inflight.get(key)); } catch (e) { /* fall through */ } }
      return res.json({ cols: [], rows: [], notLoaded: true });
    }
    try { res.json(await cardResult(live, config, dc, values, req.query.refresh === '1')); }
    catch (e) { res.status(500).json({ error: String(e && e.message || e).slice(0, 400) }); }
  });

  /* access: any signed-in user may ask (exempted from the page gate in server.js) */
  app.post(BASE + '/api/access-request', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    try { await helpers.access.request(PAGE, req.session.user.email, req.session.user.name || ''); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: (e && e.message) || 'request failed' }); }
  });

  /* access admin (approver only) */
  function adminOnly(req, res) {
    if (helpers.isAdmin(req.session.user.email)) return true;
    res.status(403).json({ error: 'Only the page owner can manage access.' });
    return false;
  }
  app.get(BASE + '/api/access', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!adminOnly(req, res)) return;
    try { res.json({ rows: await helpers.access.list(PAGE) }); }
    catch (e) { res.status(500).json({ error: (e && e.message) || 'list failed' }); }
  });
  app.post(BASE + '/api/access', require('express').json({ limit: '8kb' }), async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!adminOnly(req, res)) return;
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const decision = req.body && req.body.decision;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || ['approved', 'denied', 'revoked'].indexOf(decision) < 0) {
      return res.status(400).json({ error: 'bad params' });
    }
    try {
      await helpers.access.decide(PAGE, email, decision, req.session.user.email);
      await helpers.refreshApproved();
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: (e && e.message) || 'save failed' }); }
  });
}

module.exports = { BASE: BASE, PAGE: PAGE, mount: mount, buildSql: buildSql, dash: dash };
