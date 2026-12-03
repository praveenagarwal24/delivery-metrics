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
const kekaReport = require('./keka_report');
const kekaIngest = require('./keka_ingest');
const kekaSync = require('./keka_sync');
const live = require('./live');
const imagesDetail = require('./images_detail');
const dm360 = require('./dm360');
const guidelines = require('./guidelines');
const efficiency = require('./efficiency');
const costing = require('./costing');
const vinassignTokens = require('./vinassign_tokens');
const production = require('./production');
const throughput = require('./throughput');
const sidebarLinks = require('./sidebar_links');
const aiAccuracy = require('./ai_accuracy');
const catalogSheet = require('./catalog_sheet');
const { execFile } = require('child_process');

// The QC dashboard (/qc_team_performance) is a static page whose data is embedded.
// Rather than depend on an hourly GitHub cron (which GitHub throttles), the
// always-running container rebuilds public/qc_team_performance.html in-process:
// shortly after boot and every hour, running tools/build_qc_dashboard.py against
// ClickHouse. Page loads never hit ClickHouse; only this timer does. No-op (and
// keeps serving the last file) if CLICKHOUSE_* is not configured or a build fails.
function buildQcDashboard(cfg) {
  const env = Object.assign({}, process.env, {
    CLICKHOUSE_URL: cfg.CLICKHOUSE_URL || '',
    CLICKHOUSE_USER: cfg.CLICKHOUSE_USER || '',
    CLICKHOUSE_PASSWORD: cfg.CLICKHOUSE_PASSWORD || '',
    SLACK_QC_BOT_TOKEN: cfg.SLACK_QC_BOT_TOKEN || ''   // optional: refresh per-person QC Slack snapshot each build (separate from the guidelines SLACK_BOT_TOKEN)
  });
  if (!env.CLICKHOUSE_URL) { console.log('[qc] CLICKHOUSE_* not configured; skip dashboard build'); return; }
  execFile('python3', [path.join(__dirname, 'tools', 'build_qc_dashboard.py')],
    { env: env, timeout: 300000, maxBuffer: 16 * 1024 * 1024 },
    function (err, stdout, stderr) {
      if (err) console.warn('[qc] build failed: ' + String(stderr || err.message).slice(0, 400));
      else console.log('[qc] ' + String(stdout).trim());
    });
}
function startQcRefresh(cfg) {
  setTimeout(function () { buildQcDashboard(cfg); }, 8000);          // after boot
  setInterval(function () { buildQcDashboard(cfg); }, 15 * 60 * 1000); // every 15 min
}
const vinmig = require('./vinmig');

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

// Per-page access: each "page" (a branch of the site) has its own allow-list file
// under public/. Only addresses on a page's list may reach that page's routes, so
// the data APIs are protected per page, not just the UI. A signed-in user may reach
// a page only if they are on its list.
//   main    -> public/access.json         (the whole dashboard + its /api/* data)
//   catalog -> public/access-catalog.json (/catalog-dashboard only)
// failOpen=true means a missing/unreadable file falls back to domain-only so a bad
// file never locks everyone out (kept for the pre-existing main list). failOpen=false
// means a missing file denies the page (used for catalog, an explicitly scoped list).
// Set APP_SECRETS.ENFORCE_ACCESS_LIST=false to disable all list checks (default on).
const PAGES = {
  main:    { file: 'access.json',         failOpen: true  },
  catalog: { file: 'access-catalog.json', failOpen: false },
  qc:      { file: 'access-qc.json',      failOpen: false },
  vinassign:      { file: 'access-vinassign.json',       failOpen: false }, // /vin-assign — approved users (focused flow)
  vinassignadmin: { file: 'access-vinassign-admin.json', failOpen: false }, // /vin-assign-admin — admins (full dashboard)
  production:     { file: 'access-production.json',      failOpen: false }, // /production-dashboard (+ runtime-approved, production.js)
  throughput:     { file: null,                          failOpen: false }  // /throughput: roles in RDS + THROUGHPUT_ADMINS (throughput.allowed)
};
// Who may approve/deny/grant/revoke /production-dashboard access (read once at startup).
const PRODUCTION_ADMINS = (function () {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'access-production-admin.json'), 'utf8'));
    return new Set((Array.isArray(j) ? j : (j.users || [])).map(function (u) { return String(u.email || u).trim().toLowerCase(); }));
  } catch (e) { console.warn('[production] access-production-admin.json unreadable: ' + e.message); return new Set(); }
})();

function loadEmailSet(file) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', file), 'utf8'));
    const list = Array.isArray(j) ? j : (j && j.users) || [];
    const s = new Set();
    list.forEach(function (u) {
      const e = String((u && (u.email || u)) || '').trim().toLowerCase();
      if (e.indexOf('@') > 0) s.add(e);
    });
    return s.size ? s : null;
  } catch (e) {
    console.warn('[auth] could not read ' + file + ' allow-list: ' + e.message);
    return null;
  }
}

const ENFORCE_ACCESS_LIST = String(config.ENFORCE_ACCESS_LIST == null ? 'true' : config.ENFORCE_ACCESS_LIST).toLowerCase() !== 'false';

// Emails approved at runtime via the request->approve flow (RDS). Grants /vin-assign
// access without a redeploy. Loaded on boot and refreshed periodically + on approve.
let APPROVED_VINASSIGN = new Set();
function refreshApprovedVinassign() {
  if (!vinassignTokens.configured(config)) return Promise.resolve();
  return vinassignTokens.loadApproved(config)
    .then(function (s) { APPROVED_VINASSIGN = s; })
    .catch(function (e) { console.warn('[vinassign-access] refresh failed: ' + e.message); });
}

// /production-dashboard users approved at runtime (request -> owner approves), from RDS.
let APPROVED_PRODUCTION = new Set();
function refreshApprovedProduction() {
  if (!vinassignTokens.configured(config)) return Promise.resolve();
  return vinassignTokens.pageApproved(config, 'production')
    .then(function (s) { APPROVED_PRODUCTION = s; })
    .catch(function (e) { console.warn('[production-access] refresh failed: ' + e.message); });
}

// Load each page's list once at startup (as today). page -> Set<email> | null.
const PAGE_EMAILS = {};
Object.keys(PAGES).forEach(function (page) {
  PAGE_EMAILS[page] = ENFORCE_ACCESS_LIST && PAGES[page].file ? loadEmailSet(PAGES[page].file) : null;
  const set = PAGE_EMAILS[page];
  console.log('[auth] ' + page + ' access: ' + (set
    ? set.size + ' approved addresses (enforced)'
    : 'domain-only (' + (ENFORCE_ACCESS_LIST ? PAGES[page].file + ' unreadable, failOpen=' + PAGES[page].failOpen : 'enforcement disabled') + ')'));
});

