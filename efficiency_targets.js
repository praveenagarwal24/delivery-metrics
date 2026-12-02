/* efficiency_targets.js — the targets behind the 5 Efficiency cards (QC 6480, Editor 6457, Data Annotation & Autopix
 * 6450, Video QC 6454, 360 QC NK 9258), kept in one place so the Efficiency dashboard, the Production Dashboard replica
 * and the Metabase cards always use the same numbers (user, 2026-11-28: "dashboard box is master", targets change
 * with scope of work / AI accuracy, each change effective from a chosen date).
 *
 * The card SQL lives as templates in sql/efficiency/metabase/<card>.sql (Metabase form, {{filters}} kept) and
 * sql/efficiency/<file>.sql (dashboard form, from tools/build_efficiency_sql.py). Every target number in them is a slot:
 *   @@N|key|dateExpr|fmt@@                      one number
 *   @@E|key|nameExpr|dateExpr|fmt|indent@@      the whole multiIf( enterprise = 'X', 480 / n, ..., 480 / default )
 * dateExpr = the row's IST time in that query; fmt = how the number is written (dot -> 200.  2 -> 400.00  1 -> 770.0
 * raw -> 1.74). A key with several values renders as multiIf(toDate(dateExpr) >= toDate('from'), v, ..., oldest).
 *
 * Values: RDS table throughput.efficiency_targets (Throughput's writable login), one row per change, never updated in
 * place: (key, scope = enterprise name or '', value, effective_from). value NULL on an enterprise row = "no own target
 * from this date" (falls back to the default). First start seeds today's Metabase values effective 2000-01-01, so
 * nothing changes until an admin enters a new target.
 */
'use strict';
const crypto = require('crypto');

const EPOCH = '2000-01-01';

