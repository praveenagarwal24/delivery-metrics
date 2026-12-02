#!/usr/bin/env node
// Fill sql/efficiency/metabase/<card>.sql with today's seed targets and compare with the card SQL in
// sql/production/cards.json. Prints every line that differs; exits 1 on an unexpected difference.
//   node tools/check_efficiency_templates.js
'use strict';
const fs = require('fs'), path = require('path');
const T = require('../efficiency_targets');
const ROOT = path.join(__dirname, '..');
const cards = JSON.parse(fs.readFileSync(path.join(ROOT, 'sql', 'production', 'cards.json'), 'utf8')).cards;
// Known, intended differences (whitespace-trimmed lines):
const EXPECTED = {
  6480: { gone: ["-- COALESCE(t2.name, t3.name) = 'Asbury Automotive Group', 480 / 5250.,"], changed: 0 },   // commented-out line
  6450: { gone: [], changed: 2 },
  // Data Annotation team rows + DA 400: added 3 Dec 2026 as dated targets (MIGRATIONS), not in the 28 Nov seed
  6457: { gone: ["da_team = 'a25072a1-5', 480 / 90.,", "da_team = '4011e49d-d', 480 / 1000.,", "da_team = 'ce83c063-4', 480 / 1000.,",
    "da_team = '52a6ca2c-4', 480 / 350.,", "da_team = '5eb3bc17-2', 480 / 400.,", "da_team = 'ca68afb9-b', 480 / 400.,",
    "da_team = 'e1150876-d', 480 / 500.,", "da_team = '9e7d8dc0-b', 480 / 400.,", "da_team = '60951f88-8', 480 / 350.,"], changed: 1 },   // Total row: Mask Creation · Remove-BG 350 -> 400, Re-work (Manual) 160 -> 190 (now = the row block)
};
let bad = 0;
const rows = T.seedRows(false);
for (const c of T.CATALOG) {
  const tpl = fs.readFileSync(path.join(ROOT, 'sql', 'efficiency', 'metabase', c.card + '.sql'), 'utf8');
  const out = T.render(tpl, rows).split('\n'), want = cards[c.card].sql.split('\n');
  const exp = EXPECTED[c.card] || { gone: [], changed: 0 };
  const w = want.filter(function (l) { return exp.gone.indexOf(l.trim()) < 0; });
  let changed = 0;
  if (w.length !== out.length) { console.log(c.card + ': ' + out.length + ' lines vs ' + w.length + ' expected'); bad++; continue; }
  for (let i = 0; i < w.length; i++) if (w[i] !== out[i]) { changed++; console.log(c.card + ' line ' + (i + 1) + '\n  card : ' + w[i].trim() + '\n  fill : ' + out[i].trim()); }
  const ok = changed === exp.changed;
  console.log(c.card + ' ' + c.title + ': ' + (ok ? 'OK' : 'UNEXPECTED') + ' (' + changed + ' changed line(s), ' + exp.gone.length + ' comment line(s) dropped)');
  if (!ok) bad++;
}
process.exit(bad ? 1 : 0);