// Does any access list approve an email outside GOOGLE_ALLOWED_DOMAIN (e.g. a named
// @spyne.co.in viewer)? If so, the login step must NOT pin Google's account picker to
// one domain, or those users can't even select their account. The callback still gates
// on domain-or-listed, so this only widens who may *reach* the callback.
const ALLOWED_DOMAIN = String(config.GOOGLE_ALLOWED_DOMAIN || '').toLowerCase();
const HAS_CROSS_DOMAIN_ALLOWED = Object.keys(PAGE_EMAILS).some(function (page) {
  const set = PAGE_EMAILS[page];
  return set && Array.from(set).some(function (e) { return e.split('@')[1] !== ALLOWED_DOMAIN; });
});
if (HAS_CROSS_DOMAIN_ALLOWED) console.log('[auth] cross-domain approved email present -> account picker not pinned to ' + ALLOWED_DOMAIN);

// Which page a request path belongs to. Anything under /catalog-dashboard is the
// catalog branch; everything else (the SPA shell, static assets, /api/*) is main.
function pageForPath(p) {
  if (p.indexOf('/qc_team_performance') === 0) return 'qc';
  if (p.indexOf('/production-dashboard') === 0) return 'production';
  if (p === throughput.BASE || p.indexOf(throughput.BASE + '/') === 0) return 'throughput';
  if (p.indexOf('/vin-assign-admin') === 0) return 'vinassignadmin';  // check before /vin-assign (prefix)
  if (p.indexOf('/vin-assign') === 0) return 'vinassign';
  return p.indexOf('/catalog-dashboard') === 0 ? 'catalog' : 'main';
}

// May this email see this page? Honors ENFORCE_ACCESS_LIST and each page's failOpen.
function emailAllowedForPage(email, page) {
  if (!ENFORCE_ACCESS_LIST) return true;
  // Runtime-approved users (request->approve flow) can open /vin-assign.
  if (page === 'vinassign' && email && APPROVED_VINASSIGN.has(String(email).toLowerCase())) return true;
  if (page === 'production' && email && (APPROVED_PRODUCTION.has(String(email).toLowerCase()) || PRODUCTION_ADMINS.has(String(email).toLowerCase()))) return true;
  if (page === 'throughput') return throughput.allowed(email);
  const set = PAGE_EMAILS[page];
  if (set) return set.has(email);
  return !!(PAGES[page] && PAGES[page].failOpen); // no list loaded -> page's fallback
}

// A user allowed on at least one page may sign in; the per-path gate decides the rest.
function emailAllowedAnywhere(email) {
  return Object.keys(PAGES).some(function (page) { return emailAllowedForPage(email, page); });
}

// Where to land a user after sign-in when their target page is off-limits: the first
// page they can see. Order defines precedence (main before catalog).
function firstAllowedPath(email) {
  if (emailAllowedForPage(email, 'main')) return '/';
  if (emailAllowedForPage(email, 'catalog')) return '/catalog-dashboard';
  if (emailAllowedForPage(email, 'qc')) return '/qc_team_performance';
  if (emailAllowedForPage(email, 'vinassign')) return '/vin-assign';
  if (emailAllowedForPage(email, 'vinassignadmin')) return '/vin-assign-admin';
  if (emailAllowedForPage(email, 'production')) return '/production-dashboard';
  if (emailAllowedForPage(email, 'throughput')) return throughput.BASE;
  return '/';
}

const oauth = new OAuth2Client(config.CLIENT_ID, config.CLIENT_SECRET, config.GOOGLE_REDIRECT_URI);

// Delivery Guidelines (/delivery-guidelines, guidelines/) is open to these domains, as on its old
// Vercel site, and is not behind the per-page access lists. A user who may open no other page
// (another domain, not on any list, or not on ALLOWED_EMAILS) gets a session limited to it.
const GUIDELINES_DOMAINS = String(config.GUIDELINES_DOMAINS || 'spyne.ai,spyne.co.in')
  .split(',').map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean);
