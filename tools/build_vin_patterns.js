#!/usr/bin/env node
// Builds sql/ai_accuracy/vin_patterns.json: VIN pattern (first 8 chars + model-year char 10) -> vehicle type, decoded
// online (NHTSA vPIC batch API, 50 per call, 4 calls at a time) for the VINs of SKUs QC'd in the last N weeks.
// ai_accuracy.js loads it at start, so after a deploy only NEW patterns go online. '' = not found online (the page then
// uses our database type). Re-run now and then (keeps existing entries):
//   CLICKHOUSE_URL=https://host:8443 CLICKHOUSE_USER=... CLICKHOUSE_PASSWORD=... node tools/build_vin_patterns.js [weeks=30]
// Query: ~1.2 GB memory (2026-11-26, 47 weeks).
const fs = require('fs');
const path = require('path');
const OUT = path.join(__dirname, '..', 'sql', 'ai_accuracy', 'vin_patterns.json');
const WEEKS = Number(process.argv[2]) || 30;
const { mapBody } = require('../ai_accuracy.js')._test;

async function ch(sql) {
  const r = await fetch(process.env.CLICKHOUSE_URL.replace(/\/$/, '') + '/?default_format=JSONCompact', {
    method: 'POST', body: sql,
    headers: { Authorization: 'Basic ' + Buffer.from(process.env.CLICKHOUSE_USER + ':' + process.env.CLICKHOUSE_PASSWORD).toString('base64') } });
  const t = await r.text(); if (!r.ok) throw new Error(t.slice(0, 300)); return JSON.parse(t);
}
async function decode(pats) {
  const body = new URLSearchParams({ DATA: pats.map(function (p) { return p.slice(0, 8) + '*' + p.slice(8); }).join(';'), format: 'json' });
  for (let a = 0; a < 4; a++) {
    try {
      const r = await fetch('https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/', { method: 'POST', body: body, signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json(); const out = {};
      (j.Results || []).forEach(function (res, i) { if (pats[i]) out[pats[i]] = mapBody(res.BodyClass, res.VehicleType); });
      return out;
    } catch (e) { console.warn('retry', a + 1, e.message); await new Promise(function (r) { setTimeout(r, 5000 * (a + 1)); }); }
  }
  return null;
}
(async function () {
  const have = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
  const j = await ch("WITH s AS (SELECT DISTINCT sku_id FROM eventila.sku_activity_log WHERE created_on >= now() - INTERVAL " + WEEKS + " WEEK AND old_status = 'qc_inprogress' AND updated_status = 'qc_done')"
    + " SELECT p FROM (SELECT concat(substring(upper(sku_name), 1, 8), substring(upper(sku_name), 10, 1)) AS p, count() AS c FROM eventila.ai_sku"
    + " WHERE created_on >= now() - INTERVAL " + (WEEKS + 9) + " WEEK AND sku_id IN (SELECT sku_id FROM s) AND match(upper(sku_name), '^[A-HJ-NPR-Z0-9]{17}$') GROUP BY p ORDER BY c DESC)"
    + " SETTINGS final = 0, max_execution_time = 120, log_comment = 'delivery-metrics:ai-accuracy-vinpatterns'");
  const todo = j.data.map(function (r) { return r[0]; }).filter(function (p) { return !(p in have); });
  console.log(j.data.length + ' patterns, ' + todo.length + ' to decode');
  let done = 0;
  for (let i = 0; i < todo.length; i += 200) {
    const parts = []; for (let k = i; k < Math.min(i + 200, todo.length); k += 50) parts.push(todo.slice(k, k + 50));
    const res = await Promise.all(parts.map(decode));
    res.forEach(function (m) { if (m) Object.assign(have, m); });
    done += parts.reduce(function (a, p) { return a + p.length; }, 0);
    if ((i / 200) % 10 === 0 || i + 200 >= todo.length) {
      const sorted = {}; Object.keys(have).sort().forEach(function (k) { sorted[k] = have[k]; });
      fs.writeFileSync(OUT, JSON.stringify(sorted));
      console.log(done + '/' + todo.length + ' decoded, ' + Object.values(have).filter(Boolean).length + ' found online');
    }
  }
})().catch(function (e) { console.error(e); process.exit(1); });