// ---- catalog: what the admin page shows, in card order ----
const DA_RULES = [
  ['r01', 'Spyne-* · Mask Creation · Remove-BG', 400],
  ['r02', 'Spyne-* · QC · Video 360', 400],
  ['r03', 'Spyne-* · Mask Creation · logo/sticker', 400],
  ['r04', 'Spyne-* · logo/sticker (any task)', 600],
  ['r05', 'Spyne-* · mask correction (any task)', 600],
  ['r06', '3Sixty · QC', 500],
  ['r07', '3Sixty · Editing · Manual', 140],
  ['r08', '3Sixty · Editing · AI', 170],
  ['r09', '3Sixty · Editing · Re-work (Manual)', 190],
  ['r10', '3Sixty · Editing · Re-work (AI)', 320],
  ['r11', 'Spyne-Automobile · QC · Video_Manual', 4],
  ['r12', 'Spyne-Automobile · QC · Video_Studio', 12],
  ['r13', 'Spyne-Automobile · Video & Motion Graph · Video_Manual', 4],
  ['r14', 'Spyne-Automobile · Video & Motion Graph · Video_Studio', 12],
  ['r15', 'Spyne-Automobile · Re-QC · Video_Studio', 30],
  ['r16', 'Spyne-Automobile · QC · 360', 450],
  ['r17', 'Spyne-Automobile · QC · 360(8 to 8)', 450],
  ['r18', 'Spyne-Automobile · QC · 360(8 to 8) manual', 450],
  ['r19', 'Spyne-* · Editing · Remove-BG', 400],
];
// Editor 6457, enterprise Data Annotation (28733e36c): the image's team (ai_image.team_id, column da_team in the card)
// decides its target, ahead of the enterprise rows (user, 2026-12-03). Names from eventila.enterprise_team_details.
const DA_ENT_ID = '28733e36c';
const DA_TEAMS = [
  ['a25072a1-5', 'bikes', 90], ['4011e49d-d', 'Side_mirror_Ext', 1000], ['ce83c063-4', 'side_mirror', 1000],
  ['52a6ca2c-4', 'removeBG', 350], ['5eb3bc17-2', 'eight2eight', 400], ['ca68afb9-b', 'screen_rec', 400],
  ['e1150876-d', 'maskcorrection_ext', 500], ['9e7d8dc0-b', '360_RemoveBG', 400], ['60951f88-8', 'convertible_mask', 350],
];
const TEAM_NAMES = {}; DA_TEAMS.forEach(function (t) { TEAM_NAMES[t[0]] = t[1]; });
const CATALOG = [
  { card: 6480, title: 'QC Efficiency', slots: [
    { key: 'qc.ent', type: 'ent', label: 'Images per 8 h, by enterprise', unit: 'images / 8 h', default: 'qc.default' },
    { key: 'qc.default', label: 'Images per 8 h, every other enterprise', unit: 'images / 8 h' },
    { key: 'qc.tool_min', label: 'Minutes credited per QC-tool edit', unit: 'min' } ] },
  { card: 6457, title: 'Editor Efficiency', slots: [
    { key: 'editor.da_team', type: 'team', label: 'Data Annotation images per 8 h, by the image\'s team', unit: 'images / 8 h',
      names: TEAM_NAMES, note: 'Only images of enterprise Data Annotation (' + DA_ENT_ID + '). A team without its own target uses the Data Annotation enterprise target.' },
    { key: 'editor.ent', type: 'ent', label: 'Images per 8 h, by enterprise', unit: 'images / 8 h', default: 'editor.default', pre: { key: 'editor.da_team', expr: 'da_team' } },
    { key: 'editor.default', label: 'Images per 8 h, every other enterprise', unit: 'images / 8 h' },
    { key: 'editor.bonus.360', label: 'Bonus minutes per re-edit: 360int', unit: 'min' },
    { key: 'editor.bonus.uvrbg', label: 'Bonus minutes per re-edit: Unsupported Vehicle-RBG', unit: 'min' },
    { key: 'editor.bonus.opendoor', label: 'Bonus minutes per re-edit: Open-Door Exterior', unit: 'min' },
    { key: 'editor.bonus.bike', label: 'Bonus minutes per re-edit: Bike_RemoveBG', unit: 'min' } ] },
  { card: 6450, title: 'Data Annotation & Autopix', slots: DA_RULES.map(function (r) {
      return { key: 'da.' + r[0], label: r[1], unit: 'images / 8 h' }; }).concat([
    { key: 'da.default', label: 'Every other job', unit: 'images / 8 h' } ]) },
  { card: 6454, title: 'Video QC Efficiency', slots: [
    { key: 'video.qc_min', label: 'Minutes credited per video QC', unit: 'min' },
    { key: 'video.reqc_min', label: 'Minutes credited per video re-QC', unit: 'min' } ] },
  { card: 9258, title: '360 QC Efficiency (NK)', slots: [
    { key: 'nk.qc_spins', label: 'Spins QC\'d per 8 h', unit: 'spins / 8 h' },
    { key: 'nk.edit_sec', label: 'Seconds credited per edited image', unit: 'sec' },
    { key: 'nk.seq_sec', label: 'Seconds credited per sequencing-tool image', unit: 'sec' },
    { key: 'nk.place_sec', label: 'Seconds credited per placement correction', unit: 'sec' } ] },
];
const SLOTS = {};
CATALOG.forEach(function (c) { c.slots.forEach(function (s) { SLOTS[s.key] = Object.assign({ card: c.card }, s); }); });

// Today's Metabase values (cards read 2026-11-28). Enterprise lists keep this order on the page and in the SQL.
const SEED = [
  ['qc.ent', 'myntra', 6150], ['qc.ent', 'IM Marketplace GmbH', 7500], ['qc.ent', 'big motor world', 7500],
  ['qc.default', '', 7500], ['qc.tool_min', '', 0.33],
  ['editor.ent', 'myntra', 2500], ['editor.ent', 'Goodhue Boat Company', 85], ['editor.ent', 'Data Annotation', 200],
  ['editor.ent', 'Slattery Auctions', 220], ['editor.default', '', 380],
  ['editor.bonus.360', '', 1.74], ['editor.bonus.uvrbg', '', 1.74], ['editor.bonus.opendoor', '', 1.74], ['editor.bonus.bike', '', 1.74],
].concat(DA_RULES.map(function (r) { return ['da.' + r[0], '', r[2]]; })).concat([
  ['da.default', '', 7000],
  ['video.qc_min', '', 4.29], ['video.reqc_min', '', 1.71],
  ['nk.qc_spins', '', 770], ['nk.edit_sec', '', 20], ['nk.seq_sec', '', 3], ['nk.place_sec', '', 8],
]);
// Later changes made in code (card logic changed), added once on top of the seed: [key, scope, value, effective_from].
// A migration runs when no row with its `when` key exists yet.
const MIGRATIONS = [
  { when: 'editor.da_team', note: 'Card 6457 change by Ranbir, 3 Dec 2026: Data Annotation target by team', rows:
    DA_TEAMS.map(function (t) { return ['editor.da_team', t[0], t[2], '2026-12-03']; })
      .concat([['editor.ent', 'Data Annotation', 400, '2026-12-03']]) },
];
// withMigrations = false: only the 28 Nov Metabase values (tools/check_efficiency_templates.js compares those with the snapshot)
function seedRows(withMigrations) {
  const out = SEED.map(function (s, i) { return { id: i + 1, key: s[0], scope: s[1], value: s[2], effective_from: EPOCH, set_by: 'seed', set_at: null, note: 'Metabase value on 28 Nov 2026' }; });
  if (withMigrations !== false) MIGRATIONS.forEach(function (m) { m.rows.forEach(function (r) {
    out.push({ id: out.length + 1, key: r[0], scope: r[1], value: r[2], effective_from: r[3], set_by: 'seed', set_at: null, note: m.note });
  }); });
  return out;
}