const forGuidelines = function (p) { return typeof p === 'string' && (p === guidelines.BASE || p.indexOf(guidelines.BASE + '/') === 0 || p.indexOf(guidelines.BASE + '?') === 0); };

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
  maxAge: 24 * 60 * 60 * 1000 // 24h: sign in once a day (was 12h; 2026-11-19)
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
  const opts = {
    access_type: 'online',
    scope: ['openid', 'email', 'profile'],
    state: state,
    prompt: 'select_account'
  };
  // Guidelines and /vin-assign allow non-spyne.ai emails that are on an access list,
  // so don't narrow Google's account picker to one domain for those.
  var rt = req.session.returnTo || '';
  var anyDomain = forGuidelines(rt) || efficiency.matches(rt) || rt.indexOf('/vin-assign') === 0 || HAS_CROSS_DOMAIN_ALLOWED;
  if (!anyDomain) opts.hd = config.GOOGLE_ALLOWED_DOMAIN;
  const url = oauth.generateAuthUrl(opts);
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
    // Delivery Guidelines: any @spyne.ai / @spyne.co.in account, whatever the dashboard lists say
    const guidelinesOk = forGuidelines(req.session.returnTo) && GUIDELINES_DOMAINS.indexOf(domain) >= 0;
    // Production Efficiency (Userwise): open to @spyne.ai / @spyne.co.in, no per-user list (like guidelines)
    const efficiencyOk = efficiency.matches(req.session.returnTo) && GUIDELINES_DOMAINS.indexOf(domain) >= 0;
    const fullAccess = (domain === String(config.GOOGLE_ALLOWED_DOMAIN).toLowerCase() || emailAllowedAnywhere(email)) &&
      !(ALLOWED_EMAILS.length && ALLOWED_EMAILS.indexOf(email) < 0) &&
      !(ENFORCE_ACCESS_LIST && !emailAllowedAnywhere(email));
    if (guidelinesOk && !fullAccess) {
      req.session.user = { email: email, name: p.name || email, guidelinesOnly: true };
      const to = req.session.returnTo; req.session.returnTo = undefined;
      logGuidelinesLogin(email, p.name);
      return res.redirect(to);
    }
    // A non-full-access user (e.g. any @spyne.co.in) who came for the efficiency page gets a
    // session limited to it, just like guidelinesOnly.
    if (efficiencyOk && !fullAccess) {
      req.session.user = { email: email, name: p.name || email, efficiencyOnly: true };
      const to = req.session.returnTo; req.session.returnTo = undefined;
      return res.redirect(to);
    }
    // A verified Spyne-domain user heading to /vin-assign who isn't approved yet gets a
    // request-only session, so they can land on the page and ask for access (admin then
    // approves). They see nothing else until approved.
    var rtReq = req.session.returnTo || '';
    if (!emailAllowedAnywhere(email) && GUIDELINES_DOMAINS.indexOf(domain) >= 0 && rtReq.indexOf('/vin-assign') === 0
        && !(ALLOWED_EMAILS.length && ALLOWED_EMAILS.indexOf(email) < 0)) {
      req.session.user = { email: email, name: p.name || email, vinassignRequestOnly: true };
      req.session.returnTo = undefined;
      return res.redirect('/vin-assign');
    }
    // Any verified account in the GOOGLE_ALLOWED_DOMAIN may sign in (subject to the
    // access lists below); accounts on other domains are allowed ONLY if explicitly
    // named on an access list (e.g. a specific @spyne.co.in viewer).
    if (domain !== String(config.GOOGLE_ALLOWED_DOMAIN).toLowerCase() && !emailAllowedAnywhere(email)) {
      return res.status(403).send('Only ' + config.GOOGLE_ALLOWED_DOMAIN + ' accounts can use this app.');
    }
    if (ALLOWED_EMAILS.length && ALLOWED_EMAILS.indexOf(email) < 0) {
      return res.status(403).send('Your account is not on the allow-list for this app.');
    }
    if (ENFORCE_ACCESS_LIST && !emailAllowedAnywhere(email)) {
      return res.status(403).send('You are not on the access list for any dashboard. Ask praveen@spyne.ai for access.');
    }

    req.session.user = { email: email, name: p.name || email };
    // Honor where they were headed, but only if they may actually see that page;
    // otherwise send them to the first page they can access.
    let dest = (req.session && typeof req.session.returnTo === 'string' && req.session.returnTo.charAt(0) === '/')
      ? req.session.returnTo : '/';
    if (guidelinesOk) logGuidelinesLogin(email, p.name);
    else if (!efficiency.matches(dest) && !emailAllowedForPage(email, pageForPath(dest))) dest = firstAllowedPath(email);
    req.session.returnTo = undefined;
    res.redirect(dest);
  } catch (e) {
    res.status(500).send('Sign-in failed: ' + (e && e.message ? e.message : String(e)));
  }
});

app.get('/api/auth/logout', function (req, res) {
  req.session = null;
  // ?next=/delivery-guidelines: back to that page, which sends you to its sign-in
  res.redirect(forGuidelines(req.query.next) ? guidelines.BASE : '/api/auth/login');
});

// the old guidelines app logged its sign-ins to a Google Sheet; kept when LOGIN_LOG_URL is set
function logGuidelinesLogin(email, name) {
  if (!config.LOGIN_LOG_URL) return;
  fetch(config.LOGIN_LOG_URL, { method: 'POST', body: JSON.stringify({ secret: config.LOGIN_LOG_SECRET, email: email, name: name || '' }) })
    .catch(function (e) { console.error('[guidelines] login log failed', e.message); });
}

// Slack webhook for Delivery Guidelines: no session (Slack signs each request instead)
guidelines.mountPublic(app, config);

// Keka attendance ingest (POST /api/keka-ingest): bearer-token check of its own, no session (keka_ingest.js)
kekaIngest.mountPublic(app, config);
// Efficiency targets for the Metabase sync job (GET /production-efficiency-userwise/api/targets-sync, X-Sync-Token)
efficiency.mountPublic(app, config);
// Daily Production Costing sheet feed (GET /costing/bulk-qc.csv, X-Costing-Token; costing.js)
costing.mountPublic(app, config);

// VIN Migration (/vin-migration): anyone with a Spyne console login, via Google; its own sign-in (vinmig.js)
vinmig.mount(app, config);

/* The browser-tab icon (Spyne mark), served before the gates so every page and every signed-in
   user gets it, whatever pages they may open. Not data. /favicon.ico for browsers that ask for it. */
