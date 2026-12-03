'use strict';
/**
 * Catalog dashboard data, read server-side from the (restricted) catalog Google Sheet.
 *
 * The sheet is NOT public: it is shared (Viewer) with the service account
 * catalog-dashboard-reader@inspired-frame-453018-r2.iam.gserviceaccount.com, whose JSON key
 * lives only in APP_SECRETS.CATALOG_SA_KEY (raw JSON or base64 of it). The route sits under
 * /catalog-dashboard so requirePageAccess gates it with the catalog access list.
 *
 *   GET /catalog-dashboard/api/sheet?tab=Master            -> text/csv
 *   GET /catalog-dashboard/api/sheet?tab=Data%20VIN%20Level-1
 */
const { JWT } = require('google-auth-library');

const SHEET_ID = '1_IwAbspIesz7p3VQ75MWPu-LkUQTvdE5yvamt816db0';
const TABS = ['Master', 'Data VIN Level-1'];   // the only tabs the page reads
const SCOPES = ['https://www.googleapis.com/auth/spreadsheets.readonly'];
const CACHE_MS = 30 * 1000;                     // absorb bursts; Sync still sees fresh data

let client = null;
const cache = {};                               // tab -> { at, csv }

function parseKey(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  const s = String(raw).trim();
  return JSON.parse(s.charAt(0) === '{' ? s : Buffer.from(s, 'base64').toString('utf8'));
}

function getClient(config) {
  if (client) return client;
  const key = parseKey(config.CATALOG_SA_KEY);
  if (!key || !key.client_email || !key.private_key) return null;
  client = new JWT({ email: key.client_email, key: key.private_key, scopes: SCOPES });
  return client;
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCsv(values) {
  const width = values.reduce(function (m, r) { return Math.max(m, r.length); }, 0);
  return values.map(function (r) {
    const out = [];
    for (let i = 0; i < width; i++) out.push(csvCell(r[i]));
    return out.join(',');
  }).join('\n');
}

async function readTab(config, tab) {
  const hit = cache[tab];
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.csv;
  const c = getClient(config);
  if (!c) throw Object.assign(new Error('CATALOG_SA_KEY is not configured.'), { status: 503 });
  const url = 'https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID +
    '/values/' + encodeURIComponent("'" + tab.replace(/'/g, "''") + "'") +
    '?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS';
  const r = await c.request({ url: url });
  const csv = toCsv((r.data && r.data.values) || []);
  cache[tab] = { at: Date.now(), csv: csv };
  return csv;
}

function mount(app, config) {
  app.get('/catalog-dashboard/api/sheet', async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const tab = String(req.query.tab || '');
    if (TABS.indexOf(tab) === -1) return res.status(400).json({ error: 'Unknown tab.' });
    try {
      res.type('text/csv').send(await readTab(config, tab));
    } catch (e) {
      const status = (e && e.status) || (e && e.response && e.response.status) || 500;
      const msg = (e && e.response && e.response.data && e.response.data.error && e.response.data.error.message) ||
        (e && e.message) || String(e);
      console.error('[catalog] sheet "' + tab + '" failed: ' + status + ' ' + msg);
      res.status(status === 403 || status === 404 ? 502 : status).json({
        error: status === 403 || status === 404
          ? 'The catalog sheet is not shared with the dashboard service account.'
          : 'Catalog sheet read failed: ' + msg
      });
    }
  });
}

module.exports = { mount: mount };
