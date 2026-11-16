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

  app.get([BASE, BASE + '/', BASE + '/index.html'], function (req, res) {
    res.set('Cache-Control', 'no-store').sendFile(PAGE);
  });

  app.get(BASE + '/api/me', function (req, res) {
    const u = (req.session && req.session.user) || {};
    res.set('Cache-Control', 'no-store').json({ email: u.email || '', picture: u.picture || '' });
  });

  app.get(BASE + '/api/data', async function (req, res) {
    const email = req.session && req.session.user && req.session.user.email;
    if (!email) return res.status(401).json({ error: 'Sign in required' });
    if (!SECRET) {
      console.error('[efficiency] EFFICIENCY_DATA_SECRET is not set; cannot fetch data');
      return res.status(500).json({ error: 'Data service is not configured.' });
    }
    try {
      const url = GAS_WEBAPP_URL
        + '?email=' + encodeURIComponent(email)
        + '&secret=' + encodeURIComponent(SECRET);
      const r = await fetch(url, { redirect: 'follow' });
      const body = await r.text();
      res.status(r.ok ? 200 : 502).type('application/json').set('Cache-Control', 'no-store').send(body);
    } catch (err) {
      console.error('[efficiency] data fetch failed:', err.message);
      res.status(502).json({ error: 'Could not reach the data service. Try again shortly.' });
    }
  });
}

module.exports = { BASE, matches, mountPrivate };