app.get(['/favicon.svg', '/favicon.ico'], function (req, res) {
  res.set({ 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
  res.sendFile(path.join(__dirname, 'public', 'favicon.svg'));
});

/* ----- the gate: a Spyne session is required on every route below ----- */

app.use(function requireAuth(req, res, next) {
  if (req.session && req.session.user && req.session.user.email) return next();
  // the guidelines / efficiency pages' own requests get a 401 (the page reloads into sign-in), not a redirect
  if (req.path.indexOf(guidelines.BASE + '/api/') === 0) return res.status(401).json({ error: 'login required' });
  if (req.path.indexOf(efficiency.BASE + '/api/') === 0) return res.status(401).json({ error: 'login required' });
  if (req.path.indexOf(throughput.BASE + '/api/') === 0) return res.status(401).json({ error: 'login required' });
  // A page's own data request (fetch, not a navigation) after the 24 h sign-in ran out: answer 401 JSON. A redirect
  // to Google can't be followed by fetch and shows up as "Failed to fetch" (2026-11-25).
  if (req.path.indexOf('/api/') === 0 && req.get('Sec-Fetch-Mode') && req.get('Sec-Fetch-Mode') !== 'navigate') {
    return res.status(401).json({ error: 'Your sign-in has expired. Reload the page to sign in again.' });
  }
  // Remember where they were headed so the callback can send them back.
  if (req.method === 'GET') req.session.returnTo = req.originalUrl;
  return res.redirect('/api/auth/login');
});

/* ----- Delivery Guidelines (guidelines/): any signed-in user, before the per-page lists ----- */

guidelines.mountPrivate(app, config);

/* ----- Production Efficiency (Userwise): page + per-user data (efficiency.js) -----
   Mounted here (after the gate, before the per-page lists) so an efficiency-only session
   can reach its own page while being kept out of everything else. */
efficiency.mountPrivate(app, config);

/* ----- /index: a directory of every page, filtered to what this user may open ----- */
// Links live in public/index-links.json (edit + redeploy to add more). A link with a
// `page` key is shown only to users on that page's access list; without one it is
// shown to everyone signed in. Registered before the per-page gate so any signed-in
// user (incl. guidelines-only sessions) can open it.
function escHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
// Spyne logo (wordmark recoloured to currentColor so it follows the theme), inlined once.
let SPYNE_LOGO = '';
try { SPYNE_LOGO = fs.readFileSync(path.join(__dirname, 'public', 'spyne-logo.svg'), 'utf8').replace(/<\?xml[^>]*>/, '').trim(); }
catch (e) { console.warn('[index] spyne-logo.svg missing: ' + e.message); }

function renderIndex(user, origin) {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'index-links.json'), 'utf8')); }
  catch (e) { console.error('[index] could not read index-links.json: ' + e.message); }
  // `tabs` (current) or legacy `sections` (all folded into one Dashboards tab).
  let tabs = cfg.tabs;
  if (!Array.isArray(tabs)) {
    tabs = [{ id: 'dashboards', title: 'Dashboards', links: [].concat.apply([], (cfg.sections || []).map(function (s) { return s.links || []; })) }];
  }
  const email = user.email;
  const canSee = function (l) {
    if (!l.page) return true;
    if (user.guidelinesOnly) return false;
    return emailAllowedForPage(email, l.page);
  };
  const extIcon = '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M9 2h5v5M14 2 7.5 8.5M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const vis = tabs.map(function (t, i) {
    return { id: String(t.id || ('tab' + i)).replace(/[^\w-]/g, ''), title: t.title || ('Tab ' + (i + 1)), links: (t.links || []).filter(canSee) };
  });
  const tabBtns = vis.map(function (t, i) {
    return '<button class="tab" role="tab" id="t-' + t.id + '" data-tab="' + t.id + '" aria-controls="p-' + t.id + '" aria-selected="' + (i === 0) + '">'
      + escHtml(t.title) + '<span class="count">' + t.links.length + '</span></button>';
  }).join('');
  // Long URLs (Google Sheets etc.) are shown shortened; full URL stays in href + hover title.
  function shortUrl(u) {
    const m = u.match(/^(https:\/\/docs\.google\.com\/(?:spreadsheets|document|presentation)\/d\/)([^/?#]+)/);
    if (m) return m[1] + m[2].slice(0, 8) + '\u2026';
    return u.length > 64 ? u.slice(0, 63) + '\u2026' : u;
  }
  const panels = vis.map(function (t, i) {
    let body;
    if (!t.links.length) {
      body = '<div class="empty"><div class="empty-t">No ' + escHtml(t.title.toLowerCase()) + ' added yet</div>'
        + '<div class="empty-d">Links added to this tab will show up here.</div></div>';
    } else {
      body = '<table><thead><tr><th class="sl">Sl. No.</th><th>Name</th><th>Description</th><th>Link</th></tr></thead><tbody>'
        + t.links.map(function (l, k) {
          const ext = /^https?:\/\//i.test(l.href);
          const full = ext ? l.href : origin + (l.href.charAt(0) === '/' ? '' : '/') + l.href;
          let host = '';
          try { host = new URL(full).host.replace(/\.spyne\.ai$/, ''); } catch (e) {}
          const a = ' href="' + escHtml(full) + '" target="_blank" rel="noopener"';
          const hay = (l.title + ' ' + (l.desc || '') + ' ' + full).toLowerCase();
          return '<tr data-q="' + escHtml(hay) + '"><td class="sl">' + (k + 1) + '</td>'
            + '<td class="nm"><a' + a + '>' + escHtml(l.title) + '</a>' + (host ? '<span class="host">' + escHtml(host) + '</span>' : '') + '</td>'
            + '<td class="d">' + escHtml(l.desc) + '</td>'
            + '<td class="u"><a' + a + ' title="' + escHtml(full) + '">' + escHtml(shortUrl(full)) + extIcon + '</a></td></tr>';
        }).join('')
        + '</tbody></table><div class="nores" hidden>No matches in this tab.</div>';
    }
    return '<section class="panel" role="tabpanel" id="p-' + t.id + '" aria-labelledby="t-' + t.id + '"' + (i === 0 ? '' : ' hidden') + '>' + body + '</section>';
  }).join('');

  const css = ''
    + ':root{--bg:#f5f6fa;--surface:#fff;--ink:#0f1221;--mute:#5b6175;--faint:#8a90a3;--line:#e6e8ef;--hover:#f3f4fa;--link:#2f5bea;--chip:#eef1fb;'
    + '--brand:linear-gradient(90deg,#FF003D 0%,#FF7700 25%,#FFCC00 50%,#00C488 75%,#01C6DC 100%)}'
    + '@media (prefers-color-scheme:dark){:root{--bg:#0d0f17;--surface:#151826;--ink:#eceef5;--mute:#a3a9bc;--faint:#7b8197;--line:#262a3b;--hover:#1c2031;--link:#86a3ff;--chip:#20253a}}'
    + '*{box-sizing:border-box}html,body{height:100%}'
    + 'body{margin:0;background:var(--bg);color:var(--ink);font:14.5px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}'
    + '.app{height:100vh;height:100dvh;display:flex;flex-direction:column}'
    + '.strip{height:3px;background:var(--brand);flex:none}'
    + '.top{flex:none;background:var(--surface);border-bottom:1px solid var(--line)}'
    + '.in{max-width:1200px;margin:0 auto;padding:0 20px}'
    + '.bar{display:flex;align-items:center;gap:16px;padding:14px 0}'
    + '.logo{display:flex;align-items:center;color:var(--ink)}.logo svg{height:30px;width:auto;display:block}'
    + '.sep{width:1px;height:26px;background:var(--line)}'
    + '.ttl{display:flex;flex-direction:column;line-height:1.2}.ttl b{font-size:16px;font-weight:650}.ttl span{font-size:12.5px;color:var(--mute)}'
    + '.who{margin-left:auto;display:flex;align-items:center;gap:10px;font-size:13px;color:var(--mute)}'
    + '.av{width:28px;height:28px;border-radius:50%;display:grid;place-items:center;font-weight:600;font-size:12px;color:var(--surface);background:var(--ink);box-shadow:0 0 0 2px var(--surface),0 0 0 3.5px #01C6DC}'
    + '.who a{color:var(--mute);text-decoration:none;border:1px solid var(--line);padding:4px 10px;border-radius:7px}.who a:hover{color:var(--ink);border-color:var(--faint)}'
    + '.nav{display:flex;align-items:flex-end;gap:16px;flex-wrap:wrap}'
    + '.tabs{display:flex;gap:4px;overflow-x:auto;scrollbar-width:none}'
    + '.tab{appearance:none;background:none;border:0;cursor:pointer;font:inherit;font-weight:550;color:var(--mute);padding:10px 12px 12px;position:relative;white-space:nowrap;display:flex;align-items:center;gap:8px}'
    + '.tab:hover{color:var(--ink)}.tab[aria-selected="true"]{color:var(--ink)}'
    + '.tab[aria-selected="true"]::after{content:"";position:absolute;left:8px;right:8px;bottom:-1px;height:3px;border-radius:3px 3px 0 0;background:var(--brand)}'
    + '.tab:focus-visible{outline:2px solid var(--link);outline-offset:-2px;border-radius:6px}'
    + '.count{font-size:11.5px;font-weight:600;background:var(--chip);color:var(--mute);border-radius:999px;padding:1px 8px;font-variant-numeric:tabular-nums}'
    + '.search{margin-left:auto;margin-bottom:8px;position:relative}'
    + '.search input{font:inherit;font-size:13.5px;width:260px;max-width:100%;padding:7px 12px 7px 32px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink)}'
    + '.search input:focus{outline:none;border-color:var(--link);background:var(--surface)}'
    + '.search svg{position:absolute;left:10px;top:50%;transform:translateY(-50%);width:14px;height:14px;color:var(--faint)}'
    + '.main{flex:1;min-height:0;overflow:auto}'
    + '.main .in{padding-top:20px;padding-bottom:40px}'
    + '.panel{background:var(--surface);border:1px solid var(--line);border-radius:12px;overflow:clip}'
    + 'table{width:100%;border-collapse:collapse}'
    + 'thead th{position:sticky;top:0;z-index:1;background:var(--surface);box-shadow:inset 0 -1px 0 var(--line);text-align:left;font-size:11.5px;text-transform:uppercase;letter-spacing:.06em;color:var(--faint);font-weight:600;padding:11px 14px;white-space:nowrap}'
    + 'td{padding:12px 14px;border-top:1px solid var(--line);vertical-align:top}tbody tr:first-child td{border-top:0}'
    + 'tbody tr:hover td{background:var(--hover)}'
    + '.sl{width:78px;text-align:right;color:var(--faint);font-variant-numeric:tabular-nums}'
    + 'td.nm{width:250px}td.nm a{color:var(--ink);font-weight:600;text-decoration:none}td.nm a:hover{color:var(--link)}'
    + '.host{display:block;font-size:12px;color:var(--faint);margin-top:2px}'
    + 'td.d{color:var(--mute)}'
    + 'td.u{white-space:nowrap}td.u a{color:var(--link);font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;text-decoration:none;display:inline-flex;align-items:center;gap:6px}td.u a:hover{text-decoration:underline}'
    + '.ic{width:12px;height:12px;flex:none;opacity:.7}'
    + '.empty{padding:56px 20px;text-align:center}.empty-t{font-weight:600;margin-bottom:4px}.empty-d{color:var(--mute);font-size:13.5px}'
    + '.nores{padding:28px;text-align:center;color:var(--mute)}'
    + '@media (max-width:820px){.sep,.ttl span{display:none}.who span.em{display:none}.search{margin-left:0;width:100%}.search input{width:100%}'
    + 'thead{display:none}table,tbody,tr,td{display:block;width:auto!important}'
    + 'tr{display:grid!important;grid-template-columns:34px minmax(0,1fr);padding:10px 4px;border-top:1px solid var(--line)}tbody tr:first-child{border-top:0}'
    + 'td{border:0!important;padding:2px 8px;white-space:normal!important;min-width:0}td.sl{grid-row:span 3;text-align:right}td.nm,td.d,td.u{grid-column:2}td.u a{word-break:break-all}}';

  const js = ''
    + '(function(){var tabs=[].slice.call(document.querySelectorAll(".tab")),q=document.getElementById("q");'
    + 'function show(id,push){var ok=tabs.some(function(t){return t.dataset.tab===id});if(!ok)id=tabs[0]&&tabs[0].dataset.tab;'
    + 'tabs.forEach(function(t){var on=t.dataset.tab===id;t.setAttribute("aria-selected",on);t.tabIndex=on?0:-1;document.getElementById("p-"+t.dataset.tab).hidden=!on});'
    + 'if(push&&history.replaceState)history.replaceState(null,"","#"+id);filter()}'
    + 'function filter(){var v=(q.value||"").trim().toLowerCase();document.querySelectorAll(".panel").forEach(function(p){var rows=p.querySelectorAll("tbody tr"),n=0;'
    + 'rows.forEach(function(r){var m=!v||r.dataset.q.indexOf(v)>=0;r.hidden=!m;if(m)n++});var nr=p.querySelector(".nores");if(nr)nr.hidden=n>0||!rows.length})}'
    + 'tabs.forEach(function(t,i){t.addEventListener("click",function(){show(t.dataset.tab,true)});'
    + 't.addEventListener("keydown",function(e){var d=e.key==="ArrowRight"?1:e.key==="ArrowLeft"?-1:0;if(!d)return;var n=tabs[(i+d+tabs.length)%tabs.length];n.focus();show(n.dataset.tab,true)})});'
    + 'q.addEventListener("input",filter);document.addEventListener("keydown",function(e){if(e.key==="/"&&document.activeElement!==q){e.preventDefault();q.focus()}});'
    + 'show(location.hash.slice(1),false)})();';

  const initial = escHtml(String(email || '?').charAt(0).toUpperCase());
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Delivery Index · Spyne</title>'
    + '<link rel="icon" type="image/svg+xml" href="/favicon.svg"><style>' + css + '</style></head><body><div class="app">'
    + '<div class="strip"></div><header class="top"><div class="in">'
    + '<div class="bar"><span class="logo" aria-label="Spyne">' + SPYNE_LOGO + '</span><span class="sep"></span>'
    + '<div class="ttl"><b>Delivery Index</b><span>Every delivery tool, sheet and report in one place</span></div>'
    + '<div class="who"><span class="av">' + initial + '</span><span class="em">' + escHtml(email) + '</span><a href="/api/auth/logout">Sign out</a></div></div>'
    + '<div class="nav"><div class="tabs" role="tablist" aria-label="Link groups">' + tabBtns + '</div>'
    + '<label class="search"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m11 11 3.5 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
    + '<input id="q" type="search" placeholder="Search links  ( / )" aria-label="Search links" autocomplete="off"></label></div>'
    + '</div></header><main class="main"><div class="in">' + panels + '</div></main></div>'
    + '<script>' + js + '</script></body></html>';
}

app.get(['/index', '/index/'], function (req, res) {
  res.set('Cache-Control', 'no-cache');
  res.type('html').send(renderIndex(req.session.user, req.protocol + '://' + req.get('host')));
});
// A branded "access needed" page with a one-click "Request approval" (mailto to the
// approver, prefilled with the signed-in email and the page they wanted). links = HTML
// of pages they CAN open, or ''.
function deniedHtml(email, page, links) {
  var pretty = page === 'vinassign' ? 'the VIN Assign tool (/vin-assign)'
    : page === 'vinassignadmin' ? 'the VIN Assign admin dashboard'
    : page === 'qc' ? 'the QC Team Performance page'
    : page === 'production' ? 'the Production Dashboard'
    : page === 'throughput' ? 'the Production Throughput page'
    : page === 'catalog' ? 'the Catalog dashboard' : 'this page';
  var head = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>Access needed</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">'
    + '<div style="font-family:system-ui,-apple-system,sans-serif;max-width:470px;margin:12vh auto;padding:28px;text-align:center;color:#111">'
    + '<h2 style="margin:0 0 8px">Access needed</h2>'
    + '<p style="color:#555;line-height:1.55;margin:0 0 20px">You\u2019re signed in as <b>' + (email || '') + '</b>, but your account isn\u2019t approved for ' + pretty + '.</p>';
  var tail = (links ? '<p style="color:#555;font-size:13px;margin:18px 0 0">You can open: ' + links + '</p>' : '') + '</div>';
  // /vin-assign: a real in-app request that an admin approves (no email needed).
  if (page === 'vinassign' || page === 'production') {
    var rqUrl = page === 'production' ? '/production-dashboard/api/access-request' : '/api/vin-assign/access-request';
    var back = page === 'production' ? '/production-dashboard' : '/vin-assign';
    var who = page === 'production' ? 'The page owner' : 'An admin';
    return head
      + '<button id="rq" style="display:inline-block;background:#5c7cfa;color:#fff;border:none;padding:11px 22px;border-radius:9px;font-weight:600;font-size:14px;cursor:pointer">Request access</button>'
      + '<div id="msg" style="color:#777;font-size:13px;margin:16px 0 0;line-height:1.5"></div>'
      + '<script>var b=document.getElementById("rq"),m=document.getElementById("msg");'
      + 'b.onclick=function(){b.disabled=true;b.textContent="Requesting\u2026";'
      + 'fetch(' + JSON.stringify(rqUrl) + ',{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"})'
      + '.then(function(r){return r.json().catch(function(){return{}});})'
      + '.then(function(j){if(j&&j.ok){b.style.display="none";m.innerHTML="\u2705 <b>Request sent.</b> ' + who + ' will approve it \u2014 you\u2019ll get access once approved. <a href=\\"' + back + '\\">Reload</a> to check.";}'
      + 'else{b.disabled=false;b.textContent="Request access";m.textContent="Could not send: "+((j&&j.error)||"try again");}})'
      + '.catch(function(){b.disabled=false;b.textContent="Request access";m.textContent="Network error \u2014 try again.";});};</script>'
      + tail;
  }
  // Other pages: email the approver.
  var subj = encodeURIComponent('Access request: ' + (page || 'dashboard'));
  var body = encodeURIComponent('Please approve my access to ' + pretty + '.\n\nEmail: ' + (email || '') + '\nPage: ' + (page || '') + '\n');
  var mail = 'mailto:praveen@spyne.ai?subject=' + subj + '&body=' + body;
  return head
    + '<a href="' + mail + '" style="display:inline-block;background:#5c7cfa;color:#fff;text-decoration:none;padding:11px 20px;border-radius:9px;font-weight:600">Request approval</a>'
    + '<p style="color:#999;font-size:12px;margin:16px 0 0">This emails praveen@spyne.ai with your address.</p>'
    + tail;
}

// A guidelines-only session (signed in through /delivery-guidelines, not on any dashboard's list)
// gets the dashboard's own "not on the access list" answer for every other page, as if it had
// signed in there (no redirect: the per-page gate below would loop on "/" for such a user).
app.use(function (req, res, next) {
  // efficiency-only sessions reach their own page above (efficiency.mountPrivate); here they are,
  // like guidelines-only sessions, kept out of every other page.
  if (!req.session.user.guidelinesOnly && !req.session.user.efficiencyOnly) return next();
  if (req.method === 'GET' && req.accepts('html')) {
    return res.status(403).send(deniedHtml(req.session.user.email, pageForPath(req.path), ''));
  }
  return res.status(403).json({ error: 'Not on the access list for this page.' });
});

/* ----- per-page gate: signed in is not enough; you must be on THIS page's list ----- */

app.use(function requirePageAccess(req, res, next) {
  const email = req.session.user.email;
  // Any signed-in user may request access (incl. request-only sessions).
  if (req.path === '/api/vin-assign/access-request') return next();
  if (req.path === production.BASE + '/api/access-request' && req.method === 'POST') return next();
  // Admin-only: managing access requests.
  if (req.path.indexOf('/api/vin-assign/access-requests') === 0) {
    if (emailAllowedForPage(email, 'vinassignadmin')) return next();
    return res.status(403).json({ error: 'Admins only.' });
  }
  // Token store API: usable by anyone allowed on either vin-assign page (self-scoped).
  if (req.path.indexOf('/api/vin-assign') === 0) {
    if (emailAllowedForPage(email, 'vinassign') || emailAllowedForPage(email, 'vinassignadmin')) return next();
    return res.status(403).json({ error: 'Not allowed.' });
  }
  const page = pageForPath(req.path);
  if (emailAllowedForPage(email, page)) return next();
  // A plain landing on "/" they can't see → bounce to a page they can (graceful default).
  if (req.method === 'GET' && req.path === '/') return res.redirect(firstAllowedPath(email));
  // An explicit page they lack, or a data call → say so, with links to what they can open.
  if (req.method === 'GET' && req.accepts('html')) {
    const links = Object.keys(PAGES)
      .filter(function (pg) { return emailAllowedForPage(email, pg); })
      .map(function (pg) { var href = pg === 'main' ? '/' : pg === 'qc' ? '/qc_team_performance' : pg === 'vinassign' ? '/vin-assign' : pg === 'vinassignadmin' ? '/vin-assign-admin' : pg === 'production' ? '/production-dashboard' : pg === 'throughput' ? throughput.BASE : '/' + pg + '-dashboard'; return '<a href="' + href + '">' + pg + '</a>'; })
      .join(' · ');
    return res.status(403).send(deniedHtml(email, page, links));
  }
  return res.status(403).json({ error: 'Not on the access list for this page.' });
});

/* ----- catalog dashboard data: restricted sheet read via service account (catalog list) ----- */
catalogSheet.mount(app, config);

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

/* ----- Keka attendance report (RDS table keka_daily_status), under the QC page's access list ----- */
kekaReport.mount(app, config, function () { return cost.getPool(config); });

/* ----- Images tab live from ClickHouse: replaces the once-a-day Google Sheet tabs (authenticated) ----- */

// Refresh data button: force a refresh of the live tabs (15-min cooldown, one at a time). The page then polls /status.
app.post('/api/sheet/refresh', function (req, res) {
  res.set('Cache-Control', 'no-store');
  res.json(live.refreshNow(config));
});

app.get('/api/sheet/status', function (req, res) {
  res.set('Cache-Control', 'no-store');
  res.json(Object.assign({ configured: live.configured(config) }, live.status()));
});

// ?source=<source_set> returns that set's rows only; ?limit=0 just the columns. 503 = no copy yet (the page
// then reads the sheet).
app.get('/api/sheet/:tab', function (req, res) {
  res.set('Cache-Control', 'no-store');
  if (live.ALL_TABS.indexOf(req.params.tab) < 0) return res.status(404).json({ error: 'Not a live tab.' });
  live.ensureFresh(config);   // refresh on view: starts a background refresh if this data is > 60 min old
  const t = live.table(req.params.tab, {
    sourceSet: typeof req.query.source === 'string' ? req.query.source : null,
    limit0: req.query.limit === '0'
  });
  if (!t) return res.status(503).json({ error: 'Live data is not ready yet.' });
  res.json(t);
});

/* ----- Images "Who pulled down" drill-down: per-VIN rows for a clicked enterprise/issue ----- */
imagesDetail.mount(app, config, live);

/* ----- vin-assign: per-user token store (RDS, encrypted; session-scoped) ----- */
function decodeStudioUserId(token) {
  try {
    var b = String(token || '').replace(/-/g, '+').replace(/_/g, '/');
    var j = JSON.parse(Buffer.from(b, 'base64').toString('utf8'));
    return j && j.userId ? String(j.userId) : '';
  } catch (e) { return ''; }
}
app.get('/api/vin-assign/tokens', async function (req, res) {
  res.set('Cache-Control', 'no-store');
  if (!vinassignTokens.configured(config)) return res.json({ configured: false });
  try {
    const t = await vinassignTokens.getTokens(config, req.session.user.email); // own email only
    res.json({ configured: true, qc_token: t.qc_token || '', editor_token: t.editor_token || '',
      qc_user_id: t.qc_user_id || '', editor_user_id: t.editor_user_id || '' });
  } catch (e) { res.status(500).json({ error: (e && e.message) || 'read failed' }); }
});
app.post('/api/vin-assign/tokens', express.json({ limit: '32kb' }), async function (req, res) {
  res.set('Cache-Control', 'no-store');
  if (!vinassignTokens.configured(config)) return res.status(503).json({ error: 'RDS not configured' });
  const role = req.body && req.body.role;
  const token = req.body && req.body.token;
  if (role !== 'qc' && role !== 'editor') return res.status(400).json({ error: 'bad role' });
  if (typeof token !== 'string' || token.length < 10 || token.length > 8192) return res.status(400).json({ error: 'bad token' });
  try {
    await vinassignTokens.saveToken(config, req.session.user.email, role, token, decodeStudioUserId(token));
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: (e && e.message) || 'save failed' }); }
});