// ---- rendering ----
function num(v, fmt) {
  const n = Number(v);
  if (fmt === 'dot') return String(n) + (Number.isInteger(n) ? '.' : '');   // 200 -> '200.'  (float division, as in the cards)
  if (fmt === '2') return n.toFixed(2);
  if (fmt === '1') return n.toFixed(1);
  return String(n);
}
function sqlStr(s) { return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }
function dayCond(dateExpr, from) { return 'toDate(' + dateExpr + ') >= toDate(' + sqlStr(from) + ')'; }
// rows -> { key: { scope: [{ v, from, id }] newest first } }, keeping the first-seen order of scopes
function index(rows) {
  const idx = {};
  rows.slice().sort(function (a, b) { return (a.id || 0) - (b.id || 0); }).forEach(function (r) {
    const k = idx[r.key] = idx[r.key] || { order: [], by: {} };
    if (!k.by[r.scope]) { k.by[r.scope] = []; k.order.push(r.scope); }
    k.by[r.scope].push({ v: r.value == null ? null : Number(r.value), from: String(r.effective_from).slice(0, 10), id: r.id });
  });
  Object.keys(idx).forEach(function (k) {
    Object.keys(idx[k].by).forEach(function (s) {   // newest effective date first; same date -> latest entry wins
      const list = idx[k].by[s].sort(function (a, b) { return a.from < b.from ? 1 : a.from > b.from ? -1 : (b.id || 0) - (a.id || 0); });
      const seen = {}; idx[k].by[s] = list.filter(function (e) { if (seen[e.from]) return false; seen[e.from] = 1; return true; });
    });
  });
  return idx;
}
function valueExpr(list, dateExpr, fmt, missing) {   // list newest first
  if (!list || !list.length) { if (missing) return missing; throw new Error('no value'); }
  if (list.length === 1) return list[0].v == null ? missing : num(list[0].v, fmt);
  const parts = [];
  for (let i = 0; i < list.length - 1; i++) parts.push(dayCond(dateExpr, list[i].from), list[i].v == null ? missing : num(list[i].v, fmt));
  const last = list[list.length - 1];
  parts.push(last.v == null ? missing : num(last.v, fmt));
  return 'multiIf(' + parts.join(', ') + ')';
}
function render(template, rows) {
  const idx = index(rows);
  const plain = function (key, dateExpr, fmt) {
    const k = idx[key];
    if (!k || !k.by['']) throw new Error('no target for ' + key);
    return valueExpr(k.by[''], dateExpr, fmt);
  };
  return template.replace(/@@([NE])\|([^@]*?)@@/g, function (m, kind, body) {
    const p = body.split('|');
    if (kind === 'N') return plain(p[0], p[1], p[2]);
    const key = p[0], nameExpr = p[1], dateExpr = p[2], fmt = p[3], ind = ' '.repeat(Number(p[4]) || 12), close = ' '.repeat(Math.max(0, (Number(p[4]) || 12) - 4));
    const slot = SLOTS[key]; if (!slot) throw new Error('unknown slot ' + key);
    const def = '480 / ' + plain(slot.default, dateExpr, fmt);
    const lines = [];
    if (slot.pre) {   // e.g. Data Annotation teams: checked first; each entry only for its own dates [from, next from)
      const pk = idx[slot.pre.key] || { order: [], by: {} };
      pk.order.forEach(function (scope) {
        const list = pk.by[scope];   // newest first
        list.forEach(function (e, i) {
          if (e.v == null) return;   // no own target from this date: the enterprise rows below apply
          let cond = slot.pre.expr + ' = ' + sqlStr(scope);
          if (e.from > EPOCH) cond += ' AND ' + dayCond(dateExpr, e.from);
          if (i > 0) cond += ' AND NOT ' + dayCond(dateExpr, list[i - 1].from);
          lines.push(ind + cond + ', 480 / ' + num(e.v, fmt) + ',');
        });
      });
    }
    const k = idx[key] || { order: [], by: {} };
    k.order.forEach(function (scope) {
      const list = k.by[scope];
      list.forEach(function (e, i) {
        const older = i === list.length - 1;
        if (e.v == null && older) return;                        // oldest entry "no own target" = nothing to say
        const cond = nameExpr + ' = ' + sqlStr(scope) + (older && e.from <= EPOCH ? '' : ' AND ' + dayCond(dateExpr, e.from));
        lines.push(ind + cond + ', ' + (e.v == null ? def : '480 / ' + num(e.v, fmt)) + ',');
      });
    });
    return 'multiIf(\n' + lines.join('\n') + (lines.length ? '\n' : '') + ind + def + '\n' + close + ')';
  });
}
function hash(s) { return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16); }
function versionOf(rows) { return hash(JSON.stringify(rows.map(function (r) { return [r.id, r.key, r.scope, r.value, String(r.effective_from).slice(0, 10)]; }))); }

