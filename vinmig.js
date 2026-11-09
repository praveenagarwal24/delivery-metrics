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
      res.json({ loginToken: loginToken, uid: ud.userId || ud._id || '', email: email, name: ud.name || gi.name || '' });
    } catch (e) {
      console.error('[vin-migration] login failed:', e.message);
      res.status(502).json({ error: 'Spyne login failed: ' + e.message });
    }
  });
}

module.exports = { mount, BASE, decryptAuthKey };
