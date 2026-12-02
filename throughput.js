'use strict';
/* throughput.js — /throughput: the production team's daily work log (replaces the Shift TLs' Google Sheet).
 *
 * One row per person per day. Days before settings.auto_from are the old Google Sheet rows, imported once
 * and kept exactly as they were (source 'sheet', read-only). From auto_from on, rows come from the roster:
 * TLs / managers make a roster for a date range (team -> shift time -> people, each with a Shift TL) and
 * close it; for every day in a closed roster each person's work is read for their shift time, from
 * buffer_before hours before it starts to buffer_after hours after it ends, filed under the day it starts.
 *
 * The work columns use the Efficiency tab of Metabase dashboard 1093 — the same card SQL as
 * /production-dashboard (sql/production/cards.json, + optimized.json while it still matches) — run
 * read-only on ClickHouse for that window:
 *   QC / Filteration  card 6480 Images              Autopix Editing   card 6450 image_count_done
 *   Auto/Ecom Editing card 6457 Images              360 QC / Editing  card 9258 QC_Done / edited_image_count
 *   Video             card 6454 qc_done             Bulk QC           question 13015 Assigned_Images (Efficiency_Minutes)
 *   Actual Working Mins = the sum of every card's target minutes
 * Work numbers are read update_before_end minutes before each shift ends, again 5 minutes after the window ends
 * (buffer_after hours after the shift), every 3 hours for the last 7 days' shifts that still have rows not approved,
 * and when someone presses Sync on the page (only the dates picked; it goes ahead of queued automatic reads). A row approved by a TL (or sent to L2) is not read again: it keeps what is in RDS.
 *
 * Edits and approval: before approval the person's TL and managers may change actual working minutes (kept
 * beside Metabase's number, which the sync never overwrites it with), extra minutes, OT minutes, status and remarks.
 * A TL's approval of a row whose remarks tag a manager (@name) or that has extra minutes goes to L2 (l2 = true): a
 * manager approves it. On a Week Off day with no OT typed in, all minutes worked count as OT. After approval / at L2 only managers/admin edit (the approval stays, the change is logged).
 * If Metabase's numbers change after approval the row goes back to pending, marked "changed".
 *
 * Rows for a closed roster's whole date range are written as soon as it closes (no numbers yet: synced_at is NULL
 * until the shift is read). Each row's Shift TL comes from the TL roster: the TL on duty when the person's shift
 * ends (on a handover, the TL whose duty ends then). The TL roster has a usual time per TL plus per-day corrections
 * (off, or other hours); it is live as soon as it is saved.
 * TL roster shape: slots [[start, end], ...] (a column per shift time), week { '1'..'7' (Mon..Sun): [tl per slot] },
 * overrides { date: { slots, tls } } for single days. Changes apply from today on; only managers/admin pick an
 * earlier date (back-dated changes). With no TL on duty, the TL set in the team roster is used.
 *
 * Managers/admin may edit everything: any row (also old sheet rows, which then follow the same minutes / status rules),
 * work counts (count_override, beside Metabase's), Shift TL, closed rosters and the TL roster. A change to a closed
 * roster or a TL's usual hours applies from a chosen date: the roster is split there, so earlier days keep the old one.
 *
 * Slack (throughput_slack.js, bot "Delivery Throughput", APP_SECRETS.THROUGHPUT_SLACK_BOT_TOKEN; Settings: off / test / on):
 * a DM when a remark tags a TL or manager; at shift start + 5 h each Keka (reporting) manager gets their people's
 * attendance changes to make in Keka; at shift end + 15 min each Shift TL gets their rows not approved yet, by date.
 *
 * Keka check: each row carries keka_code, the day's Keka status from public.keka_daily_status (loaded by the Keka
 * sync; read here with the shared read-only PG_* login, same as the Keka report page). The page groups the codes
 * (Present / Week-off / Holiday / Leave / Absent / Other) and flashes a status that does not match.
 *
 * Reporting manager: people.manager_email (seeded from ClickHouse eventila.user_hierarchy_details, corrected with
 * the Keka org chart; managers edit it on the Roster tab). A TL also sees the rows of their reportees and may fix them
 * before approval (approving stays with the day's Shift TL). Keka mismatches go to the reporting manager's bell, or
 * to the day's Shift TL when the person has no manager set.
 *
 * Storage: RDS schema `throughput` (THROUGHPUT_PG_* override the shared PG_* login, which is read-only).
 * Access: page 'throughput' in server.js asks allowed(). Admins come from APP_SECRETS.THROUGHPUT_ADMINS (comma list);
 * managers and TLs from RDS throughput.access, which the admin manages on the page (Settings → Access, picking people
 * from the roster's people list). No access list lives in the code or in public/.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const slack = require('./throughput_slack');

const BASE = '/throughput';
const STATUSES = ['Full Day', 'Half Day', 'Leave', 'Absent', 'Holiday', 'Week Off'];
const TEAMS = ['images', '360', 'autopix', 'video'];
const DEFAULT_SETTINGS = { buffer_before: 2, buffer_after: 2, full_from: 450, half_from: 240, day_mins: 480, ot_auto_above: 540, tl_undo_hours: 48, auto_from: '2026-11-23', update_before_end: 10, slack_mode: 'off', slack_test_email: '', slack_channel: '',
  // L2 rows with no manager tagged go to their team's owner (Settings → Team owners)
  team_owners: { images: 'ranbir.manoranjan@spyne.ai', autopix: 'ranbir.manoranjan@spyne.ai', '360': 'kishor@spyne.ai', video: 'nitin.kumar@spyne.ai' } };
const SHEET_CSV = 'https://docs.google.com/spreadsheets/d/1otnwkHFaCmQCh47jTWGISUpYQeHIbaI-dTpZJWrOL-Q/export?format=csv&gid=1309836775';
const TICK_MS = 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const IST_MS = 330 * 60 * 1000;

// Metabase card -> which columns feed which field. mins = the card's target minutes column.
const CARDS = [
  { id: '6480', email: 'QC', fields: { qc_images: 'Images' }, mins: 'Sum_Target', minsField: 'mins_qc' },
  { id: '6450', email: 'editor_name', fields: { autopix: 'image_count_done' }, mins: 'Duration', minsField: 'mins_autopix' },
  { id: '6457', email: 'Editor', fields: { auto_edit: 'Images' }, mins: 'Sum_Target', minsField: 'mins_edit' },
  { id: '9258', email: 'QC', fields: { qc360: 'QC_Done', edit360: 'edited_image_count' }, mins: 'Total_Target_Minutes', minsField: 'mins_360' },
  { id: '6454', email: 'qc', fields: { video: 'qc_done' }, mins: 'Sum_Target', minsField: 'mins_video' },
  { id: '13015', email: 'QC', fields: { bulk_qc: 'Assigned_Images' }, mins: 'Efficiency_Minutes', minsField: 'mins_bulk_qc' }
];
// Cards that are not on dashboard 1093 (so not in sql/production/cards.json): Metabase question 13015 "Bulk QC efficiency".
const EXTRA_CARDS = {
  '13015': { dateTag: 'closed_at', col: 'quality_check.bulk_qc_assignment.closed_at', sql: `SELECT
    CASE
        WHEN Closed_Date IS NULL THEN 'Total'
        ELSE toString(Closed_Date)
    END AS Closed_Date,
    user_id,
    QC,
    SUM(Assigned_Images) AS Assigned_Images,
    SUM(Efficiency_Minutes) AS Efficiency_Minutes
FROM
(
    SELECT
        toDate(bulk_qc_assignment.closed_at) AS Closed_Date,
        bulk_qc_assignment.assigned_to AS user_id,
        user_details.email_id AS QC,

        SUM(bulk_qc_assignment.assigned_images) AS Assigned_Images,

        (SUM(bulk_qc_assignment.assigned_images) * 0.32) / 60 AS Efficiency_Minutes

    FROM quality_check.bulk_qc_assignment
    LEFT JOIN eventila.user_details
        ON bulk_qc_assignment.assigned_to = user_details.user_id
    WHERE
        bulk_qc_assignment.status = 'SUCCESS'
        AND {{closed_at}}
        [[AND {{email_id}}]]
    GROUP BY
        Closed_Date,
        user_id,
        QC
) AS subquery
GROUP BY
    GROUPING SETS
    (
        (Closed_Date, user_id, QC),
        ()
    )
ORDER BY
    Closed_Date ASC NULLS LAST;` }
};
const COUNT_FIELDS = ['qc_images', 'autopix', 'auto_edit', 'qc360', 'edit360', 'video', 'bulk_qc'];
const SHEET_COUNTS = ['qc_images', 'autopix', 'auto_edit', 'qc360', 'edit360', 'video'];   // the old sheet's columns G..L
const MIN_FIELDS = ['mins_qc', 'mins_autopix', 'mins_edit', 'mins_360', 'mins_video', 'mins_bulk_qc'];
const METRICS = COUNT_FIELDS.concat(MIN_FIELDS, ['actual_mins']);

/* ---------- small helpers ---------- */