// ---- store (RDS) ----
let pool = null, storeErr = null, cached = null, cachedAt = 0;
function pg(config) {
  if (pool !== null) return pool;
  const host = config.THROUGHPUT_PG_HOST || config.PG_HOST || config.PGHOST || config.DB_HOST;
  if (!host || !config.THROUGHPUT_PG_USER) { pool = false; storeErr = 'THROUGHPUT_PG_USER not set'; return pool; }
  const Pool = require('pg').Pool;
  pool = new Pool({ host: host, port: Number(config.THROUGHPUT_PG_PORT || config.PG_PORT || config.PGPORT || config.DB_PORT || 5432),
    database: config.THROUGHPUT_PG_DATABASE || config.PG_DATABASE || config.PGDATABASE || config.DB_NAME || 'delivery',
    user: config.THROUGHPUT_PG_USER, password: config.THROUGHPUT_PG_PASSWORD,
    ssl: String(config.PG_SSL) === 'false' ? false : { rejectUnauthorized: false }, max: 2, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
  pool.on('error', function () {});
  return pool;
}
const TBL = 'throughput.efficiency_targets';
async function ensure(p) {
  await p.query('CREATE TABLE IF NOT EXISTS ' + TBL + ' (id bigserial PRIMARY KEY, key text NOT NULL, scope text NOT NULL DEFAULT \'\', ' +
    'value double precision, effective_from date NOT NULL, set_by text NOT NULL, set_at timestamptz NOT NULL DEFAULT now(), note text)');
  const n = await p.query('SELECT count(*)::int AS n FROM ' + TBL);
  if (!n.rows[0].n) {
    for (const s of SEED) await p.query('INSERT INTO ' + TBL + ' (key, scope, value, effective_from, set_by, note) VALUES ($1,$2,$3,$4,$5,$6)', [s[0], s[1], s[2], EPOCH, 'seed', 'Metabase value on 28 Nov 2026']);
    console.log('[efficiency-targets] seeded ' + SEED.length + ' targets from the Metabase cards');
  }
  for (const m of MIGRATIONS) {   // one transaction + lock, so two tasks starting together add it once
    const c = await p.connect();
    try {
      await c.query('BEGIN');
      await c.query('LOCK TABLE ' + TBL + ' IN SHARE ROW EXCLUSIVE MODE');
      const have = await c.query('SELECT 1 FROM ' + TBL + ' WHERE key = $1 LIMIT 1', [m.when]);
      if (!have.rows.length) {
        for (const r of m.rows) await c.query('INSERT INTO ' + TBL + ' (key, scope, value, effective_from, set_by, note) VALUES ($1,$2,$3,$4,$5,$6)', [r[0], r[1], r[2], r[3], 'seed', m.note]);
        console.log('[efficiency-targets] added ' + m.rows.length + ' targets: ' + m.note);
      }
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(function () {}); throw e; }
    finally { c.release(); }
  }
}
let ensured = null;
// All rows, cached 30 s. Without a database the seed is used (read-only), so the dashboard keeps working.
async function load(config, fresh) {
  if (!fresh && cached && Date.now() - cachedAt < 30000) return cached;
  const p = pg(config);
  if (!p) { cached = { rows: seedRows(), stored: false, error: storeErr }; cachedAt = Date.now(); return cached; }
  try {
    if (!ensured) ensured = ensure(p).catch(function (e) { ensured = null; throw e; });
    await ensured;
    const r = await p.query('SELECT id, key, scope, value, to_char(effective_from, \'YYYY-MM-DD\') AS effective_from, set_by, set_at, note FROM ' + TBL + ' ORDER BY id');
    cached = { rows: r.rows.map(function (x) { return Object.assign(x, { id: Number(x.id), value: x.value == null ? null : Number(x.value) }); }), stored: true, error: null };
  } catch (e) {
    console.error('[efficiency-targets] read failed:', e.message);
    if (!cached || !cached.stored) cached = { rows: seedRows(), stored: false, error: e.message };
  }
  cachedAt = Date.now();
  return cached;
}
function current() { return (cached && cached.rows) || seedRows(); }   // sync access for production.js (last loaded copy)
async function add(config, row, email) {
  const slot = SLOTS[row.key];
  if (!slot) throw Object.assign(new Error('Unknown target.'), { status: 400 });
  const scope = slot.type ? String(row.scope || '').trim() : '';
  if (slot.type === 'ent' && !scope) throw Object.assign(new Error('Enter the enterprise name exactly as in the data.'), { status: 400 });
  if (slot.type === 'team' && !/^[A-Za-z0-9-]{4,40}$/.test(scope)) throw Object.assign(new Error('Enter the team ID exactly as in the data (e.g. a25072a1-5).'), { status: 400 });
  if (scope.length > 200) throw Object.assign(new Error('Enterprise name too long.'), { status: 400 });
  let value = row.value === '' || row.value == null ? null : Number(row.value);
  if (value != null && !(isFinite(value) && value > 0 && value < 1e7)) throw Object.assign(new Error('Enter a number above 0.'), { status: 400 });
  if (value == null && !slot.type) throw Object.assign(new Error('Enter a number.'), { status: 400 });
  const from = String(row.effective_from || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || from < EPOCH) throw Object.assign(new Error('Pick the date the target applies from.'), { status: 400 });
  const p = pg(config);
  if (!p) throw Object.assign(new Error('Targets can\'t be saved: ' + storeErr), { status: 503 });
  await load(config, true);
  const r = await p.query('INSERT INTO ' + TBL + ' (key, scope, value, effective_from, set_by, note) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [row.key, scope, value, from, String(email).toLowerCase(), String(row.note || '').slice(0, 300) || null]);
  console.log('[efficiency-targets] ' + email + ' set ' + row.key + (scope ? ' [' + scope + ']' : '') + ' = ' + value + ' from ' + from);
  await load(config, true);
  return Number(r.rows[0].id);
}
// Undo a mistaken entry (not the seed): admins only, removes that one row.
async function remove(config, id, email) {
  const p = pg(config);
  if (!p) throw Object.assign(new Error('Targets can\'t be changed: ' + storeErr), { status: 503 });
  const r = await p.query('DELETE FROM ' + TBL + ' WHERE id = $1 AND set_by <> \'seed\' RETURNING key, scope, value', [Number(id)]);
  if (!r.rows.length) throw Object.assign(new Error('Only entries made on this page can be removed.'), { status: 400 });
  console.log('[efficiency-targets] ' + email + ' removed entry ' + id + ' (' + r.rows[0].key + ' ' + r.rows[0].scope + ' = ' + r.rows[0].value + ')');
  await load(config, true);
}

module.exports = { CATALOG, SLOTS, SEED, EPOCH, seedRows, render, hash, versionOf, load, current, add, remove };
