/*
 * dm360.js — the 360 tab's data, read from the 360 Tracker dashboard by this server.
 *
 * The 360 tab used to fetch https://360-tracker-dashboard.spyne.ai/data/* from the browser with
 * the user's Google ID token, and 360 only served people on its own ALLOWED_EMAILS, so viewers on
 * this app's access list got "isn't on the 360 Tracker dashboard's access list". Now the browser
 * asks this server (GET /api/360/data/<file>), which has already checked the session
 * (requireAuth) and checks the email against public/access.json, then reads the file from 360
 * with DM_DATA_KEY in X-DM-Data-Key (a random key, 32+ chars, the same value in both apps'
 * APP_SECRETS).
 *
 * dm-360.json (~8 MB gzipped) is kept in memory, still gzipped, and checked against 360 (ETag)
 * at most once a minute, so most loads don't wait for 360 at all. Other files are passed through.
 *
 * Without DM_DATA_KEY the route answers 503 { configured:false } and the page goes back to
 * reading 360 directly, as before.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const zlib = require('zlib');

const FILE = /^[\w.-]+\.json$/;
const CACHED = 'dm-360.json';
const RECHECK_MS = 60 * 1000;
const ACCESS_FILE = path.join(__dirname, 'public', 'access.json');

let accessCache = { at: 0, list: null };
// Emails in public/access.json (same file the page reads). null = no list = any signed-in user.
function accessList() {
  if (Date.now() - accessCache.at < RECHECK_MS) return accessCache.list;
  let list = null;
  try {
    const j = JSON.parse(fs.readFileSync(ACCESS_FILE, 'utf8'));
    const users = Array.isArray(j) ? j : (j && Array.isArray(j.users) ? j.users : []);
    const emails = users.map(u => String((u && (u.email || u)) || '').trim().toLowerCase()).filter(e => e.includes('@'));
    list = emails.length ? emails : null;
  } catch (e) { list = null; }
  accessCache = { at: Date.now(), list };
  return list;
}

// GET a 360 data file as raw (gzipped when 360 sends it so) bytes.
function get360(base, key, file, etag) {
  return new Promise((resolve, reject) => {
    const url = new URL('/data/' + file, base);
    const lib = url.protocol === 'http:' ? http : https;
    const headers = { 'X-DM-Data-Key': key, 'Accept-Encoding': 'gzip' };
    if (etag) headers['If-None-Match'] = etag;
    const req = lib.get(url, { headers, timeout: 60000 }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('360 did not answer in 60 s')));
    req.on('error', reject);
  });
}

function mount(app, config) {
  const key = String(config.DM_DATA_KEY || '');
  const base = String(config.DM_360_BASE || 'https://360-tracker-dashboard.spyne.ai');
  const configured = key.length >= 32;
  let cache = null;        // { etag, gz, checkedAt, lastModified }
  let inflight = null;     // one refresh at a time

  async function refresh() {
    const r = await get360(base, key, CACHED, cache && cache.etag);
    if (r.status === 304 && cache) { cache.checkedAt = Date.now(); return; }
    if (r.status !== 200) throw Object.assign(new Error('360 answered ' + r.status), { status: r.status });
    const gz = r.headers['content-encoding'] === 'gzip' ? r.body : zlib.gzipSync(r.body);
    cache = { etag: r.headers.etag || null, gz, checkedAt: Date.now(), lastModified: r.headers['last-modified'] || null };
  }

  function send(req, res, gz) {
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store', Vary: 'Accept-Encoding' });
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.set('Content-Encoding', 'gzip'); return res.end(gz); }
    res.end(zlib.gunzipSync(gz));
  }

  app.get('/api/360/data/:file', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    if (!configured) return res.status(503).json({ configured: false, error: 'DM_DATA_KEY is not set; read 360 directly.' });
    const file = req.params.file;
    if (!FILE.test(file)) return res.status(404).json({ error: 'Not a data file.' });
    const email = String((req.session && req.session.user && req.session.user.email) || '').toLowerCase();
    const list = accessList();
    if (list && list.indexOf(email) < 0) return res.status(403).json({ error: 'Not on the Delivery Metrics access list' });
    try {
      if (file === CACHED) {
        if (!cache || Date.now() - cache.checkedAt > RECHECK_MS) {
          inflight = inflight || refresh().finally(() => { inflight = null; });
          try { await inflight; }
          catch (e) { if (!cache) throw e; console.warn('[360] refresh failed, serving the copy from ' + new Date(cache.checkedAt).toISOString() + ': ' + e.message); }
        }
        return send(req, res, cache.gz);
      }
      const r = await get360(base, key, file);
      if (r.status !== 200) throw Object.assign(new Error('360 answered ' + r.status), { status: r.status });
      return send(req, res, r.headers['content-encoding'] === 'gzip' ? r.body : zlib.gzipSync(r.body));
    } catch (e) {
      // 404 passes through (the page then falls back to the month files); anything else is 502.
      if (e.status === 404) return res.status(404).json({ error: 'Not found on 360' });
      console.error('[360] /api/360/data/' + file + ' failed: ' + e.message);
      return res.status(502).json({ error: e.status === 401 || e.status === 403 ? '360 refused the server key (DM_DATA_KEY must match in both apps)' : 'Could not read 360: ' + e.message });
    }
  });
}

module.exports = { mount };
