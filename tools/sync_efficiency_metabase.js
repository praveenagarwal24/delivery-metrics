#!/usr/bin/env node
/* Copy the Efficiency targets (set by admins on /production-efficiency-userwise) into the 5 Metabase cards, so TLs on
 * Metabase and users on the dashboard always see the same numbers. Run by .github/workflows/efficiency-metabase-sync.yml
 * every 15 min; safe to run by hand.
 *
 * Each card gets: a first line "-- Targets: managed ... sync:<fingerprint>" + the card template (sql/efficiency/metabase)
 * filled with the targets. On the next run:
 *   card body = fingerprint            -> untouched since our last write: update it if the targets changed
 *   only numbers differ from template  -> someone edited a target number in Metabase: reset it (the dashboard is master)
 *   anything else differs              -> the SQL logic was edited in Metabase: NOT overwritten; reported (exit 1) so a
 *                                         person carries the change into tools/build_efficiency_templates.py
 *
 * env: MB_URL (default https://metabase.spyne.ai), MB_USER, MB_PASSWORD, SYNC_TOKEN (= APP_SECRETS.EFFICIENCY_SYNC_TOKEN),
 *      TARGETS_URL (default https://delivery-metrics.spyne.ai/production-efficiency-userwise/api/targets-sync),
 *      SLACK_WEBHOOK_URL (optional: post a line when a card changes or needs a person), DRY_RUN=1 (report only),
 *      TARGETS_FILE (local test: read targets JSON from a file instead of TARGETS_URL).
 */
'use strict';
const fs = require('fs'), path = require('path');
const T = require('../efficiency_targets');

const MB = (process.env.MB_URL || 'https://metabase.spyne.ai').replace(/\/+$/, '');
const TARGETS_URL = process.env.TARGETS_URL || 'https://delivery-metrics.spyne.ai/production-efficiency-userwise/api/targets-sync';
const DRY = /^(1|true|yes)$/i.test(process.env.DRY_RUN || '');
const HEAD = '-- Targets: managed by admins on delivery-metrics.spyne.ai/production-efficiency-userwise (Targets). Target numbers in this card are overwritten from there; change the logic in the delivery-metrics repo (sql/efficiency). sync:';

function skeleton(sql) {   // the SQL with comments, numbers and spacing ignored
  return String(sql).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')
    .replace(/\b\d+(\.\d+)?\b/g, '#').replace(/\s+/g, ' ').trim();
}
function split(sql) {
  const nl = sql.indexOf('\n'), first = nl < 0 ? sql : sql.slice(0, nl);
  if (first.indexOf(HEAD) === 0) return { mark: first.slice(HEAD.length).trim(), body: nl < 0 ? '' : sql.slice(nl + 1) };
  return { mark: null, body: sql };
}
function sqlOf(card) {
  const dq = card.dataset_query || {};
  if (dq.stages && dq.stages[0] && typeof dq.stages[0].native === 'string') return { dq: dq, get: dq.stages[0].native, set: function (s) { dq.stages[0].native = s; } };
  if (dq.native && typeof dq.native.query === 'string') return { dq: dq, get: dq.native.query, set: function (s) { dq.native.query = s; } };
  throw new Error('card ' + card.id + ' is not a native SQL question');
}
async function http(method, url, headers, body) {
  const r = await fetch(url, { method: method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(method + ' ' + url.replace(/\?.*/, '') + ' -> HTTP ' + r.status + ': ' + text.slice(0, 200));
  return text ? JSON.parse(text) : {};
}
async function slack(text) {
  if (!process.env.SLACK_WEBHOOK_URL || DRY) return;
  try { await http('POST', process.env.SLACK_WEBHOOK_URL, {}, { text: text }); } catch (e) { console.warn('slack post failed: ' + e.message); }
}

(async function main() {
  const targets = process.env.TARGETS_FILE ? JSON.parse(fs.readFileSync(process.env.TARGETS_FILE, 'utf8'))
    : await http('GET', TARGETS_URL, { 'X-Sync-Token': process.env.SYNC_TOKEN || '' });
  if (!targets || !Array.isArray(targets.rows) || !targets.rows.length) throw new Error('no targets received');
  const sid = (await http('POST', MB + '/api/session', {}, { username: process.env.MB_USER, password: process.env.MB_PASSWORD })).id;
  const H = { 'X-Metabase-Session': sid };
  const changed = [], needPerson = [];
  for (const c of T.CATALOG) {
    const tpl = fs.readFileSync(path.join(__dirname, '..', 'sql', 'efficiency', 'metabase', c.card + '.sql'), 'utf8');
    const want = T.render(tpl, targets.rows), mark = T.hash(want);
    const card = await http('GET', MB + '/api/card/' + c.card, H);
    const q = sqlOf(card), cur = split(q.get);
    let action;
    if (cur.body === want) action = cur.mark === mark ? 'up to date' : 'stamp';
    else if (cur.mark && T.hash(cur.body) === cur.mark) action = 'update';                       // untouched since our last write
    else if (skeleton(cur.body) === skeleton(want)) action = cur.mark ? 'reset numbers edited in Metabase' : 'first sync';
    else action = 'LOGIC EDITED IN METABASE';
    console.log(c.card + ' ' + c.title + ': ' + action);
    if (action === 'up to date') continue;
    if (action === 'LOGIC EDITED IN METABASE') { needPerson.push(c); continue; }
    if (!DRY) {
      q.set(HEAD + mark + '\n' + want);
      await http('PUT', MB + '/api/card/' + c.card, H, { dataset_query: q.dq });
    }
    if (action !== 'stamp' && action !== 'first sync') changed.push(c.title + ' (' + action + ')');
  }
  if (changed.length) await slack(':white_check_mark: Efficiency targets copied to Metabase: ' + changed.join(', ') + ' (targets version ' + targets.version + ')');
  if (needPerson.length) {
    await slack(':warning: Efficiency target sync skipped ' + needPerson.map(function (c) { return c.title + ' (card ' + c.card + ')'; }).join(', ') +
      ': its SQL logic was edited in Metabase, so it was not overwritten. Copy the change into the delivery-metrics repo (tools/build_efficiency_templates.py), or undo it in Metabase.');
    console.error('Cards with logic edited in Metabase (not overwritten): ' + needPerson.map(function (c) { return c.card; }).join(', '));
    process.exit(1);
  }
})().catch(function (e) { console.error('sync failed: ' + e.message); process.exit(1); });
