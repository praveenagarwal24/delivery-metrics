// efficiency.js — Production Efficiency (Userwise), embedded under /production-efficiency-userwise.
//
// A page where each signed-in user sees their own QC / Editor Tool / 360 QC / Video QC efficiency
// for the last 48 hours. Moved here from the standalone app so it rides this app's working Google
// sign-in. Open to spyne.ai + spyne.co.in with NO per-user list (like Delivery Guidelines); a user
// who may open no other page gets a session limited to this one (efficiencyOnly).
//
// Data: the page calls /production-efficiency-userwise/api/data; this server passes the signed-in
// user's Google-verified EMAIL plus a shared secret (EFFICIENCY_DATA_SECRET) to the Apps Script web
// app, which checks the secret and returns that user's rows. The browser never sees a Google token,
// and this server never needs to store one. The Apps Script must accept the (email, secret) pair.
const path = require('path');
const fs = require('fs');
const live = require('./live');
// Editor Efficiency (Metabase card 6457) isn't in the Apps Script feed, so this server adds it from ClickHouse:
// one query for all editors (last 49 h), cached 30 min, run only when someone opens the page.
const EDITOR_SQL = fs.readFileSync(path.join(__dirname, 'sql', 'efficiency_editor.sql'), 'utf8')
  .split('\n').filter(function (l) { return !/^\s*--/.test(l); }).join('\n');
const EDITOR_TTL = 30 * 60 * 1000;
let editorCache = { at: 0, byEmail: null, inflight: null };
async function editorRows(config, email) {
  if (!live.configured(config)) return null;
  if (!editorCache.byEmail || Date.now() - editorCache.at > EDITOR_TTL) {
    if (!editorCache.inflight) {
      editorCache.inflight = live.runClickHouse(config, EDITOR_SQL).then(function (j) {
        const names = (j.meta || []).map(function (m) { return m.name; });
        const by = {};
        (j.data || []).forEach(function (row) {
          const o = {}; names.forEach(function (n, i) { o[n] = row[i]; });
          const k = String(o.Editor || '').toLowerCase(); if (!k) return;
          (by[k] = by[k] || []).push(o);
        });
        editorCache = { at: Date.now(), byEmail: by, inflight: null };
      }).catch(function (e) { editorCache.inflight = null; throw e; });
    }
    await editorCache.inflight;
  }
  return editorCache.byEmail[String(email).toLowerCase()] || [];
}

const BASE = '/production-efficiency-userwise';
const PAGE = path.join(__dirname, 'public', 'production-efficiency-userwise', 'index.html');
// The Apps Script web app the page read from before the move (not a secret: it checks the secret param).
const DEFAULT_GAS = 'https://script.google.com/macros/s/AKfycby55DvyNMJRnDq_h8YtDt6qXTXfQRekmLVD7N64YFMRWbZynDVzuTQnmBv3LPKfBa7B/exec';

// Does a path belong to this feature? (used by the sign-in / session logic in server.js)
function matches(p) {
  return typeof p === 'string' && (p === BASE || p.indexOf(BASE + '/') === 0 || p.indexOf(BASE + '?') === 0);
}

// Register the page + data routes. Mount AFTER requireAuth but BEFORE the guidelines/efficiency-only
// block and the per-page gate, so an efficiencyOnly session can still reach its own page.
function mountPrivate(app, config) {
  const GAS_WEBAPP_URL = String(config.GAS_WEBAPP_URL || DEFAULT_GAS);
  const SECRET = String(config.EFFICIENCY_DATA_SECRET || '');
  if (!SECRET) console.warn('[efficiency] EFFICIENCY_DATA_SECRET not set — /api/data will return 500 until it is');
  // Admins may view any Spyne user's data ("View as"). APP_SECRETS EFFICIENCY_ADMINS (comma-separated) overrides the default.
  const ADMINS = new Set(String(config.EFFICIENCY_ADMINS || 'ranbir.manoranjan@spyne.ai')
    .split(',').map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean));
  const isAdmin = function (email) { return !!email && ADMINS.has(String(email).toLowerCase()); };

  app.get([BASE, BASE + '/', BASE + '/index.html'], function (req, res) {
    res.set('Cache-Control', 'no-store').sendFile(PAGE);
  });

  app.get(BASE + '/api/me', function (req, res) {
    const u = (req.session && req.session.user) || {};
    res.set('Cache-Control', 'no-store').json({ email: u.email || '', picture: u.picture || '', isAdmin: isAdmin(u.email) });
  });

  app.get(BASE + '/api/data', async function (req, res) {
    const email = req.session && req.session.user && req.session.user.email;
    if (!email) return res.status(401).json({ error: 'Sign in required' });
    if (!SECRET) {
      console.error('[efficiency] EFFICIENCY_DATA_SECRET is not set; cannot fetch data');
      return res.status(500).json({ error: 'Data service is not configured.' });
    }
    // Admin "View as": ?as=<spyne email>. Everyone else always gets their own data.
    let target = email;
    const as = String(req.query.as || '').trim().toLowerCase();
    if (as && as !== String(email).toLowerCase()) {
      if (!isAdmin(email)) return res.status(403).json({ error: 'Only admins can view other users.' });
      if (!/^[a-z0-9._%+-]+@(spyne\.ai|spyne\.co\.in)$/.test(as)) return res.status(400).json({ error: 'Enter a spyne.ai or spyne.co.in email.' });
      target = as;
      console.log('[efficiency] admin ' + email + ' viewed ' + as);
    }
    try {
      const url = GAS_WEBAPP_URL
        + '?email=' + encodeURIComponent(target)
        + '&secret=' + encodeURIComponent(SECRET);
      const r = await fetch(url, { redirect: 'follow' });
      let body = await r.text();
      // Add Editor Efficiency (card 6457) for the same person. If ClickHouse fails, the rest still shows.
      if (r.ok) {
        try {
          const j = JSON.parse(body);
          if (j && j.data && typeof j.data === 'object') {
            try { j.data.editor_efficiency = (await editorRows(config, target)) || []; }
            catch (e) { console.error('[efficiency] editor efficiency query failed:', e.message); j.data.editor_efficiency = []; j.editorError = 'Editor efficiency could not be loaded.'; }
            body = JSON.stringify(j);
          }
        } catch (e) { /* not JSON: pass through unchanged */ }
      }
      res.status(r.ok ? 200 : 502).type('application/json').set('Cache-Control', 'no-store').send(body);
    } catch (err) {
      console.error('[efficiency] data fetch failed:', err.message);
      res.status(502).json({ error: 'Could not reach the data service. Try again shortly.' });
    }
  });
}

module.exports = { BASE, matches, mountPrivate };
