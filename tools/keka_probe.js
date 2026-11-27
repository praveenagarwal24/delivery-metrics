#!/usr/bin/env node
'use strict';
/* Quick probe: authenticate with the Keka API and list employees + a sample day of attendance.
 * Run from anywhere with the 3 env vars set:
 *   KEKA_CLIENT_ID=... KEKA_CLIENT_SECRET=... KEKA_API_KEY=... node tools/keka_probe.js
 * Or on the Mac (reads Keychain):
 *   node tools/keka_probe.js
 */

const { execSync } = require('child_process');
const https = require('https');
const querystring = require('querystring');

const DOMAIN = process.env.KEKA_DOMAIN || 'spyneai.keka.com';
const AUTH_HOST = 'login.keka.com';
const PAGE_SIZE = 200;

function kc(svc) {
  try {
    return execSync('security find-generic-password -a keka-api -s ' + svc + ' -w', { stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
  } catch (_) { return ''; }
}

const CLIENT_ID = process.env.KEKA_CLIENT_ID || kc('keka-client-id');
const CLIENT_SECRET = process.env.KEKA_CLIENT_SECRET || kc('keka-client-secret');
const API_KEY = process.env.KEKA_API_KEY || kc('keka-api-key');

if (!CLIENT_ID || !CLIENT_SECRET || !API_KEY) {
  console.error('Missing credentials. Set KEKA_CLIENT_ID, KEKA_CLIENT_SECRET, KEKA_API_KEY as env vars or in macOS Keychain.');
  process.exit(1);
}

function httpsJson(url, opts) {
  return new Promise(function (resolve, reject) {
    const req = https.request(url, opts, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const body = Buffer.concat(chunks).toString();
        if (res.statusCode >= 400) return reject(new Error('HTTP ' + res.statusCode + ': ' + body.slice(0, 300)));
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('Bad JSON: ' + body.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function getToken() {
  const body = querystring.stringify({
    grant_type: 'kekaapi', scope: 'kekaapi',
    client_id: CLIENT_ID, client_secret: CLIENT_SECRET, api_key: API_KEY,
  });
  const url = new URL('https://' + AUTH_HOST + '/connect/token');
  const data = await httpsJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    body: body,
  });
  console.log('Token obtained, expires in', data.expires_in, 's');
  return data.access_token;
}

async function apiGet(token, path, params) {
  params = Object.assign({}, params, { pageSize: PAGE_SIZE });
  const all = [];
  let page = 1;
  while (true) {
    params.pageNumber = page;
    const qs = querystring.stringify(params);
    const url = new URL('https://' + DOMAIN + path + '?' + qs);
    const data = await httpsJson(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    });
    const items = Array.isArray(data) ? data : (data && data.data ? data.data : []);
    all.push.apply(all, items);
    if (items.length < PAGE_SIZE) break;
    page++;
    await sleep(1500);
  }
  return all;
}

async function main() {
  console.log('Domain:', DOMAIN);
  const token = await getToken();

  // ── Employees ──
  console.log('\n── Fetching employees... ──');
  const emps = await apiGet(token, '/api/v1/hris/employees', {});
  console.log('Total employees:', emps.length);

  // Show all keys and dept-like fields
  console.log('\n── Employee keys ──');
  console.log(Object.keys(emps[0]).join(', '));
  console.log('\n── Dept-like fields (first 3 employees) ──');
  for (const e of emps.slice(0, 3)) {
    const pick = {};
    for (const k of Object.keys(e)) {
      const lk = k.toLowerCase();
      if (lk.includes('dep') || lk.includes('unit') || lk.includes('team') || lk.includes('group') ||
          lk.includes('division') || lk.includes('org') || lk.includes('location') || lk.includes('job')) {
        pick[k] = e[k];
      }
    }
    console.log('  ' + (e.employeeNumber || '?') + ': ' + JSON.stringify(pick));
  }

  // Show all unique groups by groupType
  const byType = {};
  for (const e of emps) {
    for (const g of (e.groups || [])) {
      const t = g.groupType;
      if (!byType[t]) byType[t] = {};
      const title = g.title || '(no title)';
      if (!byType[t][title]) byType[t][title] = 0;
      byType[t][title]++;
    }
  }

  console.log('\n── Groups by groupType ──');
  for (const [gt, titles] of Object.entries(byType).sort(function (a, b) { return a[0] - b[0]; })) {
    console.log('\n  groupType=' + gt + ':');
    for (const [title, count] of Object.entries(titles).sort()) {
      console.log('    ' + title + ': ' + count);
    }
  }

  // ── Attendance sample (yesterday) ──
  const yday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  console.log('\n── Attendance sample (' + yday + ') ──');
  const att = await apiGet(token, '/api/v1/time/attendance', {
    from: yday + 'T00:00:00', to: yday + 'T23:59:59',
  });
  console.log('Rows:', att.length);
  for (const r of att.slice(0, 30)) {
    const fi = r.firstInOfTheDay || {};
    const lo = r.lastOutOfTheDay || {};
    console.log(
      '  ' + String(r.employeeNumber || '').padStart(8) +
      '  ' + (r.attendanceDate || '').slice(0, 10) +
      '  dayType=' + r.dayType +
      '  status=' + JSON.stringify(r.attendanceStatus || r.status || null).slice(0, 25) +
      '  leave=' + JSON.stringify(r.leaveType || r.leaveTypeName || null).slice(0, 25) +
      '  wfh=' + (r.isWorkFromHome || false) +
      '  holiday=' + (r.isHoliday || false) +
      '  weekOff=' + (r.isWeeklyOff || r.isWeekOff || false) +
      '  in=' + (typeof fi === 'object' ? fi.timestamp || '-' : '-') +
      '  out=' + (typeof lo === 'object' ? lo.timestamp || '-' : '-') +
      '  premise=' + (typeof fi === 'object' ? fi.premiseName || '-' : '-')
    );
  }
  if (att.length > 30) console.log('  ... and', att.length - 30, 'more');
}

main().catch(function (e) { console.error('FATAL:', e.message || e); process.exit(1); });
