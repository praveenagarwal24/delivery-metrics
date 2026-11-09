'use strict';

/*
 * VIN Migration - /vin-migration (moved from nandmodi/vin-upload, GitHub Pages).
 *
 * Open to anyone with a Spyne console login, so it sits OUTSIDE this app's sign-in gate.
 * The page shows "Continue with Google" only (no email/password). The browser gets a Google
 * access token and posts it here; this server logs in to Spyne exactly as console.spyne.ai's
 * Google login does:
 *   1. Google userinfo  -> the verified email
 *   2. api.spyne.ai user-management/v1/user/user-exists-v2  -> not a Spyne user: refused (no sign-up)
 *   3. api.spyne.ai user-management/v1/user/login-encrypted (strategy GOOGLE)  -> the session
 *   4. the console's login token: "Bearer " + base64({authKey, deviceId, enterprise_id, team_id})
 *      (authKey comes AES-256-GCM encrypted; SPYNE_AUTHKEY_SECRET in APP_SECRETS decrypts it)
 * The page then uses that token with the existing vin-upload backend (API Gateway / Lambdas),
 * under the user's own Spyne login, as the bookmark flow did.
 *
 *   GET  /vin-migration              the page
 *   GET  /vin-migration/config       { googleClientId }
 *   POST /vin-migration/api/login    { accessToken } -> { loginToken, uid, email, name } | 403 not registered
 *        also sets the vm_sess cookie (signed with AUTH_SECRET, 12 h): the CRM endpoints need it.
 *
 * CRM Status (same calls as admin.spyne.ai CS Tools → CRM Status, made with the user's own token,
 * sent by the page as X-Spyne-Token; only for a vm_sess session):
 *   POST /vin-migration/api/crm/lookup  { mode: 'sku'|'img', ids, catalog, spin }
 *        ClickHouse (read only): sku → eventila.ai_sku (enterprise, crm_status); image → eventila.ai_image
 *        (created in the last 90 days only, see IMAGE_DAYS) → sku → ai_sku; enterprise name from
 *        eventila.enterprise_details. Image mode: a SKU ID pasted by mistake gets a "switch to SKU IDs" hint. Then per enterprise Spyne
 *        console/v1/reprocess/get-sku-status (admin's "Calculate SKUs") gives the Catalog / 360 lists.
 *   POST /vin-migration/api/crm/update  { mode, enterpriseId, ids, crmStatus, reason }
 *        → Spyne console/v1/sku/update-sku-crm-status { enterpriseId, emailId, crmStatus, reason?, skuIdList | imageIdList }
 *
 * APP_SECRETS (optional): SPYNE_AUTHKEY_SECRET (needed when Spyne sends authKey encrypted),
 * VIN_GOOGLE_CLIENT_ID (defaults to public/config.json clientId), SPYNE_API (default https://api.spyne.ai).
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');

const BASE = '/vin-migration';
const PAGE = path.join(__dirname, 'vinmig', 'page.html');
const PER_MINUTE = 10;   // login attempts per IP per minute

function publicClientId() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'config.json'), 'utf8')).clientId || ''; } catch (e) { return ''; }
}

// the console's own decryptor: hex = salt(32) | iv(16) | tag(16) | data; key = HMAC-SHA256(sha256(secret), salt)
function decryptAuthKey(hex, secret) {
  if (typeof hex !== 'string' || !/^[0-9a-f]{100,}$/i.test(hex)) return hex;   // not encrypted
  if (!secret) throw new Error('Spyne sent an encrypted authKey but SPYNE_AUTHKEY_SECRET is not set');
  const buf = Buffer.from(hex, 'hex');
  const salt = buf.subarray(0, 32), iv = buf.subarray(32, 48), tag = buf.subarray(48, 64), data = buf.subarray(64);
  const key = crypto.createHmac('sha256', crypto.createHash('sha256').update(secret).digest()).update(salt).digest();
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

const b64json = o => Buffer.from(JSON.stringify(o)).toString('base64');

async function spyne(api, url, opts) {
  const r = await fetch(api + url, Object.assign({ headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000) }, opts));
  let j = null;
  try { j = await r.json(); } catch (e) {}
  if (!r.ok || (j && j.error)) {
    const err = new Error((j && j.message) || ('Spyne ' + url.split('?')[0] + ' failed (' + r.status + ')'));
    err.status = r.status;
    throw err;
  }
  return (j && j.data) || {};
}

// ── vm_sess: our own short session after a successful Spyne login (the page is outside the gate) ──
const SESS = 'vm_sess', SESS_MS = 12 * 3600 * 1000;
const hmac = (secret, v) => crypto.createHmac('sha256', String(secret)).update(v).digest('base64url');
function makeSess(secret, email) { const p = Buffer.from(email + '|' + (Date.now() + SESS_MS)).toString('base64url'); return p + '.' + hmac(secret, p); }
function readSess(secret, req) {
  const m = /(?:^|;\s*)vm_sess=([^;]+)/.exec(req.headers.cookie || ''); if (!m) return null;
  const [p, sig] = m[1].split('.'); if (!p || !sig) return null;
  const want = hmac(secret, p);
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  const [email, exp] = Buffer.from(p, 'base64url').toString().split('|');
  return email && Number(exp) > Date.now() ? email : null;
}

// ── ClickHouse, read only, IDs as query parameters (never in the SQL text) ──
function chBase(config) {
  let raw = String(config.CLICKHOUSE_URL || '').trim();
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
  const u = new URL(raw);
  if (!u.port || u.port === '9000' || u.port === '9440') u.port = '8443';
  if (u.port === '8443') u.protocol = 'https:';
  return u.protocol + '//' + u.host;
}
async function chQuery(config, sql, ids) {
  const q = new URLSearchParams({ default_format: 'JSON', readonly: '1', max_execution_time: '30', log_comment: 'delivery-metrics:vin-migration-crm', param_ids: '[' + ids.map(i => "'" + i + "'").join(',') + ']' });
  const r = await fetch(chBase(config) + '/?' + q, { method: 'POST', body: sql, signal: AbortSignal.timeout(40000),
    headers: { Authorization: 'Basic ' + Buffer.from(config.CLICKHOUSE_USER + ':' + config.CLICKHOUSE_PASSWORD).toString('base64') } });
  const t = await r.text();
  if (!r.ok) throw new Error('ClickHouse ' + r.status + ': ' + t.slice(0, 200));
  return JSON.parse(t).data || [];
}
const SQL_SKU = `SELECT sku_id AS id, argMax(enterprise_id, updated_on) AS enterprise_id, argMax(crm_status, updated_on) AS crm_status,
  argMax(is_360, updated_on) AS is_360 FROM eventila.ai_sku WHERE sku_id IN {ids:Array(String)} GROUP BY sku_id`;
// ai_image (270M rows) isn't sorted by image_id: without a date bound one lookup reads the whole table
// (~47 GB, query-doctor: block). Owner's choice 2026-11-09: images of the last 90 days (~4.6 GB).
const IMAGE_DAYS = 90;
const SQL_IMG = `SELECT image_id AS id, any(sku_id) AS sku_id FROM eventila.ai_image
  WHERE created_on >= now() - INTERVAL ${IMAGE_DAYS} DAY AND image_id IN {ids:Array(String)} GROUP BY image_id`;
const SQL_ENT = `SELECT enterprise_id AS id, any(name) AS name FROM eventila.enterprise_details WHERE enterprise_id IN {ids:Array(String)} GROUP BY enterprise_id`;
const CRM_STATUSES = { qc_unassigned: 1, qc_done: 1, qc_rejected: 1, editing_unassigned: 1 };   // 1 = reason required (owner 2026-11-10: every change needs a reason)
const ID_RE = /^[A-Za-z0-9_-]{3,100}$/, MAX_IDS = 500;
const CRM_PER_MINUTE = 120;   // CRM calls per IP per minute (signed-in only); the login button keeps PER_MINUTE
const SPYNE_PARALLEL = 5;     // Spyne calls at the same time (one per enterprise)
const UPDATE_CHUNK = 25;      // IDs per update call: big batches made Spyne time out (504, 2026-11-09)
// run fn over items, at most n at a time, results in the same order
async function pool(items, n, fn) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}
const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
// Spyne refuses a whole batch when some IDs already have the status: "CRM status is already 'x' for SKU(s) a, b"
function alreadyIds(msg) {
  const m = /already\s+'?([a-z_]+)'?\s+for\s+(?:sku|image)[^A-Za-z0-9]*\(?s?\)?\s*:?\s*([A-Za-z0-9_,\s-]+)/i.exec(String(msg || ''));
  return m ? m[2].split(/[\s,]+/).filter(x => ID_RE.test(x)) : [];
}

function mount(app, config) {
  const API = String(config.SPYNE_API || 'https://api.spyne.ai').replace(/\/+$/, '');
  const UM = API + '/user-management/v1';
  const clientId = config.VIN_GOOGLE_CLIENT_ID || publicClientId();
  const hits = new Map();   // ip -> [timestamps]
  const limited = ip => {
    const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < 60000);
    list.push(now); hits.set(ip, list);
    return list.length > PER_MINUTE;
  };

  app.get([BASE, BASE + '/'], function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.sendFile(PAGE);
  });
  app.get(BASE + '/config', function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.json({ googleClientId: clientId });
  });

  app.post(BASE + '/api/login', express.json({ limit: '4kb' }), async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (limited(req.ip)) return res.status(429).json({ error: 'Too many tries, wait a minute' });
    const accessToken = String((req.body && req.body.accessToken) || '');
    if (!/^[\w.\-~+/]{20,4096}$/.test(accessToken)) return res.status(400).json({ error: 'Missing Google sign-in' });
    try {
      // 1. who is this (Google checks the token)
      const g = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + accessToken }, signal: AbortSignal.timeout(10000) });
      const gi = g.ok ? await g.json() : null;
      if (!gi || !gi.email || gi.email_verified === false) return res.status(401).json({ error: 'Google sign-in could not be verified, try again' });
      const email = String(gi.email).toLowerCase();
      const deviceId = crypto.randomUUID();

      // 2. a Spyne console user? (never signs anyone up)
      const q = new URLSearchParams({ email_id: email, googleStrategy: 'true', device_id: deviceId, accessToken: accessToken });
      const ex = await spyne(UM, '/user/user-exists-v2?' + q.toString(), { method: 'GET' });
      if (!ex.userExists) {
        console.log('[vin-migration] ' + email + ': not a Spyne console user');
        return res.status(403).json({ error: email + ' is not registered on Spyne console. Ask your admin to add you, then try again.' });
      }

      // 3. log in as console.spyne.ai does
      const s = await spyne(UM, '/user/login-encrypted', {
        method: 'POST', body: '{}',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + b64json({ strategy: 'GOOGLE', accessToken: accessToken, deviceId: deviceId, emailId: email, platform: 'SELFSERVE' }) },
      });
      const authKey = decryptAuthKey(s.authKey, config.SPYNE_AUTHKEY_SECRET);
      if (!authKey) throw new Error('Spyne login gave no authKey');
      const ent = s.enterpriseId || (s.defaultEnterprise && s.defaultEnterprise.enterpriseId) || '';
      const team = s.teamId || (s.teamData && s.teamData.team_id) || '';
      const ud = s.userData || {};

      // 4. the same token the console keeps as defaultBearerToken
      const loginToken = 'Bearer ' + b64json({ authKey: authKey, deviceId: deviceId, enterprise_id: ent, team_id: team });
      console.log('[vin-migration] ' + email + ': signed in');
      res.cookie(SESS, makeSess(config.AUTH_SECRET, email), { httpOnly: true, secure: true, sameSite: 'strict', path: BASE, maxAge: SESS_MS });
      res.json({ loginToken: loginToken, uid: ud.userId || ud._id || '', email: email, name: ud.name || gi.name || '' });
    } catch (e) {
      console.error('[vin-migration] login failed:', e.message);
      res.status(502).json({ error: 'Spyne login failed: ' + e.message });
    }
  });

  // ── CRM Status ──
  const crmHits = new Map();
  const crmLimited = ip => {
    const now = Date.now(), list = (crmHits.get(ip) || []).filter(t => now - t < 60000);
    list.push(now); crmHits.set(ip, list);
    return list.length > CRM_PER_MINUTE;
  };
  const crmGuard = function (req, res, next) {
    res.set('Cache-Control', 'no-store');
    const email = readSess(config.AUTH_SECRET, req);
    const tok = String(req.get('X-Spyne-Token') || '');
    if (!email || !/^Bearer [A-Za-z0-9+/=_-]{20,}$/.test(tok)) return res.status(401).json({ error: 'Sign in again (Continue with Google)' });
    if (crmLimited(req.ip)) return res.status(429).json({ error: 'Too many requests, wait a minute' });
    req.vmEmail = email; req.spyneToken = tok; next();
  };
  const spyneAsUser = (req, path, body) => spyne(API, path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Authorization: req.spyneToken } });
  const cleanIds = v => Array.from(new Set((Array.isArray(v) ? v : []).map(x => String(x).trim()).filter(Boolean)));

  app.post(BASE + '/api/crm/lookup', express.json({ limit: '64kb' }), crmGuard, async function (req, res) {
    const b = req.body || {}, img = b.mode === 'img', ids = cleanIds(b.ids);
    if (!ids.length) return res.status(400).json({ error: 'Paste at least one ID' });
    if (ids.length > MAX_IDS) return res.status(400).json({ error: 'At most ' + MAX_IDS + ' IDs at a time' });
    const bad = ids.filter(i => !ID_RE.test(i));
    if (bad.length) return res.status(400).json({ error: 'These don\'t look like IDs: ' + bad.slice(0, 5).join(', ') });
    if (!config.CLICKHOUSE_URL) return res.status(503).json({ error: 'ClickHouse is not configured' });
    try {
      // 1. ID → SKU → enterprise (ClickHouse)
      let skuOf = {};   // pasted id → sku_id
      let wrong = [];
      if (img) {
        (await chQuery(config, SQL_IMG, ids)).forEach(r => { skuOf[r.id] = r.sku_id; });
        const miss = ids.filter(i => !skuOf[i]);
        if (miss.length) wrong = (await chQuery(config, SQL_SKU, miss)).map(r => r.id);   // SKU IDs pasted in Image mode
      } else {
        ids.forEach(i => { skuOf[i] = i; });
      }
      const skus = Array.from(new Set(Object.values(skuOf).filter(Boolean)));
      const skuRows = {};
      if (skus.length) (await chQuery(config, SQL_SKU, skus)).forEach(r => { skuRows[r.id] = r; });
      // (SKU mode: no ai_image scan for the missing IDs, too heavy; the page just suggests Image IDs mode)
      const entIds = Array.from(new Set(Object.values(skuRows).map(r => r.enterprise_id).filter(Boolean)));
      const entName = {};
      if (entIds.length) (await chQuery(config, SQL_ENT, entIds)).forEach(r => { entName[r.id] = r.name; });

      // 2. per enterprise: admin's "Calculate SKUs" (Spyne, the user's token) → the exact Catalog / 360 lists
      const byEnt = {};
      ids.forEach(i => { const r = skuRows[skuOf[i]]; if (r && r.enterprise_id) (byEnt[r.enterprise_id] = byEnt[r.enterprise_id] || []).push(i); });
      const items = [], groups = [], skipped = [], errors = [];
      // one Spyne call per enterprise, SPYNE_PARALLEL at a time
      const ents = Object.keys(byEnt);
      const answers = await pool(ents, SPYNE_PARALLEL, ent => spyneAsUser(req, '/console/v1/reprocess/get-sku-status', img
        ? { enterpriseId: ent, isCatalogReprocess: true, is360SpinReprocess: true, imageIdList: byEnt[ent], isImageIdReprocess: true }
        : { enterpriseId: ent, isCatalogReprocess: !!b.catalog, is360SpinReprocess: !!b.spin, skuIdList: byEnt[ent] }).catch(e => ({ __error: e.message })));
      ents.forEach((ent, k) => {
        const entIdsList = byEnt[ent], d0 = answers[k], d = d0 && !d0.__error ? d0 : null;
        if (!d) errors.push({ enterpriseId: ent, enterpriseName: entName[ent] || ent, error: d0 && d0.__error });
        const live = {};   // Spyne's own current crm_status (fresher than ClickHouse)
        const cat = new Set(), spin = new Set();
        ((d && d.catalogList) || []).forEach(x => { cat.add(x.sku_id); live[x.sku_id] = x.crm_status; });
        ((d && d.threeSixtyList) || []).forEach(x => { spin.add(x.sku_id); live[x.sku_id] = x.crm_status; });
        const imgs = new Set(((d && d.catalogImageList) || []).map(x => (x && (x.image_id || x.imageId)) || x));
        const keep = [];
        entIdsList.forEach(i => {
          const r = skuRows[skuOf[i]];
          const type = img ? 'Image' : (cat.has(i) ? 'Catalog' : spin.has(i) ? '360 Spin' : (String(r.is_360) === '1' || String(r.is_360) === 'true' ? '360 Spin' : 'Catalog'));
          const ok = d && (img ? (imgs.size ? imgs.has(i) : true) : (cat.has(i) || spin.has(i)));
          if (ok) keep.push(i); else if (d) skipped.push(i);
          items.push({ id: i, enterpriseId: ent, enterpriseName: entName[ent] || ent, type: type, crmStatus: live[i] || r.crm_status, skipped: !!d && !ok });
        });
        if (keep.length) groups.push({ enterpriseId: ent, enterpriseName: entName[ent] || ent, ids: keep });
      });
      const notFound = ids.filter(i => !(skuRows[skuOf[i]] && skuRows[skuOf[i]].enterprise_id));
      notFound.forEach(i => items.push({ id: i, hint: img
        ? (wrong.indexOf(i) >= 0 ? 'This is a SKU ID: switch to SKU IDs' : 'Not found in images of the last ' + IMAGE_DAYS + ' days')
        : 'Not found. If this is an Image ID, switch to Image IDs' }));
      console.log('[vin-migration] crm lookup by ' + req.vmEmail + ': ' + ids.length + ' ' + (img ? 'images' : 'SKUs') + ', ' + groups.length + ' enterprise(s), ' + notFound.length + ' not found');
      res.json({ items: items, groups: groups, notFound: notFound, skipped: skipped, errors: errors });
    } catch (e) {
      console.error('[vin-migration] crm lookup failed:', e.message);
      res.status(502).json({ error: 'Lookup failed: ' + e.message });
    }
  });

  app.post(BASE + '/api/crm/update', express.json({ limit: '64kb' }), crmGuard, async function (req, res) {
    const b = req.body || {}, img = b.mode === 'img', ids = cleanIds(b.ids), st = String(b.crmStatus || ''), reason = String(b.reason || '').trim().slice(0, 500);
    if (!(st in CRM_STATUSES)) return res.status(400).json({ error: 'Choose a CRM status' });
    if (CRM_STATUSES[st] && !reason) return res.status(400).json({ error: 'A reason is required for ' + st });
    if (!/^[A-Za-z0-9_-]{2,100}$/.test(String(b.enterpriseId || ''))) return res.status(400).json({ error: 'Bad enterprise' });
    if (!ids.length || ids.length > MAX_IDS || ids.some(i => !ID_RE.test(i))) return res.status(400).json({ error: 'Bad ID list' });
    const ent = b.enterpriseId;
    // current crm_status per SKU from Spyne (SKU mode); images: Spyne tells us via the "already" error
    const current = async list => {
      const d = await spyneAsUser(req, '/console/v1/reprocess/get-sku-status', { enterpriseId: ent, isCatalogReprocess: true, is360SpinReprocess: true, skuIdList: list });
      const m = {}; [].concat(d.catalogList || [], d.threeSixtyList || []).forEach(x => { m[x.sku_id] = x.crm_status; }); return m;
    };
    const send = list => spyneAsUser(req, '/console/v1/sku/update-sku-crm-status',
      Object.assign({ enterpriseId: ent, emailId: req.vmEmail, crmStatus: st }, reason ? { reason: reason } : {}, img ? { imageIdList: list } : { skuIdList: list }));
    const out = { changed: [], already: [], failed: [] };
    try {
      let todo = ids;
      if (!img) {   // leave out SKUs that already have the status (Spyne would refuse the whole batch)
        const cur = await current(ids).catch(() => ({}));
        out.already = ids.filter(i => cur[i] === st);
        todo = ids.filter(i => cur[i] !== st);
      }
      for (const part of chunks(todo, UPDATE_CHUNK)) {
        let list = part;
        for (let attempt = 0; attempt < 2 && list.length; attempt++) {
          try { await send(list); out.changed.push(...list); list = []; }
          catch (e) {
            const al = alreadyIds(e.message).filter(x => list.indexOf(x) >= 0);
            if (al.length && attempt === 0) { out.already.push(...al); list = list.filter(x => al.indexOf(x) < 0); continue; }   // retry without them
            if ((e.status === 504 || /timeout|aborted/i.test(e.message)) && !img) {   // did it go through anyway?
              const cur = await current(list).catch(() => ({}));
              const done = list.filter(i => cur[i] === st);
              out.changed.push(...done);
              const rest = list.filter(i => cur[i] !== st);
              if (rest.length) out.failed.push({ ids: rest, error: 'Spyne timed out (' + (e.status || 'timeout') + '); these did not change' });
            } else out.failed.push({ ids: list, error: e.message });
            list = [];
          }
        }
      }
      console.log('[vin-migration] crm update by ' + req.vmEmail + ': enterprise ' + ent + ' → ' + st + (reason ? ' (reason given)' : '') + ': changed ' + out.changed.length + ', already ' + out.already.length + ', failed ' + out.failed.reduce((a, f) => a + f.ids.length, 0));
      res.json(out);
    } catch (e) {
      console.error('[vin-migration] crm update failed:', e.message);
      res.status(e.status === 401 || e.status === 403 ? e.status : 502).json({ error: e.message });
    }
  });
}

module.exports = { mount, BASE, decryptAuthKey };
