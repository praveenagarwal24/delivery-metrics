'use strict';

/*
 * Delivery Metrics - Spyne AWS server wrapper.
 *
 * The dashboard itself is a static single-page app (public/index.html + its
 * assets). This Express server exists for three reasons the static files cannot
 * satisfy on their own:
 *   1. an unauthenticated /health endpoint for the load balancer,
 *   2. a server-side Google sign-in gate on EVERY other route, so the app is
 *      never reachable without a Spyne account (a client-side login page alone
 *      leaves the files open to the internet), and
 *   3. one place to read runtime config from APP_SECRETS and fail fast.
 *
 * All runtime configuration comes from the single env var APP_SECRETS (a JSON
 * string). No secret is ever read from a .env, hardcoded, or given a dev
 * fallback: the values live only in AWS. If APP_SECRETS or any required key is
 * missing the process exits immediately with a message naming what is missing.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const { OAuth2Client } = require('google-auth-library');
const cost = require('./cost');
const live = require('./live');
const dm360 = require('./dm360');

/* ---------- configuration: one env var, parsed once, fail fast ---------- */

function loadConfig() {
  const raw = process.env.APP_SECRETS;
  if (!raw) {
    console.error('FATAL: APP_SECRETS is not set. All runtime config comes from this one JSON env var, set in AWS.');
    process.exit(1);
  }
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (e) {
    console.error('FATAL: APP_SECRETS is not valid JSON: ' + e.message);
    process.exit(1);
  }
  // Keys the app needs by exactly these names. Values live only in AWS.
  const required = [
    'CLIENT_ID',             // the shared Spyne Google client
    'CLIENT_SECRET',         // its private half
    'GOOGLE_REDIRECT_URI',   // https://delivery-metrics.spyne.ai/api/auth/callback/google
    'GOOGLE_ALLOWED_DOMAIN', // spyne.ai
    'AUTH_SECRET'            // signs session cookies, unique to this app
  ];
  const missing = required.filter(function (k) {
    return cfg[k] === undefined || cfg[k] === null || cfg[k] === '';
  });
  if (missing.length) {
    console.error('FATAL: APP_SECRETS is missing required key(s): ' + missing.join(', ') +
      '. Set them in AWS; the code only names them, it never carries their values.');
    process.exit(1);
  }
  return cfg;
}

const config = loadConfig();

const SERVICE_NAME = config.NAME || 'delivery-metrics';
const PORT = Number(process.env.PORT || config.PORT || 3000);

// Optional allow-list. When present, only these addresses may sign in; when
// absent, any verified @GOOGLE_ALLOWED_DOMAIN account is allowed (the default
// we want for almost every internal tool). Never hardcode names here.
const ALLOWED_EMAILS = String(config.ALLOWED_EMAILS || '')
  .split(',')
  .map(function (s) { return s.trim().toLowerCase(); })
  .filter(Boolean);

// Approved viewers: the single source of truth is public/access.json (the list the
// dashboard already manages). Only these addresses may sign in, so the data APIs
// (/api/cost, /api/sheet) are protected too, not just the UI. Falls back to
// domain-only if the file is missing/unreadable, so a bad file never locks everyone
// out. Set APP_SECRETS.ENFORCE_ACCESS_LIST=false to disable (default on).
function loadApprovedEmails() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'access.json'), 'utf8'));
    const list = Array.isArray(j) ? j : (j && j.users) || [];
    const s = new Set();
    list.forEach(function (u) {
      const e = String((u && (u.email || u)) || '').trim().toLowerCase();
      if (e.indexOf('@') > 0) s.add(e);
    });
    return s.size ? s : null;
  } catch (e) {
    console.warn('[auth] could not read access.json allow-list; falling back to domain-only: ' + e.message);
    return null;
  }
}
const ENFORCE_ACCESS_LIST = String(config.ENFORCE_ACCESS_LIST == null ? 'true' : config.ENFORCE_ACCESS_LIST).toLowerCase() !== 'false';
const APPROVED_EMAILS = ENFORCE_ACCESS_LIST ? loadApprovedEmails() : null;
console.log('[auth] access list: ' + (APPROVED_EMAILS ? APPROVED_EMAILS.size + ' approved addresses (enforced)' : 'domain-only (' + (ENFORCE_ACCESS_LIST ? 'access.json unreadable' : 'enforcement disabled') + ')'));

const oauth = new OAuth2Client(config.CLIENT_ID, config.CLIENT_SECRET, config.GOOGLE_REDIRECT_URI);

// Cost-query params (months window, assumed salary, delivery domains, weekOffset)
// come from the same non-secret client config file the browser reads.
let COST_PARAMS = {};
try {
  const cj = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'config.json'), 'utf8'));
  COST_PARAMS = (cj && cj.cost) || {};
} catch (e) {
  console.warn('[cost] could not read public/config.json cost block: ' + e.message);
}

/* ---------- app ---------- */

const app = express();
// Behind the ALB/CloudFront TLS terminates upstream; trust the proxy so secure
// cookies and req.protocol reflect the real https request.
app.set('trust proxy', true);
app.disable('x-powered-by');

app.use(cookieSession({
  name: 'dm_session',
  keys: [config.AUTH_SECRET],
  httpOnly: true,
  sameSite: 'lax',
  secure: true,
  maxAge: 12 * 60 * 60 * 1000 // 12h
}));