function r1(v) { return Math.round((Number(v) || 0) * 10) / 10; }
function addDays(date, n) { const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function todayIst() { return new Date(Date.now() + IST_MS).toISOString().slice(0, 10); }
function istClock() { return new Date(Date.now() + IST_MS).toISOString().slice(11, 16); }
function istMs(date, hours) { return Date.parse(date + 'T00:00:00Z') + hours * 3600000 - IST_MS; }   // IST wall clock -> UTC ms
function toH(t) { const p = String(t).split(':'); return Number(p[0]) + Number(p[1]) / 60; }
function t12(t) { const p = String(t).split(':'); const h = Number(p[0]); return ((h % 12) || 12) + ':' + p[1] + (h < 12 ? ' AM' : ' PM'); }
function dateList(from, to, max) { const out = []; for (let d = from; d <= to && out.length < max; d = addDays(d, 1)) out.push(d); return out; }

/* ---------- access ---------- */

// email -> role ('admin' | 'manager' | 'tl') and email -> name; rebuilt from secrets + RDS (refreshRoles).
let ROLES = new Map(), NAMES = new Map(), ADMINS = new Set(), MANAGERS = new Map();   // MANAGERS: emp_id -> reporting manager email
function setAdmins(config) {
  ADMINS = new Set(String(config.THROUGHPUT_ADMINS || '').split(',').map(function (x) { return x.trim().toLowerCase(); }).filter(function (x) { return x.indexOf('@') > 0; }));
  if (!ADMINS.size) console.warn('[throughput] THROUGHPUT_ADMINS is not set: no one can manage access');
  const m = new Map(); ADMINS.forEach(function (e) { m.set(e, 'admin'); }); ROLES = m;
}
async function refreshRoles(config) {
  const p = getPool(config); if (!p || !state.ready) return;
  const r = await p.query("SELECT a.email, a.role, COALESCE(a.name, pe.name) AS name FROM throughput.access a LEFT JOIN throughput.people pe ON lower(pe.email) = a.email WHERE a.active");
  const ppl = await p.query('SELECT lower(email) AS email, name FROM throughput.people');
  const m = new Map(), n = new Map();
  ppl.rows.forEach(function (x) { n.set(x.email, x.name); });
  r.rows.forEach(function (x) { m.set(x.email, x.role); if (x.name) n.set(x.email, x.name); });
  ADMINS.forEach(function (e) { m.set(e, 'admin'); });
  ROLES = m; NAMES = n;
  const mg = new Map();
  (await p.query('SELECT emp_id, lower(manager_email) AS m FROM throughput.people WHERE manager_email IS NOT NULL')).rows.forEach(function (x) { mg.set(x.emp_id, x.m); });
  MANAGERS = mg;
}
function allowed(email) { return ROLES.has(String(email || '').toLowerCase()); }
function emailOf(req) { return String((req.session && req.session.user && req.session.user.email) || '').toLowerCase(); }
function roleOf(req) { return ROLES.get(emailOf(req)) || null; }
const isMgr = function (role) { return role === 'admin' || role === 'manager'; };
// Who an L2 row waits for: the managers its remark tags (@first.last); else the person's reporting manager when that
// is a manager; else every manager (nobody in particular).
// @handles in a remark (first.last, lower case; a full stop after the name is not part of it)
function tagHandles(remarks) {
  const s = new Set();
  String(remarks || '').replace(/(^|[\s(,])@([A-Za-z][\w.-]*)/g, function (m, a, t) { s.add(t.replace(/\.+$/, '').toLowerCase()); return m; });
  return s;
}
// emails of the people on the page (TLs, managers, admin) a remark tags; managersOnly: managers / admin only
function taggedStaff(remarks, managersOnly) {
  const h = tagHandles(remarks);
  return Array.from(ROLES.entries()).filter(function (e) { return (!managersOnly || isMgr(e[1])) && h.has(e[0].split('@')[0]); }).map(function (e) { return e[0]; });
}
// Who an L2 row waits for: the managers its remarks tag, else its team's owner (settings.team_owners), else the
// person's reporting manager when that is a manager, else (null) every manager.
let TEAM_OWNERS = DEFAULT_SETTINGS.team_owners;   // refreshed by getSettings
function l2For(remarks, emp, team) {
  const mg = taggedStaff(remarks, true);
  if (mg.length) return mg;
  const own = String(TEAM_OWNERS[team] || '').toLowerCase();
  if (own && isMgr(ROLES.get(own))) return [own];
  const m = MANAGERS.get(emp);
  return m && isMgr(ROLES.get(m)) ? [m] : null;
}
function l2Mine(row, email) { if (!row.l2) return false; const to = l2For(row.remarks, row.emp_id, row.team); return !to || to.indexOf(email) >= 0; }

/* ---------- RDS ---------- */

let pool = null;
function getPool(config) {
  if (pool) return pool;
  const host = config.THROUGHPUT_PG_HOST || config.PG_HOST || config.PGHOST || config.DB_HOST;
  if (!host) return null;
  const own = !!config.THROUGHPUT_PG_USER;
  pool = new Pool({
    host: host,
    port: Number(config.THROUGHPUT_PG_PORT || config.PG_PORT || config.PGPORT || config.DB_PORT || 5432),
    database: config.THROUGHPUT_PG_DATABASE || config.PG_DATABASE || config.PGDATABASE || config.DB_NAME || 'delivery',
    user: own ? config.THROUGHPUT_PG_USER : (config.PG_USER || config.PGUSER || config.DB_USER),
    password: own ? config.THROUGHPUT_PG_PASSWORD : (config.PG_PASSWORD || config.PGPASSWORD || config.DB_PASSWORD),
    ssl: String(config.PG_SSL) === 'false' ? false : { rejectUnauthorized: false },
    max: 4, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000
  });
  pool.on('error', function (e) { console.warn('[throughput] pool error: ' + e.message); });
  return pool;
}

// Keka codes come from public.keka_daily_status through the shared read-only login (PG_*), like keka_report.js.
let kekaPool = null;
function getKekaPool(config) {
  if (kekaPool) return kekaPool;
  const host = config.PG_HOST || config.PGHOST || config.DB_HOST;
  if (!host) return null;
  kekaPool = new Pool({
    host: host, port: Number(config.PG_PORT || config.PGPORT || config.DB_PORT || 5432),
    database: config.PG_DATABASE || config.PGDATABASE || config.DB_NAME || 'delivery',
    user: config.PG_USER || config.PGUSER || config.DB_USER, password: config.PG_PASSWORD || config.PGPASSWORD || config.DB_PASSWORD,
    ssl: String(config.PG_SSL) === 'false' ? false : { rejectUnauthorized: false }, max: 2, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000
  });
  kekaPool.on('error', function (e) { console.warn('[throughput] keka pool error: ' + e.message); });
  return kekaPool;
}
const KEKA_GROUP = { P: 'present', 'P(MS)': 'present', 'P(NS)': 'present', 'A(R)': 'present', 'P(R)': 'present', WFH: 'present', OD: 'present', WOH: 'present',
  WO: 'weekoff', WOW: 'weekoff', H: 'holiday', 'H(R)': 'holiday',
  L: 'leave', SL: 'leave', PL: 'leave', UL: 'leave', FL: 'leave', SPL: 'leave', ML: 'leave', PT: 'leave', BL: 'leave', CL: 'leave', CO: 'leave', PTO: 'leave', 'CL:WFH': 'leave',
  A: 'absent', 'WFH:A': 'absent' };
const OUR_GROUP = { 'Full Day': 'present', 'Half Day': 'present', 'Leave': 'leave', 'Absent': 'absent', 'Week Off': 'weekoff', 'Holiday': 'holiday' };
function kekaMismatch(status, code) {
  const g = KEKA_GROUP[code];
  return !!(g && OUR_GROUP[status] && g !== OUR_GROUP[status]);
}
// { 'emp|date': code } for these rows; an empty map when the table can't be read (the check is then just not shown)
async function kekaCodes(config, from, to, emps) {
  const kp = getKekaPool(config);
  if (!kp || !emps.length) return {};
  try {
    const r = await kp.query('SELECT emp_no, status_date::text AS d, status FROM keka_daily_status WHERE status_date BETWEEN $1::date AND $2::date AND emp_no = ANY($3::text[])', [from, to, emps]);
    const m = {};
    r.rows.forEach(function (x) { if (x.status) m[x.emp_no + '|' + x.d] = String(x.status).trim(); });
    return m;
  } catch (e) { console.warn('[throughput] keka read failed: ' + e.message); return {}; }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS throughput.people (
  emp_id text PRIMARY KEY, name text NOT NULL, email text NOT NULL, default_tl text,
  updated_by text, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS throughput.settings (key text PRIMARY KEY, value jsonb NOT NULL,
  updated_by text, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS throughput.rosters (
  id serial PRIMARY KEY, from_date date NOT NULL, to_date date NOT NULL, status text NOT NULL DEFAULT 'draft',
  shifts jsonb NOT NULL DEFAULT '{}', team_ranges jsonb, people jsonb NOT NULL DEFAULT '[]',
  created_by text, created_at timestamptz NOT NULL DEFAULT now(), updated_by text, updated_at timestamptz NOT NULL DEFAULT now(),
  closed_by text, closed_at timestamptz);
CREATE TABLE IF NOT EXISTS throughput.tl_rosters (
  id serial PRIMARY KEY, from_date date NOT NULL, to_date date NOT NULL,
  base jsonb NOT NULL DEFAULT '{}', days jsonb NOT NULL DEFAULT '{}',
  created_by text, created_at timestamptz NOT NULL DEFAULT now(), updated_by text, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS throughput.access (
  email text PRIMARY KEY, name text, role text NOT NULL CHECK (role IN ('manager', 'tl')), active boolean NOT NULL DEFAULT true,
  added_by text, added_at timestamptz NOT NULL DEFAULT now(), updated_by text, updated_at timestamptz);
CREATE TABLE IF NOT EXISTS throughput.daily (
  work_date date NOT NULL, emp_id text NOT NULL, source text NOT NULL DEFAULT 'auto',
  name text, email text, team text, shift text, shift_time text, shift_start numeric, tl_email text, roster_id integer,
  window_from timestamptz, window_to timestamptz,
  qc_images integer NOT NULL DEFAULT 0, autopix integer NOT NULL DEFAULT 0, auto_edit integer NOT NULL DEFAULT 0,
  qc360 integer NOT NULL DEFAULT 0, edit360 integer NOT NULL DEFAULT 0, video integer NOT NULL DEFAULT 0,
  mins_qc numeric NOT NULL DEFAULT 0, mins_autopix numeric NOT NULL DEFAULT 0, mins_edit numeric NOT NULL DEFAULT 0,
  mins_360 numeric NOT NULL DEFAULT 0, mins_video numeric NOT NULL DEFAULT 0, actual_mins numeric NOT NULL DEFAULT 0,
  extra_mins numeric NOT NULL DEFAULT 0, ot_override numeric, status_override text, remarks text,
  sheet jsonb,
  approved boolean NOT NULL DEFAULT false, approved_by text, approved_at timestamptz,
  data_changed boolean NOT NULL DEFAULT false, synced_at timestamptz, updated_by text, updated_at timestamptz,
  PRIMARY KEY (work_date, emp_id));
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS actual_override numeric;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS l2 boolean NOT NULL DEFAULT false;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS l1_by text;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS l1_at timestamptz;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS tl_source text;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS count_override jsonb;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS sheet_edited boolean NOT NULL DEFAULT false;
ALTER TABLE throughput.people ADD COLUMN IF NOT EXISTS manager_email text;
ALTER TABLE throughput.tl_rosters ADD COLUMN IF NOT EXISTS slots jsonb;
ALTER TABLE throughput.tl_rosters ADD COLUMN IF NOT EXISTS week jsonb;
ALTER TABLE throughput.tl_rosters ADD COLUMN IF NOT EXISTS overrides jsonb;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS bulk_qc integer NOT NULL DEFAULT 0;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS mins_bulk_qc numeric NOT NULL DEFAULT 0;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS planned_off boolean NOT NULL DEFAULT false;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS day_start text;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS day_end text;
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS manual_add boolean NOT NULL DEFAULT false;
-- kept: a TL took their approval back; Sync never reads this row again (it keeps the numbers it had)
ALTER TABLE throughput.daily ADD COLUMN IF NOT EXISTS kept boolean NOT NULL DEFAULT false;
ALTER TABLE throughput.rosters ADD COLUMN IF NOT EXISTS sundays jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS daily_tl_idx ON throughput.daily (tl_email, work_date);
CREATE TABLE IF NOT EXISTS throughput.slack_sent (key text PRIMARY KEY, to_email text, sent_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS throughput.audit (
  id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), by_email text, work_date date, emp_id text,
  action text NOT NULL, detail jsonb);
CREATE INDEX IF NOT EXISTS audit_row_idx ON throughput.audit (work_date, emp_id);
`;

const state = { ready: false, dbError: null, sheet: null, sync: { running: false, queued: 0, last: null, lastError: null, progress: '' } };

async function migrate(config) {
  const p = getPool(config);
  if (!p) throw new Error('RDS is not configured (no PG_HOST in APP_SECRETS)');
  // CREATE SCHEMA IF NOT EXISTS needs CREATE on the database even when the schema is there, and the page's login
  // (owner of schema throughput, made at the bastion) does not have it: create the schema only when it is missing.
  if (!(await p.query("SELECT 1 FROM pg_namespace WHERE nspname = 'throughput'")).rows.length) await p.query('CREATE SCHEMA throughput');
  await p.query(SCHEMA_SQL);
  if (!(await p.query('SELECT count(*)::int AS n FROM throughput.people')).rows[0].n) {
    const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools', 'throughput_people_seed.json'), 'utf8'));
    for (const r of seed) {
      await p.query('INSERT INTO throughput.people (emp_id, name, email, default_tl, updated_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
        [r.emp_id, r.name, r.email.toLowerCase(), r.tl_email.toLowerCase(), 'seed']);
    }
    console.log('[throughput] people seeded: ' + seed.length);
  }
  // The roster shared for 23 Nov - 20 Dec 2026, as a draft for the TLs / managers to check and close.
  if (!(await p.query('SELECT count(*)::int AS n FROM throughput.rosters')).rows[0].n) {
    const r = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools', 'throughput_roster_seed.json'), 'utf8'));
    await p.query("INSERT INTO throughput.rosters (from_date, to_date, status, shifts, team_ranges, people, created_by, updated_by) VALUES ($1,$2,'draft',$3,$4,$5,'seed','seed')",
      [r.from, r.to, JSON.stringify(r.shifts), JSON.stringify(r.team_ranges || null), JSON.stringify(r.people)]);
    console.log('[throughput] roster seeded: ' + r.from + '..' + r.to + ' (draft)');
  }
  await p.query("INSERT INTO throughput.settings (key, value, updated_by) VALUES ('main', $1, 'default') ON CONFLICT DO NOTHING", [JSON.stringify(DEFAULT_SETTINGS)]);
  // reporting managers, once (later changes are made on the page)
  if (!(await p.query("SELECT 1 FROM throughput.settings WHERE key = 'managers_seeded'")).rows.length) {
    const ms = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools', 'throughput_managers_seed.json'), 'utf8')).managers;
    for (const emp of Object.keys(ms)) await p.query('UPDATE throughput.people SET manager_email = $2 WHERE emp_id = $1 AND manager_email IS NULL', [emp, ms[emp]]);
    await p.query("INSERT INTO throughput.settings (key, value, updated_by) VALUES ('managers_seeded', 'true', 'seed') ON CONFLICT DO NOTHING");
    console.log('[throughput] reporting managers seeded: ' + Object.keys(ms).length);
  }
  // TL rosters saved in the first shape (usual hours per TL + per-day changes) become the weekly shape, same duty
  for (const r of (await p.query('SELECT id, base, days FROM throughput.tl_rosters WHERE slots IS NULL')).rows) {
    const c = weeklyFromOld(r.base || {}, r.days || {});
    await p.query('UPDATE throughput.tl_rosters SET slots = $2, week = $3, overrides = $4 WHERE id = $1', [r.id, JSON.stringify(c.slots), JSON.stringify(c.week), JSON.stringify(c.overrides)]);
    console.log('[throughput] TL roster ' + r.id + ' converted to the weekly shape');
  }
}

async function getSettings(db) {
  const r = await db.query("SELECT value FROM throughput.settings WHERE key = 'main'");
  const st = Object.assign({}, DEFAULT_SETTINGS, r.rows[0] ? r.rows[0].value : {});
  TEAM_OWNERS = st.team_owners || {};
  return st;
}

async function audit(db, by, date, emp, action, detail) {
  await db.query('INSERT INTO throughput.audit (by_email, work_date, emp_id, action, detail) VALUES ($1,$2,$3,$4,$5)',
    [by, date, emp, action, detail == null ? null : JSON.stringify(detail)]);
}

/* ---------- old Google Sheet rows (kept as they were) ---------- */

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; continue; }
    if (c === '"') q = true; else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const MONTHS = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
function sheetDate(s) { const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2})$/.exec(String(s).trim()); return m && MONTHS[m[2].toLowerCase()] ? '20' + m[3] + '-' + MONTHS[m[2].toLowerCase()] + '-' + m[1].padStart(2, '0') : null; }
function num(s) { const v = parseFloat(String(s || '').replace(/,/g, '').trim()); return isFinite(v) ? v : null; }
const SHEET_STATUS = { wo: 'Week Off', leave: 'Leave', holiday: 'Holiday', absent: 'Absent', left: 'Left', na: 'NA', training: 'Training' };
const SHEET_TL = { 'raj tripathi': 'raj.tripathi@spyne.ai', 'ajay devrani': 'ajay.dev@spyne.ai', 'rohit chauhan': 'rohit.chauhan@spyne.ai', 'dharmendra': 'dharmendra.kumar@spyne.co.in', 'ranbir manoranjan': 'ranbir.manoranjan@spyne.ai' };

// Upserts sheet rows for days before auto_from. Rows already approved/edited on the page are never touched;
// re-importing replaces only rows that came from the sheet.
async function importSheet(config, who) {
  const p = getPool(config);
  const st = await getSettings(p);
  const r = await fetch(config.THROUGHPUT_SHEET_CSV || SHEET_CSV, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error('Google Sheet answered ' + r.status);
  const rows = parseCsv(await r.text());
  const head = (rows[0] || []).map(function (h) { return h.trim(); });
  if (head[0] !== 'Date' || head[5] !== 'EMP ID' || head[18] !== 'Remarks') throw new Error('Sheet columns are not the expected Date … Remarks layout');
  const people = new Map((await p.query('SELECT emp_id, email FROM throughput.people')).rows.map(function (x) { return [x.emp_id, x.email]; }));
  let n = 0, skipped = 0;
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    for (const x of rows.slice(1)) {
      const date = sheetDate(x[0]); const emp = String(x[5] || '').trim(); const name = String(x[4] || '').replace(/\s+/g, ' ').trim();
      if (!date || !/^E\d+$/.test(emp) || !name || date >= st.auto_from) { skipped++; continue; }
      const mRaw = String(x[12] || '').trim(), m = num(mRaw);
      const counts = { qc_images: num(x[6]) || 0, autopix: num(x[7]) || 0, auto_edit: num(x[8]) || 0, qc360: num(x[9]) || 0, edit360: num(x[10]) || 0, video: num(x[11]) || 0 };
      const team = counts.qc360 || counts.edit360 ? '360' : counts.video ? 'video' : counts.autopix ? 'autopix' : 'images';
      const extra = num(x[13]) || 0, wo = num(x[14]), ot = num(x[15]), otd = num(x[16]), fin = num(x[17]);
      let status = m == null ? (SHEET_STATUS[mRaw.toLowerCase()] || mRaw || '') : '';
      if (!status) { const t = (wo != null ? wo : (m || 0) + extra); status = t >= st.full_from ? 'Full Day' : t >= st.half_from ? 'Half Day' : 'Leave'; }
      const sheet = { actual: m != null ? m : mRaw, wo_ot: wo, ot: ot, ot_days: otd, final: fin, status: status, shift: String(x[2] || '').trim(), tl: String(x[3] || '').trim() };
      const res = await client.query(
        'INSERT INTO throughput.daily (work_date, emp_id, source, name, email, team, shift, shift_time, tl_email, ' + SHEET_COUNTS.join(', ') +
        ", actual_mins, extra_mins, remarks, sheet, approved, approved_by, approved_at, synced_at) VALUES ($1,$2,'sheet',$3,$4,$5,$6,$6,$7," +
        SHEET_COUNTS.map(function (_, i) { return '$' + (i + 8); }).join(',') + ',$14,$15,$16,$17, true, $18, now(), now()) ' +
        'ON CONFLICT (work_date, emp_id) DO UPDATE SET name = EXCLUDED.name, team = EXCLUDED.team, shift = EXCLUDED.shift, shift_time = EXCLUDED.shift_time, tl_email = EXCLUDED.tl_email, ' +
        SHEET_COUNTS.map(function (k) { return k + ' = EXCLUDED.' + k; }).join(', ') +
        ', actual_mins = EXCLUDED.actual_mins, extra_mins = EXCLUDED.extra_mins, remarks = EXCLUDED.remarks, sheet = EXCLUDED.sheet, synced_at = now() ' +
        "WHERE throughput.daily.source = 'sheet' AND NOT throughput.daily.sheet_edited",
        [date, emp, name, people.get(emp) || null, team, sheet.shift, SHEET_TL[sheet.tl.toLowerCase()] || sheet.tl.toLowerCase()].concat(
          SHEET_COUNTS.map(function (k) { return Math.round(counts[k]); }), [m || 0, extra, String(x[18] || '').trim(), JSON.stringify(sheet), 'google-sheet']));
      n += res.rowCount;
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK').catch(function () {}); throw e; } finally { client.release(); }
  await audit(p, who, null, null, 'sheet import', { rows: n, before: st.auto_from });
  state.sheet = { at: new Date().toISOString(), rows: n, skipped: skipped };
  console.log('[throughput] sheet import: ' + n + ' rows (before ' + st.auto_from + ')');
  return state.sheet;
}

/* ---------- card SQL (same snapshot as /production-dashboard) ---------- */

// The 5 Efficiency cards' target numbers are kept by admins on /production-efficiency-userwise (efficiency_targets.js,
// RDS throughput.efficiency_targets) and synced into Metabase: use the same templates + targets as Metabase does.
const targets = require('./efficiency_targets');
const TARGET_TPL = {};
targets.CATALOG.forEach(function (c) {
  const f = path.join(__dirname, 'sql', 'efficiency', 'metabase', c.card + '.sql');
  if (fs.existsSync(f)) TARGET_TPL[String(c.card)] = fs.readFileSync(f, 'utf8');
});

let CARD_SQL = null;
function cardSql() {
  if (CARD_SQL) return CARD_SQL;
  const dir = path.join(__dirname, 'sql', 'production');
  const d = JSON.parse(fs.readFileSync(path.join(dir, 'cards.json'), 'utf8'));
  let o = {};
  try { o = JSON.parse(fs.readFileSync(path.join(dir, 'optimized.json'), 'utf8')); } catch (e) { /* optional */ }
  const out = {};
  CARDS.forEach(function (c) {
    if (EXTRA_CARDS[c.id]) { out[c.id] = EXTRA_CARDS[c.id]; return; }
    const card = d.cards[c.id];
    if (card && TARGET_TPL[c.id]) {   // targets filled in at run time (windowSql)
      const tags = card.tags || {};
      const dateTag = Object.keys(tags).find(function (t) { return tags[t].widget === 'date/range'; });
      out[c.id] = { tpl: TARGET_TPL[c.id], dateTag: dateTag, col: tags[dateTag].col };
      return;
    }
    if (!card) throw new Error('card ' + c.id + ' missing from sql/production/cards.json');
    let sql = card.sql;
    const tags = JSON.parse(JSON.stringify(card.tags || {}));
    const op = o[c.id];
    if (op && op.sql && (!op.metabase_sql_md5 || op.metabase_sql_md5 === crypto.createHash('md5').update(card.sql).digest('hex'))) {
      sql = op.sql;
      Object.keys(op.tag_cols || {}).forEach(function (t) { if (tags[t]) tags[t].col = op.tag_cols[t]; });
    }
    const dateTag = Object.keys(tags).find(function (t) { return tags[t].widget === 'date/range'; });
    if (!dateTag) throw new Error('card ' + c.id + ' has no date filter');
    out[c.id] = { sql: sql, dateTag: dateTag, col: tags[dateTag].col };
  });
  CARD_SQL = out;
  return CARD_SQL;
}

function utcStamp(ms) { return new Date(ms).toISOString().slice(0, 19).replace('T', ' '); }

// The card's SQL with its date filter set to [fromMs, toMs) and every other filter empty (as Metabase does).
function windowSql(id, fromMs, toMs) {
  const c = cardSql()[id];
  const cond = c.col + " >= parseDateTimeBestEffort('" + utcStamp(fromMs) + "', 'UTC') AND " +
    c.col + " < parseDateTimeBestEffort('" + utcStamp(toMs) + "', 'UTC')";
  const tagRe = new RegExp('\\{\\{\\s*' + c.dateTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\}\\}');
  let sql = (c.tpl ? targets.render(c.tpl, targets.current()) : c.sql).replace(/\[\[([\s\S]*?)\]\]/g, function (_, inner) { return tagRe.test(inner) ? inner : ''; });
  sql = sql.replace(/\{\{\s*([^}]+?)\s*\}\}/g, function (_, n) { return n === c.dateTag ? cond : '1 = 1'; });
  return sql.replace(/;\s*$/, '');
}

// email -> { qc_images, ..., mins_qc, ... } for one window.
async function windowTotals(live, config, fromMs, toMs, log) {
  const out = new Map();
  await targets.load(config).catch(function () {});   // the admins' current targets (cached 30 s)
  for (const c of CARDS) {
    if (log) log('card ' + c.id);
    const j = await live.runClickHouse(config, windowSql(c.id, fromMs, toMs) + '\nSETTINGS max_execution_time = 230, final = 1');
    const names = (j.meta || []).map(function (m) { return m.name; });
    const ix = function (n) { const i = names.indexOf(n); if (i < 0) throw new Error('card ' + c.id + ': no column ' + n); return i; };
    const ie = ix(c.email), im = ix(c.mins);
    const ifs = Object.keys(c.fields).map(function (f) { return [f, ix(c.fields[f])]; });
    (j.data || []).forEach(function (row) {
      const e = row[ie] == null ? '' : String(row[ie]).trim().toLowerCase();
      if (!e) return;   // the cards' Total rows
      let t = out.get(e);
      if (!t) { t = {}; COUNT_FIELDS.concat(MIN_FIELDS).forEach(function (k) { t[k] = 0; }); out.set(e, t); }
      ifs.forEach(function (p) { t[p[0]] += Number(row[p[1]]) || 0; });
      t[c.minsField] += Number(row[im]) || 0;
    });
  }
  return out;
}

/* ---------- roster -> who works when ---------- */

function teamRange(r, team) {
  const tr = r.team_ranges && r.team_ranges[team];
  return tr && tr.length === 2 ? tr : [r.from_date, r.to_date];
}
function rosterRow(x) {
  return Object.assign({}, x, { from_date: typeof x.from_date === 'string' ? x.from_date : x.from_date.toISOString().slice(0, 10),
    to_date: typeof x.to_date === 'string' ? x.to_date : x.to_date.toISOString().slice(0, 10) });
}

function isoDow(d) { const w = new Date(d + 'T00:00:00Z').getUTCDay(); return String(w || 7); }
// first shape -> weekly shape: a column per distinct usual time, every weekday the same; per-day changes -> that day's list
function weeklyFromOld(base, days) {
  const slots = [], col = {};
  Object.keys(base).sort(function (a, b) { return toH(base[a][0]) - toH(base[b][0]); }).forEach(function (tl) {
    const k = base[tl].join('-');
    if (col[k] == null) { col[k] = slots.length; slots.push(base[tl]); }
  });
  const row = slots.map(function () { return ''; });
  Object.keys(base).forEach(function (tl) { const i = col[base[tl].join('-')]; if (!row[i]) row[i] = tl; });
  const week = {}; ['1', '2', '3', '4', '5', '6', '7'].forEach(function (w) { week[w] = row.slice(); });
  const overrides = {};
  Object.keys(days).forEach(function (d) {
    const o = { slots: [], tls: [] };
    Object.keys(Object.assign({}, base, days[d])).forEach(function (tl) {
      const t = days[d][tl] !== undefined ? days[d][tl] : base[tl];
      if (Array.isArray(t)) { o.slots.push(t); o.tls.push(tl); }
    });
    overrides[d] = o;
  });
  return { slots: slots, week: week, overrides: overrides };
}
// who is on each shift time on a date: the day's change, else that weekday's row
function tlDayOf(r, d) {
  const o = (r.overrides || {})[d];
  return { slots: (o && o.slots) || r.slots || [], tls: o ? (o.tls || []) : ((r.week || {})[isoDow(d)] || []) };
}
// TL duty windows (UTC ms) around a date: [{ tl, from, to }] from the TL rosters, days date-1 .. date+1.
async function tlDuty(db, date) {
  const rs = (await db.query('SELECT from_date::text AS from_date, to_date::text AS to_date, slots, week, overrides FROM throughput.tl_rosters WHERE from_date <= $2::date AND to_date >= $1::date',
    [addDays(date, -1), addDays(date, 1)])).rows;
  const out = [];
  [addDays(date, -1), date, addDays(date, 1)].forEach(function (d) {
    rs.forEach(function (r) {
      if (d < r.from_date || d > r.to_date) return;
      const x = tlDayOf(r, d);
      x.slots.forEach(function (t, i) {
        const tl = x.tls[i];
        if (!tl || !Array.isArray(t)) return;   // no one on it
        const s = toH(t[0]); let e = toH(t[1]); if (e <= s) e += 24;
        out.push({ tl: tl, from: istMs(d, s), to: istMs(d, e) });
      });
    });
  });
  return out;
}
// The TL on duty at moment ms: start < ms <= end (on a handover, the TL whose duty ends then); latest start wins.
function tlAt(duty, ms) {
  let best = null;
  duty.forEach(function (w) { if (w.from < ms && ms <= w.to && (!best || w.from > best.from)) best = w; });
  return best ? best.tl : null;
}

// [{ emp_id, name, email, team, shift, start, end, tl_email, roster_id, from, to, label }] for one date, from closed rosters.
// A roster's day plan (sundays[date]): its own shift times and the people working that day; everyone else in the
// roster is off that day (planned_off: their row shows Week Off).
// A row's own time for one day (day_start / day_end, or a row added by hand) beats both.
async function assignments(db, date, st) {
  const duty = await tlDuty(db, date);
  const rs = (await db.query("SELECT id, from_date::text AS from_date, to_date::text AS to_date, shifts, team_ranges, people, sundays FROM throughput.rosters WHERE status = 'closed' ORDER BY closed_at DESC")).rows;
  const people = new Map((await db.query('SELECT emp_id, name, email FROM throughput.people')).rows.map(function (x) { return [x.emp_id, x]; }));
  const out = new Map();
  function put(r, emp, team, shift, t, tlEmail, extra) {
    const who = people.get(emp);
    if (!t || !who) return;
    const s = toH(t[0]); let e = toH(t[1]); if (e <= s) e += 24;
    const onDuty = tlAt(duty, istMs(date, e));
    out.set(emp, Object.assign({
      emp_id: emp, name: who.name, email: who.email, team: team, shift: shift, roster_id: r ? r.id : null,
      tl_email: onDuty || tlEmail, tl_source: onDuty ? 'tl-roster' : 'team-roster', planned_off: false,
      start: s, end: e, label: t12(t[0]) + ' – ' + t12(t[1]),
      from: istMs(date, s - st.buffer_before), to: istMs(date, e + st.buffer_after), shiftEnd: istMs(date, e)
    }, extra || {}));
  }
  rs.forEach(function (r) {
    const plan = (r.sundays || {})[date];
    if (plan && date >= r.from_date && date <= r.to_date) {
      (plan.people || []).forEach(function (p) {
        if (out.has(p.emp_id)) return;
        const base = (r.people || []).find(function (x) { return x.emp_id === p.emp_id; });
        put(r, p.emp_id, p.team, p.shift, ((plan.shifts || {})[p.team] || {})[p.shift], base ? base.tl_email : '', null);
      });
    }
    (r.people || []).forEach(function (p) {
      if (out.has(p.emp_id)) return;
      const rg = teamRange(r, p.team);
      if (date < rg[0] || date > rg[1]) return;
      put(r, p.emp_id, p.team, p.shift, (r.shifts[p.team] || {})[p.shift], p.tl_email, plan ? { planned_off: true } : null);
    });
  });
  const own = (await db.query('SELECT emp_id, team, shift, tl_email, day_start, day_end, manual_add, roster_id FROM throughput.daily WHERE work_date = $1 AND day_start IS NOT NULL AND day_end IS NOT NULL', [date])).rows;
  own.forEach(function (d) {
    const base = out.get(d.emp_id);
    put(base ? { id: base.roster_id } : (d.roster_id ? { id: d.roster_id } : null), d.emp_id, d.team || (base && base.team) || 'images', base ? base.shift : (d.shift || 'Added'),
      [d.day_start, d.day_end], d.tl_email, { tl_email: d.tl_email, tl_source: 'manual', planned_off: base ? base.planned_off : false, day_time: true });
  });
  return Array.from(out.values());
}

// A closed roster may not cover one team's day twice. Returns an error message or null.
async function rosterClash(db, r, excludeIds) {
  const others = (await db.query("SELECT id, from_date::text AS from_date, to_date::text AS to_date, team_ranges, people FROM throughput.rosters WHERE status = 'closed' AND NOT (id = ANY($1::int[]))", [excludeIds])).rows;
  const teams = Array.from(new Set((r.people || []).map(function (p) { return p.team; })));
  for (const o of others) {
    const oteams = new Set((o.people || []).map(function (p) { return p.team; }));
    for (const t of teams) {
      if (!oteams.has(t)) continue;
      const a = teamRange(r, t), c = teamRange(o, t);
      if (a[0] <= c[1] && c[0] <= a[1]) return 'The ' + t + ' team already has a closed roster for ' + c[0] + ' – ' + c[1] + '. Change the dates so they do not overlap.';
    }
  }
  return null;
}
// team_ranges cut to [lo, hi] (null when nothing is left to say)
function clipRanges(tr, lo, hi) {
  if (!tr) return null;
  const out = {};
  Object.keys(tr).forEach(function (t) { const a = tr[t][0] > lo ? tr[t][0] : lo, b = tr[t][1] < hi ? tr[t][1] : hi; if (a <= b) out[t] = [a, b]; });
  return Object.keys(out).length ? out : null;
}

/* ---------- rows ahead of time ---------- */

// Write a row (no numbers yet) for everyone in a closed roster on each date; rows not approved follow roster / TL
// roster changes; untouched empty rows of people no longer on the roster are removed. Approved rows stay as they are.
async function materialize(db, dates, st, who) {
  let made = 0, moved = 0, dropped = 0;
  for (const date of dates) {
    if (date < st.auto_from) continue;
    const asg = await assignments(db, date, st);
    const ids = asg.map(function (a) { return a.emp_id; });
    for (const a of asg) {
      const v = [date, a.emp_id, a.name, a.email, a.team, a.shift, a.label, a.start, a.tl_email, a.roster_id, new Date(a.from), new Date(a.to), a.tl_source, !!a.planned_off];
      const r = await db.query(
        'INSERT INTO throughput.daily (work_date, emp_id, name, email, team, shift, shift_time, shift_start, tl_email, roster_id, window_from, window_to, tl_source, planned_off) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (work_date, emp_id) DO UPDATE SET name = $3, email = $4, team = $5, shift = $6, shift_time = $7, ' +
        "shift_start = $8, tl_email = CASE WHEN throughput.daily.tl_source = 'manual' THEN throughput.daily.tl_email ELSE $9 END, roster_id = $10, window_from = $11, window_to = $12, " +
        "tl_source = CASE WHEN throughput.daily.tl_source = 'manual' THEN 'manual' ELSE $13 END, planned_off = $14 WHERE throughput.daily.source = 'auto' AND NOT throughput.daily.approved AND NOT throughput.daily.l2 AND NOT throughput.daily.kept " +
        "AND ((throughput.daily.tl_source IS DISTINCT FROM 'manual' AND throughput.daily.tl_email IS DISTINCT FROM $9) OR throughput.daily.shift_time IS DISTINCT FROM $7 OR throughput.daily.team IS DISTINCT FROM $5 OR throughput.daily.window_from IS DISTINCT FROM $11 OR throughput.daily.planned_off IS DISTINCT FROM $14) " +
        'RETURNING (xmax = 0) AS inserted', v);
      if (r.rows[0]) { if (r.rows[0].inserted) made++; else moved++; }
    }
    const d = await db.query("DELETE FROM throughput.daily WHERE work_date = $1 AND source = 'auto' AND NOT approved AND NOT l2 AND synced_at IS NULL AND updated_by IS NULL AND NOT (emp_id = ANY($2::text[]))", [date, ids]);
    dropped += d.rowCount;
  }
  if (made || moved || dropped) console.log('[throughput] rows ahead (' + who + '): ' + made + ' new, ' + moved + ' updated, ' + dropped + ' removed');
  return { made: made, moved: moved, dropped: dropped };
}

/* ---------- sync ---------- */

// Read one date (optionally only the windows whose key is in `only`) and write the rows.
async function syncDate(config, live, client, date, st, only, who) {
  const asg = await assignments(client, date, st);
  const existing = new Map((await client.query('SELECT * FROM throughput.daily WHERE work_date = $1', [date])).rows.map(function (r) { return [r.emp_id, r]; }));
  const groups = new Map();
  asg.forEach(function (a) { const k = a.from + '-' + a.to; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(a); });
  const now = Date.now();
  let created = 0, changed = 0;
  for (const entry of groups) {
    const key = entry[0], list = entry[1];
    if (only && !only.has(key)) continue;
    const a0 = list[0];
    if (a0.from > now) continue;   // not started yet
    state.sync.progress = date + ' ' + a0.label;
    const totals = await windowTotals(live, config, a0.from, Math.min(a0.to, now), function (s) { state.sync.progress = date + ' ' + a0.label + ' · ' + s; });
    for (const a of list) {
      const t = totals.get(String(a.email || '').toLowerCase()) || {};
      const v = {};
      COUNT_FIELDS.forEach(function (k) { v[k] = Math.round(t[k] || 0); });
      MIN_FIELDS.forEach(function (k) { v[k] = r1(t[k]); });
      v.actual_mins = r1(MIN_FIELDS.reduce(function (s, k) { return s + (t[k] || 0); }, 0));
      const old = existing.get(a.emp_id);
      if (old && old.source === 'sheet') continue;   // the old sheet's rows stay as they were
      if (old && (old.approved || old.l2 || old.kept)) continue;   // approved, sent to L2 or undone by its TL: keeps what is in RDS
      // a Shift TL picked by hand on the page stays; everything else follows the roster
      const manualTl = old && old.tl_source === 'manual';
      const roster = [a.name, a.email, a.team, a.shift, a.label, a.start, manualTl ? old.tl_email : a.tl_email, a.roster_id, new Date(a.from), new Date(a.to), manualTl ? 'manual' : a.tl_source];
      if (!old) {
        await client.query(
          'INSERT INTO throughput.daily (work_date, emp_id, name, email, team, shift, shift_time, shift_start, tl_email, roster_id, window_from, window_to, tl_source, ' +
          METRICS.join(', ') + ', synced_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,' + METRICS.map(function (_, i) { return '$' + (i + 14); }).join(',') + ', now()) ON CONFLICT DO NOTHING',
          [date, a.emp_id].concat(roster, METRICS.map(function (k) { return v[k]; })));
        created++;
        continue;
      }
      const diff = {};
      METRICS.forEach(function (k) { if (Math.abs(Number(old[k]) - v[k]) > 0.05) diff[k] = [Number(old[k]), v[k]]; });
      // An unapproved row follows the roster (shift / TL changes); an approved one keeps what was approved.
      const locked = old.approved || old.l2;
      const setRoster = locked ? '' : ', name = $3, email = $4, team = $5, shift = $6, shift_time = $7, shift_start = $8, tl_email = $9, roster_id = $10, window_from = $11, window_to = $12, tl_source = $13';
      if (!Object.keys(diff).length) {
        await client.query('UPDATE throughput.daily SET synced_at = now()' + setRoster + ' WHERE work_date = $1 AND emp_id = $2', [date, a.emp_id].concat(locked ? [] : roster));
        continue;
      }
      const reopen = old.approved || old.l2;
      const base = locked ? 3 : 14;
      await client.query('UPDATE throughput.daily SET ' + METRICS.map(function (k, i) { return k + ' = $' + (i + base); }).join(', ') + ', synced_at = now()' + setRoster +
        (reopen ? ', approved = false, approved_by = NULL, approved_at = NULL, l2 = false, data_changed = true' : '') + ' WHERE work_date = $1 AND emp_id = $2',
        [date, a.emp_id].concat(locked ? [] : roster, METRICS.map(function (k) { return v[k]; })));
      if (reopen) await audit(client, who, date, a.emp_id, 'data changed after approval', diff);
      changed++;
    }
  }
  return { created: created, changed: changed };
}

// One run at a time (per container and, via an advisory lock, across containers); requests queue up.
// A person's Sync goes ahead of queued automatic jobs (they only wait for the job already running).
// Returns the job id (an identical queued job's id when it is already waiting), so the page can follow its own job.
const queue = [];
let jobSeq = 0;
function jobView(j) { return { id: j.id, dates: [j.dates[0], j.dates[j.dates.length - 1]], who: j.who, why: j.why }; }
function showQueue() { state.sync.queued = queue.length; state.sync.waiting = queue.map(jobView); }
function enqueue(config, live, job) {
  const key = job.dates.join(',') + '|' + (job.only ? Array.from(job.only).join(',') : '*');
  const same = queue.find(function (j) { return j.key === key; });
  if (same) return same.id;
  job.key = key; job.id = ++jobSeq;
  if (job.who === 'auto') queue.push(job);
  else { const i = queue.findIndex(function (j) { return j.who === 'auto'; }); if (i < 0) queue.push(job); else queue.splice(i, 0, job); }
  showQueue();
  if (!state.sync.running) runQueue(config, live);
  return job.id;
}
async function runQueue(config, live) {
  state.sync.running = true;
  while (queue.length) {
    const job = queue.shift(); showQueue();
    state.sync.current = jobView(job); state.sync.progress = '';
    const t0 = Date.now(); let res = { created: 0, changed: 0 };
    const p = getPool(config);
    const client = await p.connect().catch(function (e) { state.sync.lastError = e.message; return null; });
    if (!client) continue;
    let locked = false;
    try {
      // another server may be syncing: wait for it (up to 30 min) instead of dropping this job
      locked = (await client.query("SELECT pg_try_advisory_lock(hashtext('throughput-sync')) AS ok")).rows[0].ok;
      for (let w = 0; !locked && w < 180; w++) {
        state.sync.progress = 'waiting for another server';
        await new Promise(function (r) { setTimeout(r, 10000); });
        locked = (await client.query("SELECT pg_try_advisory_lock(hashtext('throughput-sync')) AS ok")).rows[0].ok;
      }
      if (!locked) throw new Error('another server kept syncing for 30 min; try again');
      const st = await getSettings(client);
      for (const d of job.dates) {
        if (d < st.auto_from) continue;
        const r = await syncDate(config, live, client, d, st, job.only, job.who);
        res.created += r.created; res.changed += r.changed;
      }
      state.sync.last = { at: new Date().toISOString(), dates: [job.dates[0], job.dates[job.dates.length - 1]], by: job.who, why: job.why, created: res.created, changed: res.changed, secs: Math.round((Date.now() - t0) / 1000) };
      state.sync.lastError = null;
      console.log('[throughput] sync ' + job.why + ' ' + job.dates[0] + '..' + job.dates[job.dates.length - 1] + ': ' + res.created + ' new, ' + res.changed + ' changed, ' + state.sync.last.secs + 's');
    } catch (e) {
      state.sync.lastError = e.message;
      console.error('[throughput] sync ' + job.why + ' failed: ' + e.message);
    } finally {
      if (locked) await client.query("SELECT pg_advisory_unlock(hashtext('throughput-sync'))").catch(function () {});
      client.release();
    }
  }
  state.sync.running = false; state.sync.progress = ''; state.sync.current = null;
}

// Every minute: read each shift update_before_end minutes before it ends.
const fired = new Set();
const SWEEP_HOURS = 3, SWEEP_DAYS = 7;
let lastSweep = Date.now();   // first sweep 3 h after a start, not on every deploy
async function tick(config, live) {
  try {
    const p = getPool(config);
    const st = await getSettings(p);
    const now = Date.now(), today = todayIst();
    for (const d of [addDays(today, -1), today]) {
      if (d < st.auto_from) continue;
      const asg = await assignments(p, d, st);
      const due = new Map();
      asg.forEach(function (a) {
        // pre-end: numbers for the TL before the shift ends; final: once the after-shift buffer is over, so work done
        // in the last minutes of the shift and in the buffer after it is counted too
        [['pre-end', a.shiftEnd - st.update_before_end * 60000], ['final', a.to + 5 * 60000]].forEach(function (x) {
          const k = d + '|' + a.from + '-' + a.to + '|' + x[0];
          if (now >= x[1] && now < x[1] + 15 * 60000 && !fired.has(k)) { fired.add(k); due.set(a.from + '-' + a.to, x[0]); }
        });
      });
      if (due.size) enqueue(config, live, { dates: [d], only: new Set(due.keys()), who: 'auto', why: 'shift ' + Array.from(new Set(due.values())).join('/') });
      await slackShifts(config, p, st, d, asg, now).catch(function (e) { console.warn('[throughput] slack: ' + e.message); });
    }
    const l2At = istMs(today, L2_HOUR);
    if (slackAuto(config, st) && now >= l2At && now < l2At + 15 * 60000 && !fired.has('slack-l2|' + today)) {
      fired.add('slack-l2|' + today);
      await slackL2(config, p, st, false).catch(function (e) { console.warn('[throughput] slack l2: ' + e.message); });
    }
    if (fired.size > 5000) fired.clear();
    // Every few hours: read again the shifts of the last days that still have rows not approved (not at L2), so
    // numbers that came into Metabase late show without anyone pressing Sync. Approved rows are never re-read.
    if (now - lastSweep >= SWEEP_HOURS * 3600000) {
      lastSweep = now;
      const lo = addDays(today, -SWEEP_DAYS) > st.auto_from ? addDays(today, -SWEEP_DAYS) : st.auto_from;
      const open = (await p.query("SELECT DISTINCT work_date::text AS d, window_from, window_to FROM throughput.daily WHERE source = 'auto' AND NOT approved AND NOT l2 AND NOT kept " +
        'AND work_date BETWEEN $1::date AND $2::date AND window_to IS NOT NULL AND window_to < now() ORDER BY 1', [lo, today])).rows;
      const byDate = new Map();
      open.forEach(function (x) { if (!byDate.has(x.d)) byDate.set(x.d, new Set()); byDate.get(x.d).add(new Date(x.window_from).getTime() + '-' + new Date(x.window_to).getTime()); });
      byDate.forEach(function (keys, d) { enqueue(config, live, { dates: [d], only: keys, who: 'auto', why: 'not approved yet' }); });
    }
  } catch (e) { console.warn('[throughput] tick: ' + e.message); }
}

/* ---------- Slack (bot "Delivery Throughput", throughput_slack.js) ---------- */
// settings.slack_channel: when set, Live / On messages go there, each @mentioning its person (else a DM each).
// settings.slack_mode: off | test (every message goes to slack_test_email, marked with who it was for) | manual (to the
// real people, but only from Settings → Send now: no tag or timed messages) | on (everything).
// Each message is sent once: its key is claimed in throughput.slack_sent first, so two servers never both send it.
//   tag         as soon as a remark tags a TL / manager: a DM to them
//   attendance  shift start + 5 h: to each Keka (reporting) manager, their people of that shift with a Half Day /
//               Leave / Week Off / Absent asked for in a tagged remark, or a status that does not match Keka (last
//               14 days; each item once)
//   pending     shift end + 15 min: to each Shift TL of that shift, their rows pending for approval (not at L2), by date,
//               and the rows (not approved, last 30 days) where another TL / manager tagged them
//   l2 now      as soon as a TL sends rows to L2: the l2 message, at once, to each manager those rows wait for
//   l2          every day at L2_HOUR IST: to each manager, the rows at L2 waiting for them (l2For), by date
const SLACK_ASK = [[/half/i, 'Half Day'], [/week\s*-?\s*off/i, 'Week Off'], [/absent/i, 'Absent'], [/leave/i, 'Leave']];
const KEKA_WORD = { present: 'Present', weekoff: 'Week Off', holiday: 'Holiday', leave: 'Leave', absent: 'Absent' };
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function dayLabel(d) { const x = new Date(d + 'T00:00:00Z'); return x.getUTCDate() + ' ' + MON[x.getUTCMonth()] + ' ' + DOW[x.getUTCDay()]; }
function slackEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function pageUrl(config) { return (config.THROUGHPUT_URL || 'https://delivery-metrics.spyne.ai' + BASE); }
// a person's name for a message: the page's list, else first.last from the email (admins come only as emails)
function nameOf(email) {
  const e = String(email || '').toLowerCase();
  return NAMES.get(e) || e.split('@')[0].split(/[._-]+/).filter(Boolean).map(function (w) { return w[0].toUpperCase() + w.slice(1); }).join(' ');
}
function slackOn(config, st) { return st.slack_mode !== 'off' && slack.configured(config); }
// tag and timed messages: Test and On (not Manual)
function slackAuto(config, st) { return (st.slack_mode === 'test' || st.slack_mode === 'on') && slack.configured(config); }

async function slackSend(config, p, st, key, email, text, button) {
  if (!slackOn(config, st) || !email) return false;
  const to = st.slack_mode === 'test' ? st.slack_test_email : email;
  if (!to) return false;
  if (!(await p.query('INSERT INTO throughput.slack_sent (key, to_email) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key', [key, email])).rows.length) return false;
  const body = st.slack_mode === 'test' ? '_Test message, meant for ' + slackEsc(nameOf(email)) + '_\n' + text : text;
  try {
    // Live / On with a channel set: one message in the channel that @mentions the person; Test always a DM
    const ok = st.slack_mode !== 'test' && st.slack_channel ? await slack.toChannel(config, st.slack_channel, email, slackEsc(nameOf(email)), body, button)
      : await slack.dm(config, to, body, button);
    if (!ok) console.warn('[throughput] slack: ' + to + ' is not on Slack');
    return ok;
  } catch (e) {
    await p.query('DELETE FROM throughput.slack_sent WHERE key = $1', [key]).catch(function () {});   // try again next minute
    throw e;
  }
}

async function slackTags(config, ctx, date, cur, remarks) {
  const st = await getSettings(ctx.p);
  if (!slackAuto(config, st)) return;
  const before = new Set(taggedStaff(cur.remarks, false));
  const hash = crypto.createHash('sha1').update(String(remarks)).digest('hex').slice(0, 12);
  for (const email of taggedStaff(remarks, false)) {
    if (before.has(email) || email === ctx.email) continue;
    const text = '*' + slackEsc(nameOf(ctx.email)) + ' tagged you* · ' + slackEsc(cur.name) + ' · ' + dayLabel(date) +
      (cur.shift_time ? ', ' + slackEsc(cur.shift_time) + ' shift' : '') + '\n>' + slackEsc(String(remarks).replace(/\s+/g, ' '));
    await slackSend(config, ctx.p, st, 'tag|' + date + '|' + cur.emp_id + '|' + email + '|' + hash, email, text, { text: 'Open work log', url: pageUrl(config) });
  }
}

function shiftGroups(d, asg) {
  const shifts = new Map();
  asg.forEach(function (a) {
    const k = a.from + '-' + a.to;
    if (!shifts.has(k)) shifts.set(k, { start: istMs(d, a.start), end: a.shiftEnd, people: [] });
    shifts.get(k).people.push(a);
  });
  return shifts;
}
async function slackShifts(config, p, st, d, asg, now) {
  if (!slackAuto(config, st)) return;
  for (const s of shiftGroups(d, asg).values()) {
    const att = s.start + 5 * 3600000, pend = s.end + 15 * 60000;
    if (now >= att && now < att + 15 * 60000 && !fired.has('slack-att|' + att)) { fired.add('slack-att|' + att); await slackAttendance(config, p, st, d, s); }
    if (now >= pend && now < pend + 15 * 60000 && !fired.has('slack-pend|' + pend)) { fired.add('slack-pend|' + pend); await slackPending(config, p, st, d, s); }
  }
}

// manual (Settings → Send now, Test mode only): a new message key each time, so it always goes out
async function slackPending(config, p, st, d, s, manual) {
  const tls = new Set(s.people.map(function (a) { return String(a.tl_email || '').toLowerCase(); }).filter(Boolean));
  // rows not approved (last 30 days) whose remark tags a TL / manager: listed in that person's message too
  const tagged = new Map();
  (await p.query("SELECT work_date::text AS d, name, tl_email, remarks FROM throughput.daily WHERE source = 'auto' AND NOT approved AND remarks LIKE '%@%' AND work_date BETWEEN $1::date AND $2::date ORDER BY 1 DESC, name",
    [addDays(d, -30), d])).rows.forEach(function (x) {
    taggedStaff(x.remarks, false).forEach(function (e) { if (!tagged.has(e)) tagged.set(e, []); tagged.get(e).push(x); });
  });
  if (manual) tagged.forEach(function (v, e) { tls.add(e); });   // Send now: everyone tagged, not only today's TLs
  for (const tl of tls) {
    const r = (await p.query("SELECT work_date::text AS d, count(*)::int AS n FROM throughput.daily WHERE source = 'auto' AND NOT approved AND NOT l2 AND synced_at IS NOT NULL " +
      'AND lower(tl_email) = $1 AND work_date BETWEEN $2::date AND $3::date AND window_to - $4::numeric * interval \'1 hour\' <= now() GROUP BY 1 ORDER BY 1 DESC',
      [tl, st.auto_from, d, st.buffer_after])).rows;
    // rows waiting for the TL (rows at L2 wait for a manager: slackL2), then rows where someone tagged them
    const tot = r.reduce(function (a, x) { return a + x.n; }, 0), tg = (tagged.get(tl) || []).filter(function (x) { return String(x.tl_email || '').toLowerCase() !== tl; });
    if (!tot && !tg.length) continue;
    const parts = [];
    if (tot) {
      const lines = r.slice(0, 15).map(function (x) { return '• ' + dayLabel(x.d) + ': ' + x.n + (x.n === 1 ? ' row' : ' rows'); });
      if (r.length > 15) lines.push('• and ' + (r.length - 15) + ' more days');
      parts.push('*' + tot + (tot === 1 ? ' row is' : ' rows are') + ' pending for approval*\n' + lines.join('\n'));
    }
    if (tg.length) {
      const lines = tg.slice(0, 10).map(function (x) { return '• ' + dayLabel(x.d) + ' · ' + slackEsc(x.name) + ' (Shift TL ' + slackEsc(nameOf(x.tl_email)) + '): ' + slackEsc(String(x.remarks).replace(/\s+/g, ' ').slice(0, 120)); });
      if (tg.length > 10) lines.push('• and ' + (tg.length - 10) + ' more');
      parts.push('*You are tagged in ' + tg.length + (tg.length === 1 ? ' row' : ' rows') + '*\n' + lines.join('\n'));
    }
    await slackSend(config, p, st, 'pending|' + s.end + '|' + tl + (manual ? '|now ' + Date.now() : ''), tl, parts.join('\n\n'),
      { text: 'Approve in work log', url: pageUrl(config) });
  }
}

// As soon as a TL sends rows to L2: the managers they wait for (l2For) get the same message as the daily one,
// with everything waiting for them right now (not only the rows just sent).
async function slackL2Now(config, ctx, rows) {
  const st = await getSettings(ctx.p);
  if (!slackAuto(config, st)) return;
  const all = Array.from(ROLES.entries()).filter(function (e) { return isMgr(e[1]); }).map(function (e) { return e[0]; });
  const to = new Set();
  rows.forEach(function (x) { (l2For(x.remarks, x.emp_id, x.team) || all).forEach(function (m) { to.add(m); }); });
  to.delete(ctx.email);
  if (to.size) await slackL2(config, ctx.p, st, true, to);
}

const L2_HOUR = 20;   // IST (8 PM), the managers' daily L2 message
// only: a Set of managers to message (default: every manager with rows at L2)
async function slackL2(config, p, st, manual, only) {
  const rows = (await p.query("SELECT work_date::text AS d, emp_id, team, remarks FROM throughput.daily WHERE source = 'auto' AND l2 AND NOT approved ORDER BY 1 DESC")).rows;
  const all = Array.from(ROLES.entries()).filter(function (e) { return isMgr(e[1]); }).map(function (e) { return e[0]; });
  const by = new Map();   // manager -> { date: count }
  rows.forEach(function (x) {
    (l2For(x.remarks, x.emp_id, x.team) || all).forEach(function (m) { if (!by.has(m)) by.set(m, {}); const o = by.get(m); o[x.d] = (o[x.d] || 0) + 1; });
  });
  const today = todayIst();
  for (const [mgr, o] of by) {
    if (only && !only.has(mgr)) continue;
    const ds = Object.keys(o).sort().reverse(), tot = ds.reduce(function (a, d) { return a + o[d]; }, 0);
    const lines = ds.slice(0, 15).map(function (d) { return '• ' + dayLabel(d) + ': ' + o[d] + (o[d] === 1 ? ' row' : ' rows'); });
    if (ds.length > 15) lines.push('• and ' + (ds.length - 15) + ' more days');
    await slackSend(config, p, st, 'l2|' + today + '|' + mgr + (manual ? '|now ' + Date.now() : ''), mgr,
      '*' + tot + (tot === 1 ? ' row is' : ' rows are') + ' waiting for your approval (L2)*\n' + lines.join('\n'), { text: 'Open L2 rows', url: pageUrl(config) });
  }
}

async function slackAttendance(config, p, st, d, s, manual) {
  const emps = Array.from(new Set(s.people.map(function (a) { return a.emp_id; })));
  const from = addDays(d, -13) > st.auto_from ? addDays(d, -13) : st.auto_from;
  const rows = (await p.query("SELECT *, x.work_date::text AS work_date FROM throughput.daily x WHERE x.source = 'auto' AND x.emp_id = ANY($1::text[]) AND x.work_date BETWEEN $2::date AND $3::date ORDER BY x.work_date, x.name",
    [emps, from, d])).rows;
  const kk = await kekaCodes(config, from, d, emps);
  const byMgr = new Map();
  for (const x of rows) {
    const mgr = MANAGERS.get(x.emp_id);
    if (!mgr) continue;
    let item = null;
    if (tagHandles(x.remarks).size) { const a = SLACK_ASK.find(function (q) { return q[0].test(x.remarks); }); if (a) item = ['ask', a[1]]; }
    const code = kk[x.emp_id + '|' + x.work_date];
    if (!item && x.synced_at && code) { const stt = rowOut(x, st).status; if (kekaMismatch(stt, code)) item = ['keka', stt + ' (Keka shows ' + (KEKA_WORD[KEKA_GROUP[code]] || code) + ')']; }
    if (!item) continue;
    if (!byMgr.has(mgr)) byMgr.set(mgr, []);
    byMgr.get(mgr).push({ key: 'att|' + x.work_date + '|' + x.emp_id + '|' + item[1], line: '• ' + slackEsc(x.name) + ' · ' + dayLabel(x.work_date) + ' · ' + slackEsc(item[1]) });
  }
  for (const [mgr, list] of byMgr) {
    const seen = new Set((await p.query('SELECT key FROM throughput.slack_sent WHERE key = ANY($1::text[])', [list.map(function (x) { return x.key; })])).rows.map(function (x) { return x.key; }));
    const fresh = manual ? list : list.filter(function (x) { return !seen.has(x.key); });
    if (!fresh.length) continue;
    const sent = await slackSend(config, p, st, 'attendance|' + s.start + '|' + mgr + (manual ? '|now ' + Date.now() : ''), mgr,
      '*' + fresh.length + ' attendance ' + (fresh.length === 1 ? 'change' : 'changes') + ' pending in Keka*\n' + fresh.map(function (x) { return x.line; }).join('\n'),
      { text: 'Open work log', url: pageUrl(config) });
    if (sent && !manual) for (const x of fresh) await p.query('INSERT INTO throughput.slack_sent (key, to_email) VALUES ($1, $2) ON CONFLICT DO NOTHING', [x.key, mgr]);
  }
}

/* ---------- rows out ---------- */

// actual_override: minutes a TL / manager typed in (e.g. work outside the shift window); Metabase's number stays in actual_mins.
function derive(r, st) {
  const actual = r.actual_override != null ? Number(r.actual_override) : (Number(r.actual_mins) || 0), extra = Number(r.extra_mins) || 0;
  const total = actual + extra;
  // off by the roster's day plan (e.g. a Sunday they are not on): Week Off
  const autoStatus = r.planned_off ? 'Week Off' : total >= st.full_from ? 'Full Day' : total >= st.half_from ? 'Half Day' : 'Leave';
  const status = r.status_override || autoStatus;
  // OT typed in by hand (ot_override) wins; every other minute worked stays in Total w/o OT, except:
  //   a Week Off day with no OT typed in: every minute worked is OT (zeroed minutes stay zero)
  //   ot_auto_above minutes (540) or more with no OT typed in: a working day (day_mins, 480) + the rest as OT
  //   (540 worked = 480 + 60 OT, 542 = 480 + 62; 520 stays 520). 0 turns this off.
  const offOt = status === 'Week Off' && r.ot_override == null;
  const autoOt = !offOt && r.ot_override == null && st.ot_auto_above > 0 && total >= st.ot_auto_above;
  const wo = offOt ? 0 : autoOt ? st.day_mins : total;
  const ot = offOt ? total : r.ot_override != null ? Number(r.ot_override) : autoOt ? total - st.day_mins : 0;
  return { status_auto: autoStatus, status: status, wo_ot_mins: r1(wo), ot_mins: r1(ot), ot_days: Math.round(ot / st.day_mins * 10) / 10, final_mins: r1(wo + ot) };
}

function rowOut(r, st) {
  const o = {
    date: r.work_date, emp_id: r.emp_id, source: r.source, name: r.name, email: r.email, team: r.team, shift: r.shift,
    shift_time: r.shift_time, shift_start: r.shift_start == null ? null : Number(r.shift_start), tl_email: r.tl_email,
    actual_mins: r.actual_override != null ? Number(r.actual_override) : Number(r.actual_mins), actual_metabase: Number(r.actual_mins),
    actual_override: r.actual_override == null ? null : Number(r.actual_override), extra_mins: Number(r.extra_mins), ot_override: r.ot_override == null ? null : Number(r.ot_override),
    status_override: r.status_override, remarks: r.remarks || '', approved: r.approved, approved_by: r.approved_by, approved_at: r.approved_at,
    l2: !!r.l2, l1_by: r.l1_by, l1_at: r.l1_at, tl_source: r.tl_source, read: r.source === 'sheet' || !!r.synced_at,
    data_changed: r.data_changed, synced_at: r.synced_at, updated_by: r.updated_by, updated_at: r.updated_at,
    in_progress: r.source !== 'sheet' && r.window_to && new Date(r.window_to).getTime() > Date.now(),
    planned_off: !!r.planned_off, manual_add: !!r.manual_add, day_start: r.day_start || null, day_end: r.day_end || null
  };
  const co = r.count_override || {};
  o.count_metabase = {};
  COUNT_FIELDS.forEach(function (k) { o.count_metabase[k] = Number(r[k]); o[k] = co[k] != null ? Number(co[k]) : Number(r[k]); });
  o.count_override = co; o.sheet_edited = !!r.sheet_edited;
  // old sheet rows only know 'Shift 01/02/03': show the time set for it in Settings, when there is one
  if (r.source === 'sheet') {
    const t = (st.sheet_shift_times || {})[r.shift];
    if (Array.isArray(t)) { o.shift_time = t12(t[0]) + ' – ' + t12(t[1]); o.shift_start = toH(t[0]); }
  }
  if (r.source === 'sheet' && !r.sheet_edited) {
    const s = r.sheet || {};
    return Object.assign(o, { status: s.status, wo_ot_mins: s.wo_ot, ot_mins: s.ot, ot_days: s.ot_days, final_mins: s.final,
      actual_mins: typeof s.actual === 'number' ? s.actual : 0 });
  }
  return Object.assign(o, derive(r, st));
}

/* ---------- routes ---------- */

function mount(app, config, deps) {
  const live = deps.live;
  setAdmins(config);
  const json = require('express').json({ limit: '512kb' });

  function need(req, res) {
    const role = roleOf(req);
    if (!role) { res.status(403).json({ error: 'Not on the access list for this page.' }); return null; }
    const p = getPool(config);
    if (!p) { res.status(503).json({ error: 'RDS is not configured.' }); return null; }
    if (!state.ready) { res.status(503).json({ error: 'Database not ready: ' + (state.dbError || 'starting up') }); return null; }
    return { role: role, email: emailOf(req), p: p };
  }
  const fail = function (res, tag) { return function (e) { console.error('[throughput] ' + tag + ': ' + e.message); if (!res.headersSent) res.status(500).json({ error: e.message }); }; };
  const shiftTl = function (ctx, row) { return row && String(row.tl_email || '').toLowerCase() === ctx.email; };
  // Every TL sees and edits every row until it is approved (or at L2); approving stays with the row's Shift TL.
  const mayEdit = function (ctx, row) { return isMgr(ctx.role) || (row.source !== 'sheet' && !row.approved && !row.l2); };
  const mayApprove = function (ctx, row) { return row.source !== 'sheet' && (isMgr(ctx.role) || shiftTl(ctx, row)); };
  // The row's Shift TL may take back their own approval for tl_undo_hours hours (default 48): a row they approved, or
  // one they sent to L2 that no manager has approved yet. After that, or once a manager approved it, only a manager can.
  const tlMayUndo = function (ctx, row, st) {
    const hrs = Number(st.tl_undo_hours) || 0, since = Date.now() - hrs * 3600000, me = ctx.email;
    if (isMgr(ctx.role) || !hrs || row.source === 'sheet' || !shiftTl(ctx, row)) return false;
    if (row.approved) return String(row.approved_by || '').toLowerCase() === me && new Date(row.approved_at).getTime() >= since;
    return !!row.l2 && String(row.l1_by || '').toLowerCase() === me && new Date(row.l1_at).getTime() >= since;
  };

  app.get([BASE, BASE + '/'], function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.type('html').send(fs.readFileSync(path.join(__dirname, 'tools', 'throughput.html'), 'utf8'));
  });

  app.get(BASE + '/api/me', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const ctx = need(req, res); if (!ctx) return;
    try {
      const st = await getSettings(ctx.p);
      const last = (await ctx.p.query("SELECT max(synced_at) AS t FROM throughput.daily WHERE source = 'auto'")).rows[0].t;
      const staff = Array.from(ROLES.entries()).map(function (e) { return { email: e[0], role: e[1], name: NAMES.get(e[0]) || e[0].split('@')[0] }; });
      res.json({ email: ctx.email, role: ctx.role, today: todayIst(), settings: st, lastSynced: last, sync: state.sync, sheet: state.sheet, statuses: STATUSES, staff: staff });
    } catch (e) { fail(res, 'me')(e); }
  });

  app.get(BASE + '/api/rows', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const ctx = need(req, res); if (!ctx) return;
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!DATE_RE.test(from) || !DATE_RE.test(to)) return res.status(400).json({ error: 'from/to must be YYYY-MM-DD.' });
    const args = [from, to];
    let where = 'work_date BETWEEN $1::date AND $2::date';
    try {
      const st = await getSettings(ctx.p);
      const r = await ctx.p.query('SELECT *, work_date::text AS work_date FROM throughput.daily d WHERE ' + where + ' ORDER BY d.work_date DESC, d.team, d.shift_start NULLS LAST, d.name LIMIT 20000', args);
      const kk = await kekaCodes(config, from, to, Array.from(new Set(r.rows.map(function (x) { return x.emp_id; }))));
      res.json({ rows: r.rows.map(function (x) { const o = rowOut(x, st); o.keka_code = kk[x.emp_id + '|' + x.work_date] || null; o.manager_email = MANAGERS.get(x.emp_id) || null; o.l2_mine = isMgr(ctx.role) && l2Mine(x, ctx.email); return o; }) });
    } catch (e) { fail(res, 'rows')(e); }
  });

  // Edit one row: actual working minutes (override), extra minutes, OT minutes, status, remarks.
  app.patch(BASE + '/api/row', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    const b = req.body || {};
    if (!DATE_RE.test(String(b.date || '')) || !b.emp_id) return res.status(400).json({ error: 'date and emp_id are required.' });
    const sets = {}; const bad = [];
    Object.keys(b.fields || {}).forEach(function (k) {
      let v = b.fields[k];
      if (k === 'status_override') { v = v ? String(v) : null; if (v && STATUSES.indexOf(v) < 0) return bad.push(k); }
      else if (k === 'extra_mins') { v = Number(v) || 0; if (v < 0 || v > 1440) return bad.push(k); }
      else if (k === 'ot_override' || k === 'actual_override') { v = (v === '' || v == null) ? null : Number(v); if (v != null && (!isFinite(v) || v < 0 || v > 1440)) return bad.push(k); }
      else if (k === 'remarks') v = String(v || '').slice(0, 500);
      else if (k === 'tl_email') { v = String(v || '').trim().toLowerCase(); if (!ROLES.has(v)) return bad.push(k); }
      else if (COUNT_FIELDS.indexOf(k) >= 0) { if (!isMgr(ctx.role)) return bad.push(k + ' (managers only)'); v = (v === '' || v == null) ? null : Math.round(Number(v)); if (v != null && (!isFinite(v) || v < 0 || v > 1e6)) return bad.push(k); }
      else return bad.push(k);
      sets[k] = v;
    });
    if (bad.length) return res.status(400).json({ error: 'Cannot change: ' + bad.join(', ') });
    if (!Object.keys(sets).length) return res.status(400).json({ error: 'Nothing to change.' });
    const client = await ctx.p.connect();
    try {
      await client.query('BEGIN');
      const cur = (await client.query('SELECT * FROM throughput.daily WHERE work_date = $1 AND emp_id = $2 FOR UPDATE', [b.date, b.emp_id])).rows[0];
      if (!cur) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Row not found.' }); }
      if ('tl_email' in sets) sets.tl_source = 'manual';
      if (!mayEdit(ctx, cur)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: cur.source === 'sheet' ? 'Rows from the old sheet cannot be changed.' : cur.l2 ? 'This day is with the manager (L2). Only a manager can change it now.' : 'This day is approved. Only a manager can change it now.' });
      }
      const diff = {};
      // work counts go into count_override (Metabase's numbers stay in their columns)
      const co = Object.assign({}, cur.count_override || {});
      COUNT_FIELDS.forEach(function (k) {
        if (!(k in sets)) return;
        diff[k] = [co[k] != null ? co[k] : Number(cur[k]), sets[k] == null ? Number(cur[k]) : sets[k]];
        if (sets[k] == null) delete co[k]; else co[k] = sets[k];
        delete sets[k];
      });
      if (Object.keys(diff).length) sets.count_override = Object.keys(co).length ? JSON.stringify(co) : null;
      // the first edit of an old sheet row keeps what the sheet said for status and OT, then follows the page's rules
      if (cur.source === 'sheet' && !cur.sheet_edited) {
        const sh = cur.sheet || {};
        sets.sheet_edited = true;
        if (!('status_override' in sets) && STATUSES.indexOf(sh.status) >= 0) sets.status_override = sh.status;
        if (!('ot_override' in sets) && sh.ot != null) sets.ot_override = sh.ot;
      }
      const keys = Object.keys(sets);
      keys.forEach(function (k) { if (k !== 'count_override' && k !== 'sheet_edited') diff[k] = [cur[k] == null ? null : (k === 'extra_mins' || k === 'ot_override' || k === 'actual_override' ? Number(cur[k]) : cur[k]), sets[k]]; });
      await client.query('UPDATE throughput.daily SET ' + keys.map(function (k, i) { return k + ' = $' + (i + 3); }).join(', ') +
        ', updated_by = $' + (keys.length + 3) + ', updated_at = now() WHERE work_date = $1 AND emp_id = $2',
        [b.date, b.emp_id].concat(keys.map(function (k) { return sets[k]; }), [ctx.email]));
      await audit(client, ctx.email, b.date, b.emp_id, cur.source === 'sheet' ? 'edit (old sheet row)' : cur.approved ? 'edit after approval' : cur.l2 ? 'edit at L2' : 'edit', diff);
      await client.query('COMMIT');
      if ('remarks' in sets) slackTags(config, ctx, b.date, cur, sets.remarks).catch(function (e) { console.warn('[throughput] slack tag: ' + e.message); });
      const st = await getSettings(ctx.p);
      const r = (await ctx.p.query('SELECT *, work_date::text AS work_date FROM throughput.daily WHERE work_date = $1 AND emp_id = $2', [b.date, b.emp_id])).rows[0];
      res.json({ ok: true, row: rowOut(r, st) });
    } catch (e) { await client.query('ROLLBACK').catch(function () {}); fail(res, 'edit')(e); } finally { client.release(); }
  });

  // Read one row's window now (after a row is added or its time changes), when the window has started.
  async function readRowNow(ctx, date, emp) {
    const st = await getSettings(ctx.p);
    await materialize(ctx.p, [date], st, ctx.email);
    const a = (await assignments(ctx.p, date, st)).find(function (x) { return x.emp_id === emp; });
    if (a && live.configured(config) && a.from <= Date.now()) enqueue(config, live, { dates: [date], only: new Set([a.from + '-' + a.to]), who: ctx.email, why: 'row time' });
  }

  // Add a row for someone with no row that day (e.g. called in on an off day): person, team, time, Shift TL, status.
  app.post(BASE + '/api/row/add', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    const b = req.body || {};
    const date = String(b.date || ''), emp = String(b.emp_id || '').trim(), team = String(b.team || ''), tl = String(b.tl_email || '').trim().toLowerCase();
    if (!DATE_RE.test(date) || !emp) return res.status(400).json({ error: 'Pick a date and a person.' });
    if (TEAMS.indexOf(team) < 0) return res.status(400).json({ error: 'Pick a team.' });
    if (!TIME_RE.test(String(b.start || '')) || !TIME_RE.test(String(b.end || '')) || b.start === b.end) return res.status(400).json({ error: 'Start and end must be HH:MM and different.' });
    if (!ROLES.has(tl)) return res.status(400).json({ error: 'Pick a Shift TL.' });
    const status = b.status ? String(b.status) : null;
    if (status && STATUSES.indexOf(status) < 0) return res.status(400).json({ error: 'Unknown status ' + status });
    try {
      const st = await getSettings(ctx.p);
      if (date < st.auto_from) return res.status(400).json({ error: 'Days before ' + st.auto_from + ' come from the old sheet.' });
      if (date > addDays(todayIst(), 1)) return res.status(400).json({ error: 'Add rows up to tomorrow only.' });
      const who = (await ctx.p.query('SELECT emp_id, name, email FROM throughput.people WHERE emp_id = $1', [emp])).rows[0];
      if (!who) return res.status(404).json({ error: 'Person ' + emp + ' not found.' });
      const s = toH(b.start); let e = toH(b.end); if (e <= s) e += 24;
      const r = await ctx.p.query(
        "INSERT INTO throughput.daily (work_date, emp_id, source, name, email, team, shift, shift_time, shift_start, tl_email, tl_source, window_from, window_to, day_start, day_end, manual_add, status_override, updated_by, updated_at) " +
        "VALUES ($1,$2,'auto',$3,$4,$5,'Added',$6,$7,$8,'manual',$9,$10,$11,$12,true,$13,$14,now()) ON CONFLICT (work_date, emp_id) DO NOTHING",
        [date, emp, who.name, who.email, team, t12(b.start) + ' – ' + t12(b.end), s, tl, new Date(istMs(date, s - st.buffer_before)), new Date(istMs(date, e + st.buffer_after)), b.start, b.end, status, ctx.email]);
      if (!r.rowCount) return res.status(409).json({ error: who.name + ' already has a row on ' + date + '. Change that row\u2019s shift time for the day instead.' });
      await audit(ctx.p, ctx.email, date, emp, 'row added', { team: team, start: b.start, end: b.end, tl: tl, status: status });
      await readRowNow(ctx, date, emp);
      const row = (await ctx.p.query('SELECT *, work_date::text AS work_date FROM throughput.daily WHERE work_date = $1 AND emp_id = $2', [date, emp])).rows[0];
      res.json({ ok: true, row: rowOut(row, st) });
    } catch (e) { fail(res, 'row add')(e); }
  });

  // One row's shift time for that day only (the roster stays); start/end null goes back to the roster's time.
  app.post(BASE + '/api/row/day-time', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    const b = req.body || {};
    const date = String(b.date || ''), emp = String(b.emp_id || '').trim();
    const reset = b.start == null && b.end == null;
    if (!DATE_RE.test(date) || !emp) return res.status(400).json({ error: 'date and emp_id are required.' });
    if (!reset && (!TIME_RE.test(String(b.start || '')) || !TIME_RE.test(String(b.end || '')) || b.start === b.end)) return res.status(400).json({ error: 'Start and end must be HH:MM and different.' });
    try {
      const cur = (await ctx.p.query('SELECT * FROM throughput.daily WHERE work_date = $1 AND emp_id = $2', [date, emp])).rows[0];
      if (!cur) return res.status(404).json({ error: 'Row not found.' });
      if (cur.source === 'sheet') return res.status(400).json({ error: 'Rows from the old sheet have no shift window.' });
      if (cur.approved || cur.l2) return res.status(403).json({ error: 'This day is approved or with the manager. Take the approval back first.' });
      if (!mayEdit(ctx, cur)) return res.status(403).json({ error: 'You cannot change this row.' });
      if (reset && cur.manual_add) return res.status(400).json({ error: 'This row was added by hand and has no roster time. Remove the row instead.' });
      await ctx.p.query('UPDATE throughput.daily SET day_start = $3, day_end = $4, updated_by = $5, updated_at = now() WHERE work_date = $1 AND emp_id = $2',
        [date, emp, reset ? null : b.start, reset ? null : b.end, ctx.email]);
      // back to the roster: let the roster set the TL again
      if (reset && cur.tl_source === 'manual' && cur.day_start) await ctx.p.query("UPDATE throughput.daily SET tl_source = NULL WHERE work_date = $1 AND emp_id = $2", [date, emp]);
      await audit(ctx.p, ctx.email, date, emp, reset ? 'day time removed' : 'day time', { from: cur.day_start ? [cur.day_start, cur.day_end] : cur.shift_time, to: reset ? null : [b.start, b.end] });
      await readRowNow(ctx, date, emp);
      const st = await getSettings(ctx.p);
      const row = (await ctx.p.query('SELECT *, work_date::text AS work_date FROM throughput.daily WHERE work_date = $1 AND emp_id = $2', [date, emp])).rows[0];
      res.json({ ok: true, row: rowOut(row, st) });
    } catch (e) { fail(res, 'day time')(e); }
  });

  // Remove a row that was added by hand (not approved yet).
  app.post(BASE + '/api/row/remove', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    const b = req.body || {};
    try {
      const cur = (await ctx.p.query('SELECT * FROM throughput.daily WHERE work_date = $1 AND emp_id = $2', [String(b.date || ''), String(b.emp_id || '')])).rows[0];
      if (!cur || !cur.manual_add) return res.status(404).json({ error: 'Only rows added by hand can be removed.' });
      if ((cur.approved || cur.l2) && !isMgr(ctx.role)) return res.status(403).json({ error: 'This day is approved. Only a manager can remove it.' });
      await ctx.p.query('DELETE FROM throughput.daily WHERE work_date = $1 AND emp_id = $2 AND manual_add', [b.date, b.emp_id]);
      await audit(ctx.p, ctx.email, b.date, b.emp_id, 'row removed', { team: cur.team, time: cur.shift_time });
      res.json({ ok: true });
    } catch (e) { fail(res, 'row remove')(e); }
  });

  // Approve rows [{date, emp_id}] (TL: own team; manager: anyone). A TL's approval of a row whose remarks tag
  // someone goes to L2 for a manager. Taking an approval (or L2) back: managers only.
  app.post(BASE + '/api/approve', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    const items = Array.isArray(req.body && req.body.items) ? req.body.items.slice(0, 5000) : [];
    const approve = !(req.body && req.body.approve === false);
    if (!items.length) return res.status(400).json({ error: 'No rows given.' });
    const st = approve || isMgr(ctx.role) ? null : await getSettings(ctx.p);
    const client = await ctx.p.connect();
    let done = 0, toL2 = 0; const skipped = [], sentL2 = [];
    try {
      await client.query('BEGIN');
      for (const it of items) {
        if (!DATE_RE.test(String(it.date || '')) || !it.emp_id) continue;
        const cur = (await client.query('SELECT source, tl_email, approved, approved_by, approved_at, l2, l1_by, l1_at, remarks, extra_mins, team FROM throughput.daily WHERE work_date = $1 AND emp_id = $2 FOR UPDATE', [it.date, it.emp_id])).rows[0];
        if (!cur || !(approve ? mayApprove(ctx, cur) : isMgr(ctx.role) ? mayApprove(ctx, cur) : tlMayUndo(ctx, cur, st))) { skipped.push(it.emp_id + ' ' + it.date); continue; }
        if (!approve) {
          if (!cur.approved && !cur.l2) continue;
          // a TL's undo keeps the row's numbers: Sync does not read it again (kept); a manager's undo leaves that as it was
          await client.query('UPDATE throughput.daily SET approved = false, approved_by = NULL, approved_at = NULL, l2 = false, updated_by = $3, updated_at = now()' +
            (isMgr(ctx.role) ? '' : ', kept = true') + ' WHERE work_date = $1 AND emp_id = $2', [it.date, it.emp_id, ctx.email]);
          await audit(client, ctx.email, it.date, it.emp_id, isMgr(ctx.role) ? 'unapprove' : 'unapprove (TL, own approval)', null);
          done++; continue;
        }
        if (cur.approved) continue;
        if (!isMgr(ctx.role)) {
          if (cur.l2) continue;   // already with the manager
          const tagged = taggedStaff(cur.remarks, true).length > 0, extra = Number(cur.extra_mins) > 0;
          if (tagged || extra) {
            await client.query('UPDATE throughput.daily SET l2 = true, l1_by = $3, l1_at = now(), data_changed = false WHERE work_date = $1 AND emp_id = $2', [it.date, it.emp_id, ctx.email]);
            await audit(client, ctx.email, it.date, it.emp_id, 'approve (L1) - sent to manager, ' + [tagged ? 'remark tags a manager' : '', extra ? 'extra minutes added' : ''].filter(Boolean).join(' and '), { remarks: cur.remarks, extra_mins: Number(cur.extra_mins) });
            toL2++; sentL2.push({ emp_id: it.emp_id, team: cur.team, remarks: cur.remarks }); continue;
          }
        }
        await client.query('UPDATE throughput.daily SET approved = true, approved_by = $3, approved_at = now(), l2 = false, data_changed = false WHERE work_date = $1 AND emp_id = $2', [it.date, it.emp_id, ctx.email]);
        await audit(client, ctx.email, it.date, it.emp_id, cur.l2 ? 'approve (L2)' : 'approve', null);
        done++;
      }
      await client.query('COMMIT');
      res.json({ ok: true, done: done, l2: toL2, skipped: skipped });
      if (sentL2.length) slackL2Now(config, ctx, sentL2).catch(function (e) { console.warn('[throughput] slack l2 now: ' + e.message); });
    } catch (e) { await client.query('ROLLBACK').catch(function () {}); fail(res, 'approve')(e); } finally { client.release(); }
  });

  // Days with rows not approved yet, shown from the day after (the bell). TL: own team, L2 rows included
  // (a day stays pending for the TL until the manager approves it).
  // Also: days in the last 14 whose status does not match Keka, for the person's reporting manager (or, with no
  // manager set, the day's Shift TL).
  app.get(BASE + '/api/pending', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const ctx = need(req, res); if (!ctx) return;
    const today = todayIst();
    // Each person gets only what is theirs to act on. Manager: rows at L2 waiting for them (l2For: tagged, else
    // team owner, else reporting manager, else every manager). TL: their own Shift TL days not approved yet. Both: rows not approved
    // yet whose remarks tag them (@first.last; for a manager only rows not at L2, those are in the first list), and
    // Keka mismatches of the people who report to them (with no manager set, the day's Shift TL).
    const args = [today];
    let where = "source = 'auto' AND NOT approved AND work_date < $1::date";
    if (isMgr(ctx.role)) where += ' AND l2';
    else { args.push(ctx.email); where += ' AND lower(tl_email) = $2'; }
    const tagRe = '(^|[[:space:](,])@' + ctx.email.split('@')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^A-Za-z0-9_.-]|[.]($|[^A-Za-z0-9_-]))';   // a full stop after the name still counts
    try {
      let days;
      if (isMgr(ctx.role)) {
        const by = {};
        (await ctx.p.query('SELECT work_date::text AS date, emp_id, name, team, remarks, l2 FROM throughput.daily WHERE ' + where + ' ORDER BY work_date DESC, name', args)).rows
          .filter(function (x) { return l2Mine(x, ctx.email); })
          .forEach(function (x) { const d = by[x.date] = by[x.date] || { date: x.date, count: 0, l2: 0, names: [] }; d.count++; d.l2++; if (d.names.length < 6) d.names.push(x.name); });
        days = Object.keys(by).sort().reverse().slice(0, 60).map(function (k) { return by[k]; });
      } else {
        days = (await ctx.p.query('SELECT work_date::text AS date, count(*)::int AS count, count(*) FILTER (WHERE l2)::int AS l2 FROM throughput.daily WHERE ' + where +
          ' GROUP BY work_date ORDER BY work_date DESC LIMIT 60', args)).rows;
      }
      const tagged = (await ctx.p.query("SELECT work_date::text AS date, emp_id, name, tl_email, remarks, l2, updated_by FROM throughput.daily WHERE source = 'auto' AND NOT approved AND work_date >= $1::date AND remarks ~* $2" +
        (isMgr(ctx.role) ? ' AND NOT l2' : '') + ' ORDER BY work_date DESC, name LIMIT 100', [addDays(today, -30), tagRe])).rows;
      const st = await getSettings(ctx.p), from = addDays(today, -13);
      const rows = (await ctx.p.query("SELECT *, work_date::text AS work_date FROM throughput.daily WHERE source = 'auto' AND synced_at IS NOT NULL AND work_date BETWEEN $1::date AND $2::date", [from, today])).rows
        .filter(function (x) { const m = MANAGERS.get(x.emp_id); return m === ctx.email || (!m && String(x.tl_email || '').toLowerCase() === ctx.email); });
      const kk = await kekaCodes(config, from, today, Array.from(new Set(rows.map(function (x) { return x.emp_id; }))));
      const kd = {};
      rows.forEach(function (x) {
        const code = kk[x.emp_id + '|' + x.work_date];
        if (!code || !kekaMismatch(rowOut(x, st).status, code)) return;
        const d = kd[x.work_date] = kd[x.work_date] || { date: x.work_date, count: 0, names: [] };
        d.count++; if (d.names.length < 6) d.names.push(x.name);
      });
      res.json({
        days: days.map(function (x) { return { date: x.date, count: x.count, l2: x.l2, names: x.names || null }; }),
        tagged: tagged.map(function (x) { return { date: x.date, emp_id: x.emp_id, name: x.name, tl_email: x.tl_email, remarks: x.remarks, l2: x.l2, by: x.updated_by }; }),
        keka: Object.keys(kd).sort().reverse().map(function (k) { return kd[k]; })
      });
    } catch (e) { fail(res, 'pending')(e); }
  });

  // Reporting manager of a person (managers/admin); '' clears it.
  app.put(BASE + '/api/people/:emp', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    if (!isMgr(ctx.role)) return res.status(403).json({ error: 'Only a manager can change who someone reports to.' });
    const m = String((req.body && req.body.manager_email) || '').trim().toLowerCase();
    if (m && !ROLES.has(m)) return res.status(400).json({ error: 'Pick someone who is on the page as TL, manager or admin.' });
    try {
      const old = (await ctx.p.query('SELECT manager_email FROM throughput.people WHERE emp_id = $1', [req.params.emp])).rows[0];
      if (!old) return res.status(404).json({ error: 'No one with that EMP ID.' });
      await ctx.p.query('UPDATE throughput.people SET manager_email = $2, updated_by = $3, updated_at = now() WHERE emp_id = $1', [req.params.emp, m || null, ctx.email]);
      await audit(ctx.p, ctx.email, null, req.params.emp, 'reporting manager', { old: old.manager_email, new: m || null });
      await refreshRoles(config);
      res.json({ ok: true });
    } catch (e) { fail(res, 'people put')(e); }
  });

  app.get(BASE + '/api/history', function (req, res) {
    res.set('Cache-Control', 'no-store');
    const ctx = need(req, res); if (!ctx) return;
    const date = String(req.query.date || ''), emp = String(req.query.emp_id || '');
    if (!DATE_RE.test(date) || !emp) return res.status(400).json({ error: 'date and emp_id are required.' });
    ctx.p.query('SELECT tl_email, emp_id FROM throughput.daily WHERE work_date = $1 AND emp_id = $2', [date, emp]).then(function (r) {
      if (!r.rows[0]) return res.status(404).json({ error: 'Row not found.' });
      return ctx.p.query('SELECT at, by_email, action, detail FROM throughput.audit WHERE work_date = $1 AND emp_id = $2 ORDER BY at DESC LIMIT 200', [date, emp])
        .then(function (a) { res.json({ items: a.rows }); });
    }).catch(fail(res, 'history'));
  });

  /* ----- roster ----- */

  function rosterOut(r, ctx) {
    const x = rosterRow(r);
    // Everyone with access sees the whole roster: the Shift TL of a day comes from the TL roster, not from this list.
    return { id: String(x.id), from: x.from_date, to: x.to_date, status: x.status, shifts: x.shifts || {}, team_ranges: x.team_ranges, people: x.people || [], sundays: x.sundays || {},
      closed_by: x.closed_by, closed_at: x.closed_at, updated_by: x.updated_by, updated_at: x.updated_at };
  }

  app.get(BASE + '/api/rosters', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const ctx = need(req, res); if (!ctx) return;
    try {
      const people = (await ctx.p.query('SELECT emp_id, name, email, default_tl, lower(manager_email) AS manager_email FROM throughput.people ORDER BY name')).rows;
      const byId = new Map(people.map(function (p) { return [p.emp_id, p]; }));
      const rs = (await ctx.p.query('SELECT *, from_date::text AS from_date, to_date::text AS to_date FROM throughput.rosters r ORDER BY r.from_date DESC, r.id DESC LIMIT 60')).rows;
      res.json({
        rosters: rs.map(function (r) {
          const o = rosterOut(r, ctx);
          o.people = o.people.map(function (p) { const m = byId.get(p.emp_id) || {}; return Object.assign({ name: m.name || p.emp_id, email: m.email || '', manager_email: m.manager_email || null }, p); });
          return o;
        }),
        people: people
      });
    } catch (e) { fail(res, 'rosters')(e); }
  });

  // Create (no id) or change a roster. TLs and managers both edit; only managers/admin change past days.
  app.put(BASE + '/api/rosters', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    const b = req.body || {};
    if (!DATE_RE.test(String(b.from || '')) || !DATE_RE.test(String(b.to || '')) || b.from > b.to) return res.status(400).json({ error: 'Pick a From date on or before the To date.' });
    const shifts = {};
    for (const t of Object.keys(b.shifts || {})) {
      if (TEAMS.indexOf(t) < 0) return res.status(400).json({ error: 'Unknown team ' + t });
      shifts[t] = {};
      for (const s of Object.keys(b.shifts[t] || {})) {
        const v = b.shifts[t][s];
        if (!Array.isArray(v) || !TIME_RE.test(v[0]) || !TIME_RE.test(v[1]) || v[0] === v[1]) return res.status(400).json({ error: 'Shift times must be HH:MM, start and end different.' });
        shifts[t][String(s).slice(0, 20)] = [v[0], v[1]];
      }
    }
    const client = await ctx.p.connect();
    try {
      await client.query('BEGIN');
      const known = new Map((await client.query('SELECT emp_id, email FROM throughput.people')).rows.map(function (x) { return [x.emp_id, x]; }));
      const sent = [];
      for (const p of (Array.isArray(b.people) ? b.people : [])) {
        const e = { emp_id: String(p.emp_id || '').trim(), team: String(p.team || ''), shift: String(p.shift || ''), tl_email: String(p.tl_email || '').trim().toLowerCase() };
        if (!known.has(e.emp_id)) {
          // a new joiner: needs a name and email once
          const em = String(p.email || '').trim().toLowerCase(), nm = String(p.name || '').trim();
          if (!/^E\d+$/.test(e.emp_id) || em.indexOf('@') < 1 || !nm) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'New person ' + (e.emp_id || '?') + ' needs an EMP ID like E1234, a name and an email.' }); }
          await client.query('INSERT INTO throughput.people (emp_id, name, email, default_tl, updated_by) VALUES ($1,$2,$3,$4,$5)', [e.emp_id, nm, em, e.tl_email, ctx.email]);
          known.set(e.emp_id, { emp_id: e.emp_id, email: em });
        }
        if (TEAMS.indexOf(e.team) < 0 || !(shifts[e.team] || {})[e.shift] || e.tl_email.indexOf('@') < 1) { await client.query('ROLLBACK'); return res.status(400).json({ error: e.emp_id + ': pick a team, a shift time of that team and a Shift TL.' }); }
        if (sent.some(function (x) { return x.emp_id === e.emp_id; })) { await client.query('ROLLBACK'); return res.status(400).json({ error: e.emp_id + ' is in this roster twice.' }); }
        sent.push(e);
      }
      let people = sent, old = null;
      if (b.id) {
        old = (await client.query('SELECT * FROM throughput.rosters WHERE id = $1 FOR UPDATE', [Number(b.id)])).rows[0];
        if (!old) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Roster not found.' }); }
        // TLs change closed rosters too, but only from today on; past days stay as they were
        if (old.status !== 'draft' && !isMgr(ctx.role) && !(DATE_RE.test(String(b.apply_from || '')) && b.apply_from >= todayIst())) { await client.query('ROLLBACK'); return res.status(403).json({ error: 'Pick a date from today on for this change. Only a manager or admin can change past days.' }); }
        const oldFrom = old.from_date.toISOString().slice(0, 10), oldTo = old.to_date.toISOString().slice(0, 10);
        const from = String(b.apply_from || '');
        if (DATE_RE.test(from) && from < todayIst() && !isMgr(ctx.role)) { await client.query('ROLLBACK'); return res.status(403).json({ error: 'Only a manager or admin can change past days.' }); }
        if (old.status === 'closed' && DATE_RE.test(from) && from > oldFrom && from <= oldTo) {
          // a closed roster changed from a date on: it ends the day before, and the change becomes a new closed roster
          const next = { from_date: from, to_date: b.to, team_ranges: clipRanges(b.team_ranges, from, b.to), people: people };
          const clash = await rosterClash(client, next, [old.id]);
          if (clash) { await client.query('ROLLBACK'); return res.status(409).json({ error: clash }); }
          await client.query('UPDATE throughput.rosters SET to_date = $2, team_ranges = $3, updated_by = $4, updated_at = now() WHERE id = $1',
            [old.id, addDays(from, -1), JSON.stringify(clipRanges(old.team_ranges, oldFrom, addDays(from, -1))), ctx.email]);
          // day plans (Sundays) on or after the split go with the new roster
          const plans = old.sundays || {}, keep = {}, moveOn = {};
          Object.keys(plans).forEach(function (d) { if (d >= from) moveOn[d] = plans[d]; else keep[d] = plans[d]; });
          await client.query('UPDATE throughput.rosters SET sundays = $2 WHERE id = $1', [old.id, JSON.stringify(keep)]);
          const ins = await client.query("INSERT INTO throughput.rosters (from_date, to_date, status, shifts, team_ranges, people, sundays, created_by, updated_by, closed_by, closed_at) VALUES ($1,$2,'closed',$3,$4,$5,$7,$6,$6,$6, now()) RETURNING id",
            [from, b.to, JSON.stringify(shifts), JSON.stringify(next.team_ranges), JSON.stringify(people), ctx.email, JSON.stringify(moveOn)]);
          await audit(client, ctx.email, null, null, 'roster change from ' + from, { old: old.id, new: ins.rows[0].id, to: b.to, people: people.length });
          await client.query('COMMIT');
          const st = await getSettings(ctx.p);
          const rows = await materialize(ctx.p, dateList(from, b.to > oldTo ? b.to : oldTo, 93), st, ctx.email);
          return res.json({ ok: true, id: String(ins.rows[0].id), rows: rows });
        }
        if (old.status === 'closed') {
          const clash = await rosterClash(client, { from_date: b.from, to_date: b.to, team_ranges: b.team_ranges, people: people }, [old.id]);
          if (clash) { await client.query('ROLLBACK'); return res.status(409).json({ error: clash }); }
        }
        await client.query('UPDATE throughput.rosters SET from_date = $2, to_date = $3, shifts = $4, team_ranges = $5, people = $6, updated_by = $7, updated_at = now() WHERE id = $1',
          [old.id, b.from, b.to, JSON.stringify(shifts), JSON.stringify(b.team_ranges || null), JSON.stringify(people), ctx.email]);
        if (old.status === 'closed') {
          await audit(client, ctx.email, null, null, 'roster edit (closed)', { id: old.id, from: b.from, to: b.to, people: people.length });
          await client.query('COMMIT');
          const lo = oldFrom < b.from ? oldFrom : b.from, hi = oldTo > b.to ? oldTo : b.to;
          const rows = await materialize(ctx.p, dateList(lo, hi, 93), await getSettings(ctx.p), ctx.email);
          return res.json({ ok: true, rows: rows });
        }
      } else {
        await client.query("INSERT INTO throughput.rosters (from_date, to_date, status, shifts, team_ranges, people, created_by, updated_by) VALUES ($1,$2,'draft',$3,$4,$5,$6,$6)",
          [b.from, b.to, JSON.stringify(shifts), JSON.stringify(b.team_ranges || null), JSON.stringify(people), ctx.email]);
      }
      await audit(client, ctx.email, null, null, b.id ? 'roster edit' : 'roster create', { id: b.id || null, from: b.from, to: b.to, people: people.length });
      await client.query('COMMIT');
      res.json({ ok: true });
    } catch (e) { await client.query('ROLLBACK').catch(function () {}); fail(res, 'roster put')(e); } finally { client.release(); }
  });

  // A roster's day plan (Sundays, or another low-staff day): its own shift times and who works; everyone else in the
  // roster is off that day. Body { date, plan: { shifts, people } | null (back to the normal roster), from_date (move) }.
  // TLs change today on; managers/admin any day.
  app.put(BASE + '/api/rosters/:id/day', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    const b = req.body || {};
    const date = String(b.date || ''), moveFrom = b.from_date ? String(b.from_date) : null;
    if (!DATE_RE.test(date) || (moveFrom && !DATE_RE.test(moveFrom))) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
    const t = todayIst();
    if (!isMgr(ctx.role) && (date < t || (moveFrom && moveFrom < t))) return res.status(403).json({ error: 'Only a manager or admin can change a day before today.' });
    let plan = null;
    if (b.plan) {
      const shifts = {};
      for (const tm of Object.keys(b.plan.shifts || {})) {
        if (TEAMS.indexOf(tm) < 0) return res.status(400).json({ error: 'Unknown team ' + tm });
        shifts[tm] = {};
        for (const sk of Object.keys(b.plan.shifts[tm] || {})) {
          const v = b.plan.shifts[tm][sk];
          if (!Array.isArray(v) || !TIME_RE.test(v[0]) || !TIME_RE.test(v[1]) || v[0] === v[1]) return res.status(400).json({ error: 'Shift times must be HH:MM, start and end different.' });
          shifts[tm][String(sk).slice(0, 20)] = [v[0], v[1]];
        }
      }
      const seen = new Set(), ppl = [];
      for (const p of (Array.isArray(b.plan.people) ? b.plan.people : [])) {
        const e = { emp_id: String(p.emp_id || '').trim(), team: String(p.team || ''), shift: String(p.shift || '') };
        if (!(shifts[e.team] || {})[e.shift]) return res.status(400).json({ error: e.emp_id + ': pick a shift of that team.' });
        if (seen.has(e.emp_id)) return res.status(400).json({ error: e.emp_id + ' is on this day twice.' });
        seen.add(e.emp_id); ppl.push(e);
      }
      plan = { shifts: shifts, people: ppl };
    }
    const client = await ctx.p.connect();
    try {
      await client.query('BEGIN');
      const r = (await client.query('SELECT id, status, from_date::text AS f, to_date::text AS t, sundays FROM throughput.rosters WHERE id = $1 FOR UPDATE', [Number(req.params.id)])).rows[0];
      if (!r) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Roster not found.' }); }
      if (date < r.f || date > r.t) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Pick a date inside this roster (' + r.f + ' – ' + r.t + ').' }); }
      const plans = Object.assign({}, r.sundays || {});
      if (plan) {
        const known = new Set((await client.query('SELECT emp_id FROM throughput.people')).rows.map(function (x) { return x.emp_id; }));
        const bad = plan.people.filter(function (p) { return !known.has(p.emp_id); });
        if (bad.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Unknown person ' + bad[0].emp_id }); }
      }
      if (moveFrom && moveFrom !== date) {
        if (plans[date]) { await client.query('ROLLBACK'); return res.status(409).json({ error: date + ' already has its own plan. Change that day instead.' }); }
        delete plans[moveFrom];
      }
      if (plan) plans[date] = plan; else delete plans[date];
      await client.query('UPDATE throughput.rosters SET sundays = $2, updated_by = $3, updated_at = now() WHERE id = $1', [r.id, JSON.stringify(plans), ctx.email]);
      await audit(client, ctx.email, date, null, plan ? 'day plan' : 'day plan removed', { roster: r.id, from_date: moveFrom, people: plan ? plan.people.length : null });
      await client.query('COMMIT');
      let rows = null;
      if (r.status === 'closed') {
        const st = await getSettings(ctx.p);
        rows = await materialize(ctx.p, moveFrom && moveFrom !== date ? [moveFrom, date] : [date], st, ctx.email);
        if (live.configured(config) && date <= t) enqueue(config, live, { dates: [date], who: ctx.email, why: 'day plan' });
      }
      res.json({ ok: true, rows: rows });
    } catch (e) { await client.query('ROLLBACK').catch(function () {}); fail(res, 'day plan')(e); } finally { client.release(); }
  });

  // Close (TL / manager): from then on its days are read with it. Two closed rosters may not cover one team's day twice.
  app.post(BASE + '/api/rosters/:id/close', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    try {
      const r = (await ctx.p.query('SELECT *, from_date::text AS from_date, to_date::text AS to_date FROM throughput.rosters WHERE id = $1', [Number(req.params.id)])).rows[0];
      if (!r) return res.status(404).json({ error: 'Roster not found.' });
      if (r.status !== 'draft') return res.status(409).json({ error: 'Already closed.' });
      if (!(r.people || []).length) return res.status(400).json({ error: 'Put at least one person in the roster first.' });
      if (r.from_date < todayIst() && !isMgr(ctx.role)) return res.status(403).json({ error: 'This roster starts before today. Only a manager or admin can close it, or change its From date to today.' });
      const clash = await rosterClash(ctx.p, r, [r.id]);
      if (clash) return res.status(409).json({ error: clash });
      await ctx.p.query("UPDATE throughput.rosters SET status = 'closed', closed_by = $2, closed_at = now() WHERE id = $1", [r.id, ctx.email]);
      await audit(ctx.p, ctx.email, null, null, 'roster close', { id: r.id, from: r.from_date, to: r.to_date });
      // rows for the whole range now; then read the days that have already started
      const st = await getSettings(ctx.p);
      const made = await materialize(ctx.p, dateList(r.from_date, r.to_date, 62), st, ctx.email);
      const t = todayIst();
      if (live.configured(config) && r.from_date <= t) enqueue(config, live, { dates: dateList(r.from_date > addDays(t, -6) ? r.from_date : addDays(t, -6), r.to_date < t ? r.to_date : t, 7), who: ctx.email, why: 'roster closed' });
      res.json({ ok: true, rows: made });
    } catch (e) { fail(res, 'roster close')(e); }
  });

  app.post(BASE + '/api/rosters/:id/reopen', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    if (!isMgr(ctx.role)) return res.status(403).json({ error: 'Only a manager can reopen a roster.' });
    try {
      const r = await ctx.p.query("UPDATE throughput.rosters SET status = 'draft', closed_by = NULL, closed_at = NULL, updated_by = $2, updated_at = now() WHERE id = $1 AND status = 'closed'", [Number(req.params.id), ctx.email]);
      if (!r.rowCount) return res.status(404).json({ error: 'No closed roster with that id.' });
      await audit(ctx.p, ctx.email, null, null, 'roster reopen', { id: Number(req.params.id) });
      res.json({ ok: true });
    } catch (e) { fail(res, 'roster reopen')(e); }
  });

  // Delete: TLs and managers delete a draft; only managers/admin delete a closed one. Rows not read, edited or approved yet go with it.
  app.delete(BASE + '/api/rosters/:id', async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    if (!isMgr(ctx.role) && ctx.role !== 'tl') return res.status(403).json({ error: 'Only a TL or manager can delete a roster.' });
    try {
      const r = (await ctx.p.query('SELECT id, status, from_date::text AS f, to_date::text AS t FROM throughput.rosters WHERE id = $1', [Number(req.params.id)])).rows[0];
      if (!r) return res.status(404).json({ error: 'Roster not found.' });
      if (r.status !== 'draft' && !isMgr(ctx.role)) return res.status(403).json({ error: 'Only a manager or admin can delete a closed roster.' });
      await ctx.p.query('DELETE FROM throughput.rosters WHERE id = $1', [r.id]);
      await audit(ctx.p, ctx.email, null, null, 'roster delete', { id: r.id, status: r.status, from: r.f, to: r.t });
      const rows = r.status === 'draft' ? null : await materialize(ctx.p, dateList(r.f, r.t, 93), await getSettings(ctx.p), ctx.email);
      res.json({ ok: true, rows: rows });
    } catch (e) { fail(res, 'roster delete')(e); }
  });

  /* ----- TL roster: usual time per TL + per-day corrections (managers); live as soon as it is saved ----- */

  app.get(BASE + '/api/tl-rosters', function (req, res) {
    res.set('Cache-Control', 'no-store');
    const ctx = need(req, res); if (!ctx) return;
    ctx.p.query('SELECT id, from_date::text AS from_date, to_date::text AS to_date, slots, week, overrides, updated_by, updated_at FROM throughput.tl_rosters ORDER BY from_date DESC LIMIT 60')
      .then(function (r) { res.json({ rosters: r.rows.map(function (x) { return { id: String(x.id), from: x.from_date, to: x.to_date, slots: x.slots || [], week: x.week || {}, overrides: x.overrides || {}, updated_by: x.updated_by, updated_at: x.updated_at }; }) }); })
      .catch(fail(res, 'tl rosters'));
  });

  // Save a TL roster (managers/admin only; TLs only view it).
  // A change to one that has started applies from apply_from (default today): the old roster ends the day before.
  app.put(BASE + '/api/tl-rosters', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    const b = req.body || {};
    if (!isMgr(ctx.role)) return res.status(403).json({ error: 'Only a manager or admin can change the TL roster.' });
    if (!DATE_RE.test(String(b.from || '')) || !DATE_RE.test(String(b.to || '')) || b.from > b.to) return res.status(400).json({ error: 'Pick a From date on or before the To date.' });
    if (dateList(b.from, b.to, 93).length > 92) return res.status(400).json({ error: 'A TL roster can cover at most 92 days.' });
    const okT = function (v) { return Array.isArray(v) && TIME_RE.test(v[0]) && TIME_RE.test(v[1]) && v[0] !== v[1]; };
    const okTl = function (v) { return v === '' || ROLES.has(String(v).toLowerCase()); };
    const slots = Array.isArray(b.slots) ? b.slots : [];
    if (slots.length > 8 || !slots.every(okT)) return res.status(400).json({ error: 'Shift times must be HH:MM – HH:MM (at most 8).' });
    const week = {};
    for (const w of ['1', '2', '3', '4', '5', '6', '7']) {
      const row = ((b.week || {})[w] || []).slice(0, slots.length).map(function (v) { return String(v || '').toLowerCase(); });
      while (row.length < slots.length) row.push('');
      if (!row.every(okTl)) return res.status(400).json({ error: 'Pick TLs who are on the page as TL or manager.' });
      week[w] = row;
    }
    const overrides = {};
    for (const d of Object.keys(b.overrides || {})) {
      if (!DATE_RE.test(d) || d < b.from || d > b.to) continue;
      const o = b.overrides[d] || {}, os = Array.isArray(o.slots) ? o.slots : slots, ot = (o.tls || []).map(function (v) { return String(v || '').toLowerCase(); });
      if (!os.every(okT) || !ot.every(okTl) || ot.length !== os.length) return res.status(400).json({ error: 'The change for ' + d + ' needs a TL (or No one) and a time on every line.' });
      overrides[d] = { slots: os, tls: ot };
    }
    try {
      const today = todayIst();
      const af = DATE_RE.test(String(b.apply_from || '')) ? b.apply_from : null;
      if (af && af < today && !isMgr(ctx.role)) return res.status(403).json({ error: 'Only a manager or admin can change past days.' });
      const lo = af && af > b.from ? af : b.from;
      const clash = (await ctx.p.query('SELECT from_date::text AS f, to_date::text AS t FROM throughput.tl_rosters WHERE id <> $1 AND from_date <= $3::date AND to_date >= $2::date', [Number(b.id) || 0, lo, b.to])).rows[0];
      if (clash) return res.status(409).json({ error: 'Another TL roster already covers ' + clash.f + ' – ' + clash.t + '. Change the dates so they do not overlap.' });
      let old = null;
      if (b.id) {
        old = (await ctx.p.query('SELECT from_date::text AS from_date, to_date::text AS to_date, overrides FROM throughput.tl_rosters WHERE id = $1', [Number(b.id)])).rows[0];
        if (!old) return res.status(404).json({ error: 'TL roster not found.' });
        if (af && af > old.from_date && af <= old.to_date) {
          const keep = {}, move = {};
          Object.keys(old.overrides || {}).forEach(function (d) { if (d < af) keep[d] = old.overrides[d]; });
          Object.keys(overrides).forEach(function (d) { if (d >= af) move[d] = overrides[d]; });
          await ctx.p.query('UPDATE throughput.tl_rosters SET to_date = $2, overrides = $3, updated_by = $4, updated_at = now() WHERE id = $1', [Number(b.id), addDays(af, -1), JSON.stringify(keep), ctx.email]);
          await ctx.p.query('INSERT INTO throughput.tl_rosters (from_date, to_date, slots, week, overrides, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$6)',
            [af, b.to, JSON.stringify(slots), JSON.stringify(week), JSON.stringify(move), ctx.email]);
          await audit(ctx.p, ctx.email, null, null, 'tl roster change from ' + af, { slots: slots, week: week });
          const rows = await materialize(ctx.p, dateList(addDays(af, -1), addDays(b.to > old.to_date ? b.to : old.to_date, 1), 95), await getSettings(ctx.p), ctx.email);
          return res.json({ ok: true, rows: rows });
        }
        // a single-day change for a past date: managers/admin only
        const changedPast = Object.keys(Object.assign({}, old.overrides || {}, overrides)).some(function (d) { return d < today && JSON.stringify((old.overrides || {})[d] || null) !== JSON.stringify(overrides[d] || null); });
        if (changedPast && !isMgr(ctx.role)) return res.status(403).json({ error: 'Only a manager or admin can change past days.' });
        await ctx.p.query('UPDATE throughput.tl_rosters SET from_date = $2, to_date = $3, slots = $4, week = $5, overrides = $6, updated_by = $7, updated_at = now() WHERE id = $1',
          [Number(b.id), b.from, b.to, JSON.stringify(slots), JSON.stringify(week), JSON.stringify(overrides), ctx.email]);
      } else {
        await ctx.p.query('INSERT INTO throughput.tl_rosters (from_date, to_date, slots, week, overrides, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$6)',
          [b.from, b.to, JSON.stringify(slots), JSON.stringify(week), JSON.stringify(overrides), ctx.email]);
      }
      await audit(ctx.p, ctx.email, null, null, b.id ? 'tl roster edit' : 'tl roster create', { from: b.from, to: b.to, slots: slots.length, days: Object.keys(overrides).length });
      // rows not approved yet take the new Shift TL (a day either side: night shifts end the next morning)
      const a0 = old && old.from_date < b.from ? old.from_date : b.from, a1 = old && old.to_date > b.to ? old.to_date : b.to;
      const moved = await materialize(ctx.p, dateList(addDays(a0, -1), addDays(a1, 1), 95), await getSettings(ctx.p), ctx.email);
      res.json({ ok: true, rows: moved });
    } catch (e) { fail(res, 'tl roster put')(e); }
  });

  app.delete(BASE + '/api/tl-rosters/:id', async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    if (!isMgr(ctx.role)) return res.status(403).json({ error: 'Only a manager can change the TL roster.' });
    try {
      const r = (await ctx.p.query('DELETE FROM throughput.tl_rosters WHERE id = $1 RETURNING from_date::text AS f, to_date::text AS t', [Number(req.params.id)])).rows[0];
      if (!r) return res.status(404).json({ error: 'TL roster not found.' });
      await audit(ctx.p, ctx.email, null, null, 'tl roster delete', r);
      await materialize(ctx.p, dateList(addDays(r.f, -1), addDays(r.t, 1), 95), await getSettings(ctx.p), ctx.email);
      res.json({ ok: true });
    } catch (e) { fail(res, 'tl roster delete')(e); }
  });

  /* ----- access (admin): managers and TLs, picked from the people list ----- */

  app.get(BASE + '/api/access', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const ctx = need(req, res); if (!ctx) return;
    if (ctx.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
    try {
      const r = await ctx.p.query("SELECT a.email, a.role, COALESCE(a.name, pe.name) AS name, pe.emp_id, a.added_by, a.added_at FROM throughput.access a LEFT JOIN throughput.people pe ON lower(pe.email) = a.email WHERE a.active ORDER BY a.role, name");
      res.json({ admins: Array.from(ADMINS).map(function (e) { return { email: e, name: NAMES.get(e) || e.split('@')[0] }; }), users: r.rows });
    } catch (e) { fail(res, 'access')(e); }
  });

  // Add or change one: { emp_id } (from the people list) or { email, name } for someone not on it; role manager | tl.
  app.put(BASE + '/api/access', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    if (ctx.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
    const b = req.body || {};
    if (['manager', 'tl'].indexOf(b.role) < 0) return res.status(400).json({ error: 'Role must be Manager or TL.' });
    try {
      let email = String(b.email || '').trim().toLowerCase(), name = String(b.name || '').trim();
      if (b.emp_id) {
        const pe = (await ctx.p.query('SELECT name, email FROM throughput.people WHERE emp_id = $1', [String(b.emp_id)])).rows[0];
        if (!pe) return res.status(404).json({ error: 'No one with EMP ID ' + b.emp_id + ' in the people list.' });
        email = pe.email.toLowerCase(); name = pe.name;
      }
      if (email.indexOf('@') < 1 || !name) return res.status(400).json({ error: 'Pick a person, or give a name and an email.' });
      if (ADMINS.has(email)) return res.status(400).json({ error: email + ' is an admin already.' });
      await ctx.p.query('INSERT INTO throughput.access (email, name, role, added_by) VALUES ($1,$2,$3,$4) ON CONFLICT (email) DO UPDATE SET name = $2, role = $3, active = true, updated_by = $4, updated_at = now()',
        [email, name, b.role, ctx.email]);
      await audit(ctx.p, ctx.email, null, null, 'access ' + b.role, { email: email, name: name });
      await refreshRoles(config);
      res.json({ ok: true });
    } catch (e) { fail(res, 'access put')(e); }
  });

  app.delete(BASE + '/api/access', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    if (ctx.role !== 'admin') return res.status(403).json({ error: 'Admin only.' });
    const email = String((req.body && req.body.email) || req.query.email || '').trim().toLowerCase();
    try {
      const r = await ctx.p.query('UPDATE throughput.access SET active = false, updated_by = $2, updated_at = now() WHERE email = $1 AND active', [email, ctx.email]);
      if (!r.rowCount) return res.status(404).json({ error: 'Not on the list.' });
      await audit(ctx.p, ctx.email, null, null, 'access removed', { email: email });
      await refreshRoles(config);
      res.json({ ok: true });
    } catch (e) { fail(res, 'access delete')(e); }
  });

  // Read-only view of the Efficiency targets (kept by admins on /production-efficiency-userwise -> Targets) for Settings.
  app.get(BASE + '/api/targets', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const ctx = need(req, res); if (!ctx) return;
    try {
      const t = await targets.load(config);
      res.json({ catalog: targets.CATALOG, rows: t.rows, stored: t.stored, error: t.error });
    } catch (e) { fail(res, 'targets')(e); }
  });

  /* ----- settings, refresh, sheet ----- */

  app.put(BASE + '/api/settings', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    if (!isMgr(ctx.role)) return res.status(403).json({ error: 'Managers and admin only.' });
    try {
      const cur = await getSettings(ctx.p);
      const b = req.body || {};
      const lim = { buffer_before: [0, 6], buffer_after: [0, 6], full_from: [0, 1440], half_from: [0, 1440], day_mins: [60, 1440], ot_auto_above: [0, 1440], tl_undo_hours: [0, 720], update_before_end: [0, 120] };
      const next = Object.assign({}, cur);
      for (const k of Object.keys(lim)) {
        if (b[k] == null) continue;
        const v = Number(b[k]);
        if (!isFinite(v) || v < lim[k][0] || v > lim[k][1]) return res.status(400).json({ error: k + ' must be between ' + lim[k][0] + ' and ' + lim[k][1] + '.' });
        next[k] = v;
      }
      if (next.half_from > next.full_from) return res.status(400).json({ error: 'Half Day must start below Full Day.' });
      if (b.slack_mode != null) { if (['off', 'test', 'manual', 'on'].indexOf(b.slack_mode) < 0) return res.status(400).json({ error: 'Slack must be off, test, manual or on.' }); next.slack_mode = b.slack_mode; }
      if (b.slack_test_email != null) { const e = String(b.slack_test_email).trim().toLowerCase(); if (e && !/^[^@\s]+@[^@\s]+$/.test(e)) return res.status(400).json({ error: 'Slack test email is not an email.' }); next.slack_test_email = e; }
      if (b.slack_channel != null) { const c = String(b.slack_channel).trim(); if (c && !/^#?[a-z0-9][a-z0-9._-]{0,79}$|^[CG][A-Z0-9]{6,}$/.test(c)) return res.status(400).json({ error: 'Slack channel: give its name (#name) or ID (C…).' }); next.slack_channel = c && /^[a-z0-9]/.test(c) ? '#' + c : c; }
      if (b.team_owners && typeof b.team_owners === 'object') {
        const to = {};
        for (const t of TEAMS) {
          const e = String(b.team_owners[t] || '').trim().toLowerCase();
          if (e && !isMgr(ROLES.get(e))) return res.status(400).json({ error: 'Team owner for ' + t + ' must be a manager on the access list (' + e + ').' });
          if (e) to[t] = e;
        }
        next.team_owners = to;
      }
      if (next.slack_mode === 'test' && !next.slack_test_email) return res.status(400).json({ error: 'Give an email for Slack test mode.' });
      if (b.sheet_shift_times && typeof b.sheet_shift_times === 'object') {
        const sst = {};
        for (const k of Object.keys(b.sheet_shift_times)) {
          const v = b.sheet_shift_times[k];
          if (!v) continue;   // left empty: show the name
          if (!/^Shift \d{2}$/.test(k) || !Array.isArray(v) || !TIME_RE.test(v[0]) || !TIME_RE.test(v[1]) || v[0] === v[1]) return res.status(400).json({ error: 'Old shift times must be HH:MM – HH:MM.' });
          sst[k] = [v[0], v[1]];
        }
        next.sheet_shift_times = sst;
      }
      await ctx.p.query("UPDATE throughput.settings SET value = $1, updated_by = $2, updated_at = now() WHERE key = 'main'", [JSON.stringify(next), ctx.email]);
      await audit(ctx.p, ctx.email, null, null, 'settings', next);
      res.json({ ok: true, settings: next });
    } catch (e) { fail(res, 'settings')(e); }
  });

  // Settings → Send now: today's shift messages at once (Test: to the test email; Manual / On: to each TL / manager).
  // kind attendance: every shift of today as at start + 5 h; pending: one message per Shift TL of today's shifts.
  app.post(BASE + '/api/slack/now', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    if (!isMgr(ctx.role)) return res.status(403).json({ error: 'Managers and admin only.' });
    const kind = String((req.body && req.body.kind) || '');
    if (['attendance', 'pending'].indexOf(kind) < 0) return res.status(400).json({ error: 'kind must be attendance or pending.' });
    try {
      const st = await getSettings(ctx.p);
      if (st.slack_mode === 'off') return res.status(400).json({ error: 'Slack is Off. Set it to Test, Live (Send now only) or On, and save, first.' });
      if (!slack.configured(config)) return res.status(400).json({ error: 'The Slack token (THROUGHPUT_SLACK_BOT_TOKEN) is not set on the server.' });
      const d = todayIst();
      const groups = Array.from(shiftGroups(d, await assignments(ctx.p, d, st)).values());
      if (kind === 'pending') {   // one message per TL who has rows not approved (any day so far)
        const people = (await ctx.p.query("SELECT DISTINCT lower(tl_email) AS tl_email FROM throughput.daily WHERE source = 'auto' AND NOT approved AND NOT l2 AND synced_at IS NOT NULL AND tl_email IS NOT NULL AND work_date <= $1::date", [d])).rows;
        await slackL2(config, ctx.p, st, true);
        await slackPending(config, ctx.p, st, d, { end: Date.now(), people: people }, true);
      } else {
        for (const s of groups) await slackAttendance(config, ctx.p, st, d, s, true);
      }
      await audit(ctx.p, ctx.email, null, null, 'slack send now', { kind: kind, mode: st.slack_mode, shifts: groups.length });
      res.json({ ok: true, shifts: groups.length, mode: st.slack_mode });
    } catch (e) { fail(res, 'slack now')(e); }
  });

  // Refresh: re-read a date range now (TL up to 7 days, managers 31).
  app.post(BASE + '/api/sync', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    if (!live.configured(config)) return res.status(503).json({ error: 'ClickHouse is not configured.' });
    const t = todayIst();
    let from = String((req.body && req.body.from) || addDays(t, -1)), to = String((req.body && req.body.to) || t);
    if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) return res.status(400).json({ error: 'from/to must be YYYY-MM-DD, from on or before to.' });
    try {
      const st = await getSettings(ctx.p);
      if (to > t) to = t;
      if (from < st.auto_from) from = st.auto_from;
      if (from > to) return res.json({ ok: true, note: 'Nothing to refresh: these days come from the old sheet.' });
      const max = isMgr(ctx.role) ? 31 : 7;
      const dates = dateList(from, to, max + 1);
      if (dates.length > max) return res.status(400).json({ error: 'Refresh at most ' + max + ' days at a time.' });
      const id = enqueue(config, live, { dates: dates, who: ctx.email, why: 'refresh' });
      res.json({ ok: true, job: id, sync: state.sync });
    } catch (e) { fail(res, 'sync')(e); }
  });

  app.post(BASE + '/api/sheet-import', json, async function (req, res) {
    const ctx = need(req, res); if (!ctx) return;
    if (!isMgr(ctx.role)) return res.status(403).json({ error: 'Managers and admin only.' });
    try { res.json({ ok: true, result: await importSheet(config, ctx.email) }); } catch (e) { fail(res, 'sheet import')(e); }
  });
}

function start(config, live) {
  migrate(config).then(async function () {
    state.ready = true; state.dbError = null;
    console.log('[throughput] database ready');
    await refreshRoles(config);
    console.log('[throughput] access: ' + ROLES.size + ' (admins ' + ADMINS.size + ')');
    setInterval(function () { refreshRoles(config).catch(function (e) { console.warn('[throughput] access refresh: ' + e.message); }); }, 60000);
    const p = getPool(config);
    if (!(await p.query("SELECT 1 FROM throughput.daily WHERE source = 'sheet' LIMIT 1")).rows.length) {
      importSheet(config, 'first start').catch(function (e) { console.error('[throughput] sheet import failed: ' + e.message); });
    }
    if (!live.configured(config)) { console.warn('[throughput] ClickHouse not configured; no auto updates'); return; }
    setInterval(function () { tick(config, live); }, TICK_MS);
  }).catch(function (e) {
    state.dbError = e.message;
    console.error('[throughput] database setup failed: ' + e.message);
    setTimeout(function () { start(config, live); }, 10 * 60 * 1000);   // retry (e.g. after the DB login gets its grants)
  });
}

module.exports = { mount: mount, start: start, allowed: allowed, BASE: BASE, _test: { weeklyFromOld: weeklyFromOld, tlDayOf: tlDayOf, tlAt: tlAt, windowSql: windowSql, derive: derive, istMs: istMs, cardSql: cardSql, windowTotals: windowTotals, parseCsv: parseCsv, sheetDate: sheetDate, assignments: assignments } };
