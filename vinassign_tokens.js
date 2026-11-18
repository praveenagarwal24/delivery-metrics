/* vinassign_tokens.js — per-user Spyne token storage for /vin-assign.
 *
 * Stores each signed-in user's QC and Editor Studio tokens in RDS (same 'delivery'
 * DB + PG_* keys as cost.js / guidelines), so they don't re-paste on every device.
 * Tokens are ENCRYPTED AT REST (AES-256-GCM, key derived from AUTH_SECRET). The
 * server routes only ever read/write the row for the SESSION's own email — a client
 * never names whose tokens to fetch.
 */
const { Pool } = require('pg');
const crypto = require('crypto');

let pool = null;
function configured(config) {
  return !!(config.PG_HOST || config.PGHOST || config.DB_HOST);
}
function getPool(config) {
  if (pool) return pool;
  if (!configured(config)) return null;
  pool = new Pool({
    host: config.PG_HOST || config.PGHOST || config.DB_HOST,
    port: Number(config.PG_PORT || config.PGPORT || config.DB_PORT || 5432),
    database: config.PG_DATABASE || config.PGDATABASE || config.DB_NAME || 'delivery',
    user: config.PG_USER || config.PGUSER || config.DB_USER,
    password: config.PG_PASSWORD || config.PGPASSWORD || config.DB_PASSWORD,
    ssl: String(config.PG_SSL) === 'false' ? false : { rejectUnauthorized: false },
    max: 3, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000
  });
  pool.on('error', function (e) { console.warn('[vinassign-tokens] pool error: ' + e.message); });
  return pool;
}

function keyFrom(config) {
  const s = config.AUTH_SECRET || config.AUTH_SECRET_KEY || '';
  if (!s) return null;
  return crypto.createHash('sha256').update(String(s)).digest(); // 32 bytes
}
function enc(config, plain) {
  if (plain == null || plain === '') return null;
  const key = keyFrom(config);
  if (!key) return 'raw:' + plain; // no secret -> store marked plaintext (should not happen in prod)
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  const tag = c.getAuthTag();
  return 'enc:' + Buffer.concat([iv, tag, ct]).toString('base64');
}
function dec(config, stored) {
  if (!stored) return '';
  if (stored.indexOf('raw:') === 0) return stored.slice(4);
  if (stored.indexOf('enc:') !== 0) return stored; // legacy plaintext
  const key = keyFrom(config);
  if (!key) return '';
  try {
    const buf = Buffer.from(stored.slice(4), 'base64');
    const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), ct = buf.subarray(28);
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch (e) { return ''; }
}

async function ensureTable(config) {
  const p = getPool(config);
  if (!p) return;
  await p.query('CREATE SCHEMA IF NOT EXISTS vinassign');
  // Per-page access requests for other pages (e.g. /production-dashboard): page + email.
  await p.query(
    'CREATE TABLE IF NOT EXISTS vinassign.page_access_requests (' +
    ' page text NOT NULL, email text NOT NULL,' +
    " name text, status text NOT NULL DEFAULT 'pending'," +
    ' requested_at timestamptz DEFAULT now(),' +
    ' decided_at timestamptz, decided_by text,' +
    ' PRIMARY KEY (page, email))'
  );
  await p.query(
    'CREATE TABLE IF NOT EXISTS vinassign.tokens (' +
    ' email text PRIMARY KEY,' +
    ' qc_user_id text, qc_token text,' +
    ' editor_user_id text, editor_token text,' +
    ' updated_at timestamptz DEFAULT now())'
  );
  // Access requests: a user asks for access; an admin approves/denies. Approved
  // emails grant /vin-assign access at runtime (no redeploy needed).
  await p.query(
    'CREATE TABLE IF NOT EXISTS vinassign.access_requests (' +
    ' email text PRIMARY KEY,' +
    " name text, status text NOT NULL DEFAULT 'pending'," +
    ' requested_at timestamptz DEFAULT now(),' +
    ' decided_at timestamptz, decided_by text)'
  );
}

// A user requests access (idempotent; never downgrades an already-approved user).
async function requestAccess(config, email, name) {
  const p = getPool(config);
  if (!p || !email) throw new Error('RDS not configured');
  await p.query(
    'INSERT INTO vinassign.access_requests (email, name, status, requested_at) ' +
    "VALUES ($1,$2,'pending',now()) " +
    'ON CONFLICT (email) DO UPDATE SET ' +
    '  name = COALESCE(EXCLUDED.name, vinassign.access_requests.name),' +
    "  status = CASE WHEN vinassign.access_requests.status='approved' THEN 'approved' ELSE 'pending' END," +
    "  requested_at = CASE WHEN vinassign.access_requests.status='approved' THEN vinassign.access_requests.requested_at ELSE now() END",
    [email, name || null]
  );
}

// Admin decision: 'approved' or 'denied'.
async function decideRequest(config, email, decision, by) {
  const p = getPool(config);
  if (!p || !email) throw new Error('RDS not configured');
  if (decision !== 'approved' && decision !== 'denied') throw new Error('bad decision');
  await p.query(
    'INSERT INTO vinassign.access_requests (email, status, decided_at, decided_by) ' +
    'VALUES ($1,$2,now(),$3) ' +
    'ON CONFLICT (email) DO UPDATE SET status=$2, decided_at=now(), decided_by=$3',
    [email, decision, by || null]
  );
}