/* ----- exempt routes: /health and the auth routes only ----- */

// The load balancer polls this signed out. It must never redirect (a redirect
// to sign-in reads as unhealthy and ECS kills the task on a loop).
app.get('/health', function (req, res) {
  res.set('Cache-Control', 'no-store');
  res.status(200).json({
    status: 'healthy',
    service: SERVICE_NAME,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/auth/login', function (req, res) {
  const state = crypto.randomBytes(16).toString('hex');
  req.session.oauthState = state;
  const url = oauth.generateAuthUrl({
    access_type: 'online',
    scope: ['openid', 'email', 'profile'],
    state: state,
    prompt: 'select_account',
    hd: config.GOOGLE_ALLOWED_DOMAIN
  });
  res.redirect(url);
});

app.get('/api/auth/callback/google', async function (req, res) {
  try {
    const code = req.query.code;
    const state = req.query.state;
    if (!code || !state || state !== (req.session && req.session.oauthState)) {
      return res.status(400).send('Sign-in could not be verified. <a href="/api/auth/login">Try again</a>.');
    }
    req.session.oauthState = undefined;

    const tokenResp = await oauth.getToken(code);
    const idToken = tokenResp.tokens && tokenResp.tokens.id_token;
    if (!idToken) return res.status(401).send('Google did not return an identity token. <a href="/api/auth/login">Try again</a>.');

    const ticket = await oauth.verifyIdToken({ idToken: idToken, audience: config.CLIENT_ID });
    const p = ticket.getPayload() || {};
    const email = String(p.email || '').toLowerCase();
    const domain = String(p.hd || email.split('@')[1] || '').toLowerCase();

    if (!p.email_verified) return res.status(403).send('Your Google email is not verified.');
    if (domain !== String(config.GOOGLE_ALLOWED_DOMAIN).toLowerCase()) {
      return res.status(403).send('Only ' + config.GOOGLE_ALLOWED_DOMAIN + ' accounts can use this app.');
    }
    if (ALLOWED_EMAILS.length && ALLOWED_EMAILS.indexOf(email) < 0) {
      return res.status(403).send('Your account is not on the allow-list for this app.');
    }
    if (APPROVED_EMAILS && !APPROVED_EMAILS.has(email)) {
      return res.status(403).send('You are not on the access list for this dashboard. Ask praveen@spyne.ai for access.');
    }

    req.session.user = { email: email, name: p.name || email };
    const dest = (req.session && typeof req.session.returnTo === 'string' && req.session.returnTo.charAt(0) === '/')
      ? req.session.returnTo : '/';
    req.session.returnTo = undefined;
    res.redirect(dest);
  } catch (e) {
    res.status(500).send('Sign-in failed: ' + (e && e.message ? e.message : String(e)));
  }
});

app.get('/api/auth/logout', function (req, res) {
  req.session = null;
  res.redirect('/api/auth/login');
});

/* ----- the gate: a Spyne session is required on every route below ----- */

app.use(function requireAuth(req, res, next) {
  if (req.session && req.session.user && req.session.user.email) return next();
  // Remember where they were headed so the callback can send them back.
  if (req.method === 'GET') req.session.returnTo = req.originalUrl;
  return res.redirect('/api/auth/login');
});

/* ----- cost from RDS: replaces the browser's BigQuery query (authenticated) ----- */

app.get('/api/cost', async function (req, res) {
  res.set('Cache-Control', 'no-store');
  if (!cost.configured(config)) {
    return res.status(503).json({ error: 'Cost backend (RDS) is not configured.' });
  }
  try {
    const rows = await cost.queryCost(config, COST_PARAMS);
    res.json(rows);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    console.error('[cost] /api/cost failed: ' + msg);
    res.status(500).json({ error: 'Cost query failed: ' + msg });
  }
});

/* ----- Images tab live from ClickHouse: replaces the once-a-day Google Sheet tabs (authenticated) ----- */

app.get('/api/sheet/status', function (req, res) {
  res.set('Cache-Control', 'no-store');
  res.json(Object.assign({ configured: live.configured(config) }, live.status()));
});

// ?source=<source_set> returns that set's rows only; ?limit=0 just the columns. 503 = no copy yet (the page
// then reads the sheet).
app.get('/api/sheet/:tab', function (req, res) {
  res.set('Cache-Control', 'no-store');
  if (live.ALL_TABS.indexOf(req.params.tab) < 0) return res.status(404).json({ error: 'Not a live tab.' });
  const t = live.table(req.params.tab, {
    sourceSet: typeof req.query.source === 'string' ? req.query.source : null,
    limit0: req.query.limit === '0'
  });
  if (!t) return res.status(503).json({ error: 'Live data is not ready yet.' });
  res.json(t);
});

/* ----- 360 tab data, read from the 360 dashboard for this app's own users (dm360.js) ----- */

dm360.mount(app, config);

/* ----- the authenticated app: the static dashboard ----- */

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// SPA fallback: anything else resolves to the dashboard shell.
app.get('*', function (req, res) {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', function () {
  console.log(SERVICE_NAME + ' listening on 0.0.0.0:' + PORT);
  // Logs schema + cost-query result to CloudWatch so we can verify RDS wiring
  // without a signed-in browser. Quiet on success.
  cost.selfTest(config, COST_PARAMS);
  live.start(config);
});