/* ----- vin-assign: request access -> admin approve ----- */
app.post('/api/vin-assign/access-request', express.json({ limit: '8kb' }), async function (req, res) {
  res.set('Cache-Control', 'no-store');
  if (!vinassignTokens.configured(config)) return res.status(503).json({ error: 'RDS not configured' });
  try {
    await vinassignTokens.requestAccess(config, req.session.user.email, req.session.user.name || '');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: (e && e.message) || 'request failed' }); }
});
app.get('/api/vin-assign/access-requests', async function (req, res) {   // admin (gated above)
  res.set('Cache-Control', 'no-store');
  if (!vinassignTokens.configured(config)) return res.json({ configured: false, rows: [] });
  try { res.json({ configured: true, rows: await vinassignTokens.listRequests(config) }); }
  catch (e) { res.status(500).json({ error: (e && e.message) || 'list failed' }); }
});
app.post('/api/vin-assign/access-requests/decide', express.json({ limit: '8kb' }), async function (req, res) { // admin
  res.set('Cache-Control', 'no-store');
  if (!vinassignTokens.configured(config)) return res.status(503).json({ error: 'RDS not configured' });
  const email = (req.body && req.body.email || '').toLowerCase();
  const decision = req.body && req.body.decision;
  if (!email || (decision !== 'approved' && decision !== 'denied')) return res.status(400).json({ error: 'bad params' });
  try {
    await vinassignTokens.decideRequest(config, email, decision, req.session.user.email);
    await refreshApprovedVinassign();   // take effect immediately
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: (e && e.message) || 'decide failed' }); }
});