async function listRequests(config) {
  const p = getPool(config);
  if (!p) return [];
  const r = await p.query(
    'SELECT email, name, status, requested_at, decided_at, decided_by FROM vinassign.access_requests ' +
    "ORDER BY (status='pending') DESC, requested_at DESC LIMIT 500"
  );
  return r.rows;
}

// Set of emails currently approved (for the runtime access check cache).
async function loadApproved(config) {
  const p = getPool(config);
  if (!p) return new Set();
  const r = await p.query("SELECT email FROM vinassign.access_requests WHERE status='approved'");
  const s = new Set();
  r.rows.forEach(function (x) { if (x.email) s.add(String(x.email).toLowerCase()); });
  return s;
}

// Returns the decrypted tokens for one email, or {} if none / not configured.
async function getTokens(config, email) {
  const p = getPool(config);
  if (!p || !email) return {};
  const r = await p.query(
    'SELECT qc_user_id, qc_token, editor_user_id, editor_token FROM vinassign.tokens WHERE email=$1',
    [email]
  );
  if (!r.rows.length) return {};
  const row = r.rows[0];
  return {
    qc_user_id: row.qc_user_id || '',
    qc_token: dec(config, row.qc_token),
    editor_user_id: row.editor_user_id || '',
    editor_token: dec(config, row.editor_token)
  };
}

// Upserts one role's token (role 'qc' or 'editor') for an email.
async function saveToken(config, email, role, token, userId) {
  const p = getPool(config);
  if (!p || !email) throw new Error('RDS not configured');
  if (role !== 'qc' && role !== 'editor') throw new Error('bad role');
  const encTok = enc(config, token);
  await p.query(
    'INSERT INTO vinassign.tokens (email, qc_user_id, qc_token, editor_user_id, editor_token, updated_at) ' +
    'VALUES ($1,' +
    "  CASE WHEN $2='qc' THEN $3 END, CASE WHEN $2='qc' THEN $4 END," +
    "  CASE WHEN $2='editor' THEN $3 END, CASE WHEN $2='editor' THEN $4 END, now()) " +
    'ON CONFLICT (email) DO UPDATE SET ' +
    "  qc_user_id     = CASE WHEN $2='qc'     THEN $3 ELSE vinassign.tokens.qc_user_id END," +
    "  qc_token       = CASE WHEN $2='qc'     THEN $4 ELSE vinassign.tokens.qc_token END," +
    "  editor_user_id = CASE WHEN $2='editor' THEN $3 ELSE vinassign.tokens.editor_user_id END," +
    "  editor_token   = CASE WHEN $2='editor' THEN $4 ELSE vinassign.tokens.editor_token END," +
    '  updated_at = now()',
    [email, role, userId || null, encTok]
  );
}

/* ---- generic per-page access (page_access_requests) ---- */
async function pageRequest(config, page, email, name) {
  const p = getPool(config);
  if (!p || !email) throw new Error('RDS not configured');
  await p.query(
    'INSERT INTO vinassign.page_access_requests (page, email, name, status, requested_at) ' +
    "VALUES ($1,$2,$3,'pending',now()) " +
    'ON CONFLICT (page, email) DO UPDATE SET ' +
    '  name = COALESCE(EXCLUDED.name, vinassign.page_access_requests.name),' +
    "  status = CASE WHEN vinassign.page_access_requests.status='approved' THEN 'approved' ELSE 'pending' END," +
    "  requested_at = CASE WHEN vinassign.page_access_requests.status='approved' THEN vinassign.page_access_requests.requested_at ELSE now() END",
    [page, String(email).toLowerCase(), name || null]
  );
}
// decision: 'approved' | 'denied' | 'revoked' (an admin may also approve an address that never asked = grant).
async function pageDecide(config, page, email, decision, by) {
  const p = getPool(config);
  if (!p || !email) throw new Error('RDS not configured');
  if (['approved', 'denied', 'revoked'].indexOf(decision) < 0) throw new Error('bad decision');
  await p.query(
    'INSERT INTO vinassign.page_access_requests (page, email, status, requested_at, decided_at, decided_by) ' +
    'VALUES ($1,$2,$3,now(),now(),$4) ' +
    'ON CONFLICT (page, email) DO UPDATE SET status=$3, decided_at=now(), decided_by=$4',
    [page, String(email).toLowerCase(), decision, by || null]
  );
}
async function pageList(config, page) {
  const p = getPool(config);
  if (!p) return [];
  const r = await p.query(
    'SELECT email, name, status, requested_at, decided_at, decided_by FROM vinassign.page_access_requests WHERE page=$1 ' +
    "ORDER BY (status='pending') DESC, requested_at DESC LIMIT 500", [page]);
  return r.rows;
}
async function pageApproved(config, page) {
  const p = getPool(config);
  const s = new Set();
  if (!p) return s;
  const r = await p.query("SELECT email FROM vinassign.page_access_requests WHERE page=$1 AND status='approved'", [page]);
  r.rows.forEach(function (x) { if (x.email) s.add(String(x.email).toLowerCase()); });
  return s;
}

module.exports = { pageRequest, pageDecide, pageList, pageApproved, configured, ensureTable, getTokens, saveToken, requestAccess, decideRequest, listRequests, loadApproved };