/* ----- /production-dashboard: Metabase dashboard 1093 replica, SQL run on ClickHouse (production.js) ----- */
production.mount(app, config, {
  live: live,
  isAdmin: function (email) { return PRODUCTION_ADMINS.has(String(email || '').toLowerCase()); },
  refreshApproved: refreshApprovedProduction,
  access: {
    request: function (page, email, name) { return vinassignTokens.pageRequest(config, page, email, name); },
    list: function (page) { return vinassignTokens.pageList(config, page); },
    decide: function (page, email, decision, by) { return vinassignTokens.pageDecide(config, page, email, decision, by); }
  }
});

/* ----- /throughput: daily work log + roster + approvals, RDS schema throughput (throughput.js) ----- */
throughput.mount(app, config, { live: live });

/* ----- 360 tab data, read from the 360 dashboard for this app's own users (dm360.js) ----- */

dm360.mount(app, config);

/* ----- AI Accuracy (Images) page: /ai-accuracy-images (ai_accuracy.js; main access list) ----- */

aiAccuracy.mount(app, config, { live: live });
// Ensure the vin-assign tables exist + load the approved-emails cache (best-effort).
vinassignTokens.ensureTable(config).then(function () {
  console.log('[vinassign-tokens] tables ready');
  return refreshApprovedVinassign();
}).then(function () {
  console.log('[vinassign-access] approved cache: ' + APPROVED_VINASSIGN.size);
  setInterval(refreshApprovedVinassign, 60000);
  return refreshApprovedProduction().then(function () {
    console.log('[production-access] approved cache: ' + APPROVED_PRODUCTION.size);
    setInterval(refreshApprovedProduction, 60000);
  });
}).catch(function (e) { console.warn('[vinassign-tokens] ensureTable: ' + e.message); });

// Sidebar custom links (RDS vinassign.sidebar_links). Runs after vinassign_tokens
// creates the schema, so the table creation succeeds.
(function () {
  let sbAccess = [];
  try {
    const cj = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'config.json'), 'utf8'));
    sbAccess = (cj.sidebarAccess || []).map(function (e) { return String(e).trim().toLowerCase(); });
  } catch (e) { /* no config.json */ }
  if (sbAccess.length) {
    sidebarLinks.ensureTable(config)
      .then(function () { console.log('[sidebar-links] table ready'); })
      .catch(function (e) { console.warn('[sidebar-links] ensureTable: ' + e.message); });
    sidebarLinks.mount(app, config, sbAccess);
  }
})();

/* ----- QC dashboard: Slack image proxy -----
 * Slack file URLs (files.slack.com) are private and need the bot token; the browser
 * can't load them directly. This streams a Slack image through the server using the QC
 * bot token so the drill-down can show previews. Under /qc_team_performance so it's
 * gated to the qc allow-list by requirePageAccess; only Slack file URLs are allowed. */
app.get('/qc_team_performance/slack-img', async function (req, res) {
  const u = String((req.query && req.query.u) || '');
  if (!/^https:\/\/files\.slack\.com\//.test(u)) return res.status(400).send('bad url');
  const tok = config.SLACK_QC_BOT_TOKEN;
  if (!tok) return res.status(503).send('slack not configured');
  try {
    const r = await fetch(u, { headers: { Authorization: 'Bearer ' + tok } });
    if (!r.ok) return res.status(502).send('upstream ' + r.status);
    const ct = r.headers.get('content-type') || 'image/png';
    if (!/^image\//.test(ct)) return res.status(415).send('not an image');
    res.set('Content-Type', ct);
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) { res.status(502).send('fetch failed'); }
});

/* ----- the authenticated app: the static dashboard ----- */

// The QC dashboard HTML is regenerated in-place every 15 min; never let a browser
// serve a cached copy, or users see stale data. setHeaders runs during static
// serving so this Cache-Control takes precedence over express.static's default
// ("public, max-age=0"), which a browser could otherwise serve from cache.
app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  setHeaders: function (res, filePath) {
    if (filePath.indexOf('qc_team_performance') >= 0) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.set('Pragma', 'no-cache');
    }
  }
}));

/* ----- vin-assign: "Reported" lookup (staging page /vin-assign-admin-staging) -----
 * Body {sku_ids:[...]} (the page's pending SKUs). Returns the ones whose LAST move into qc_unassigned
 * came from qc_done (old_status = 'qc_done' AND updated_status = 'qc_unassigned'), i.e. QC was done and
 * the SKU was sent back (reported). One read-only ClickHouse query on sku_activity_log, last 30 days only,
 * per-SKU cache 5 min. Measured: 400 SKUs ~0.5 GB read, ~80 MB, <0.1 s. Gated with the other /api/vin-assign
 * routes (either vin-assign page). */
const REPORTED_TTL = 5 * 60 * 1000;
const reportedCache = new Map();   // sku_id -> { at, reported }
app.post('/api/vin-assign/reported', express.json({ limit: '512kb' }), async function (req, res) {
  res.set('Cache-Control', 'no-store');
  if (!live.configured(config)) return res.status(503).json({ error: 'ClickHouse not configured' });
  const ids = Array.isArray(req.body && req.body.sku_ids) ? req.body.sku_ids : [];
  const clean = [...new Set(ids.map(function (x) { return String(x || '').trim(); }).filter(function (x) { return /^[A-Za-z0-9_-]{6,64}$/.test(x); }))];
  if (clean.length > 5000) return res.status(400).json({ error: 'Too many SKUs (max 5000).' });
  const now = Date.now(), out = [], ask = [];
  clean.forEach(function (id) {
    const c = reportedCache.get(id);
    if (c && now - c.at < REPORTED_TTL) { if (c.reported) out.push(id); } else ask.push(id);
  });
  if (ask.length) {
    const sql = "SELECT sku_id FROM eventila.sku_activity_log\n" +
      "WHERE created_on >= now() - INTERVAL 30 DAY\n" +
      "  AND sku_id IN (" + ask.map(function (x) { return "'" + x + "'"; }).join(',') + ")\n" +
      "  AND updated_status = 'qc_unassigned'\n" +
      "GROUP BY sku_id\n" +
      "HAVING argMax(old_status, created_on) = 'qc_done'";
    try {
      const j = await live.runClickHouse(config, sql);   // single attempt, no retry
      const hit = new Set((j.data || []).map(function (r) { return String(r[0]); }));
      ask.forEach(function (id) { reportedCache.set(id, { at: now, reported: hit.has(id) }); if (hit.has(id)) out.push(id); });
      if (reportedCache.size > 50000) reportedCache.clear();
    } catch (e) {
      console.error('[vin-assign] reported lookup failed:', e.message);
      return res.status(502).json({ error: 'Could not check reported SKUs. Try again shortly.' });
    }
  }
  res.json({ reported: out });
});

// Staging copy of the admin dashboard (same admin access list: pageForPath maps any /vin-assign-admin* path).
app.get(['/vin-assign-admin-staging', '/vin-assign-admin-staging/'], function (req, res) {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'vin-assign-staging.html'));
});

// /vin-assign-admin serves the same page as /vin-assign (express.static already
// serves /vin-assign -> vin-assign.html); the page switches to the full dashboard
// from the URL path. Gated to admins by requirePageAccess (pageForPath).
app.get(['/vin-assign-admin', '/vin-assign-admin/'], function (req, res) {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'vin-assign.html'));
});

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
  startQcRefresh(config);
  guidelines.start(config);
  throughput.start(config, live);
  kekaSync.start(config);
});
