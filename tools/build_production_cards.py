#!/usr/bin/env python3
"""
Snapshot Metabase dashboard 1093 ("Production Dashboard") into sql/production/cards.json.

The /production-dashboard page never talks to Metabase for its layout or SQL: this script
copies, once, every tab, card position, card SQL (query-builder cards compiled to SQL by
Metabase), filter wiring and visualization settings. production.js then runs that SQL
itself (ClickHouse cards on ClickHouse; the db2-read MySQL cards through Metabase's
/api/dataset, because the container has no MySQL login).

Re-run this whenever a card on the Metabase dashboard changes, then commit + deploy:
    MB_URL=https://metabase.spyne.ai MB_USER=... MB_PASSWORD=... python3 tools/build_production_cards.py
(or put those three in ~/.mb.env). Column names/labels are taken from a real run of each card.
"""
import json, os, ssl, sys, urllib.request

DASH_ID = 1093
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'sql', 'production', 'cards.json')
ENGINES = {350: 'clickhouse', 363: 'clickhouse', 291: 'mysql'}

# Cards on the db2-read MySQL connection. That connection is broken in Metabase itself
# (Access denied for 'Prod-Metabase-1', 2026-11-18) and the container has no MySQL login,
# so these run as ClickHouse translations of the card SQL (same tables exist in eventila).
CH_OVERRIDES = {
    8943: '''SELECT
    assign_type,
    formatDateTime(toStartOfHour(created_at + INTERVAL 330 MINUTE), '%Y-%m-%d %H:00:00') AS created_at_ist,
    count() AS count
FROM eventila.multi_sku_assign
WHERE created_at >= now() - INTERVAL 12 HOUR
  AND created_at < now()
GROUP BY assign_type, created_at_ist
ORDER BY assign_type ASC, created_at_ist ASC''',
    12040: '''SELECT id, sku_name, mediaId, enterprise_id, team_id, crm_status
FROM eventila.ai_sku
WHERE enterprise_id = '32fb64ae3'
  AND status = 'Done'
  AND crm_status = 'qc_done'
  AND is_hidden = 0
  AND created_on >= '2026-05-25 00:00:00'
  AND created_on < '2026-05-28 00:00:00'
ORDER BY sku_name ASC''',
}

env = dict(os.environ)
p = os.path.expanduser('~/.mb.env')
if os.path.exists(p):
    for line in open(p):
        if '=' in line and not line.startswith('#'):
            k, v = line.strip().split('=', 1)
            env.setdefault(k, v.strip("'\""))
U = env['MB_URL'].rstrip('/')
CTX = ssl._create_unverified_context()


def call(path, body=None, sess=None, timeout=300):
    h = {'Content-Type': 'application/json'}
    if sess: h['X-Metabase-Session'] = sess
    r = urllib.request.Request(U + path, json.dumps(body).encode() if body is not None else None, h)
    return json.load(urllib.request.urlopen(r, context=CTX, timeout=timeout))


SESS = call('/api/session', {'username': env['MB_USER'], 'password': env['MB_PASSWORD']})['id']
dash = call('/api/dashboard/%d' % DASH_ID, sess=SESS)

fields = {}
def field_col(fid):
    if fid not in fields:
        f = call('/api/field/%d' % fid, sess=SESS)
        fields[fid] = '`%s`.`%s`.`%s`' % (f['table']['schema'], f['table']['name'], f['name'])
    return fields[fid]

cards = {}
dashcards = []
for dc in dash['dashcards']:
    cid = dc.get('card_id')
    if not cid:
        continue
    if cid not in cards:
        c = call('/api/card/%d' % cid, sess=SESS)
        dq = c['dataset_query']
        st = (dq.get('stages') or [{}])[0] if 'stages' in dq else None
        sql = (dq.get('native') or {}).get('query') if 'native' in dq else (st or {}).get('native')
        raw_tags = (dq.get('native') or {}).get('template-tags') if 'native' in dq else (st or {}).get('template-tags')
        if isinstance(raw_tags, list):
            raw_tags = {t.get('name'): t for t in raw_tags}
        compiled = False
        if not sql:  # query-builder card: let Metabase compile it to SQL once
            sql = call('/api/dataset/native', dq, sess=SESS)['query']
            compiled = True
        tags = {}
        for name, t in (raw_tags or {}).items():
            tag = {'type': t.get('type'), 'widget': t.get('widget-type'), 'default': t.get('default'),
                   'options': t.get('options') or {}}
            if t.get('type') == 'dimension':
                tag['col'] = field_col(t['dimension'][2])
            tags[name] = tag
        # real run (dashboard context) -> output column names/labels, in order
        cols = []
        try:
            res = call('/api/dashboard/%d/dashcard/%d/card/%d/query' % (DASH_ID, dc['id'], cid), {'parameters': []}, sess=SESS)
            cols = [{'name': x['name'], 'label': x.get('display_name') or x['name'], 'type': x.get('base_type')}
                    for x in (res.get('data') or {}).get('cols', []) if x['name'] != 'pivot-grouping']
        except Exception as e:
            print('  warn: could not run card %d for column names: %s' % (cid, e), file=sys.stderr)
        engine = ENGINES.get(c['database_id'], 'clickhouse')
        if cid in CH_OVERRIDES:
            sql, compiled, engine = CH_OVERRIDES[cid], False, 'clickhouse'
        cards[cid] = {
            'id': cid, 'name': c['name'], 'display': c['display'],
            'engine': engine, 'database_id': c['database_id'], 'translated_from_mysql': cid in CH_OVERRIDES,
            'sql': sql, 'compiled': compiled, 'tags': tags, 'cols': cols,
            'viz': c.get('visualization_settings') or {},
        }
        print('card %d  %-10s %-6s %s' % (cid, c['display'], cards[cid]['engine'], c['name']))
    dashcards.append({
        'id': dc['id'], 'card_id': cid, 'tab': dc.get('dashboard_tab_id'),
        'row': dc['row'], 'col': dc['col'], 'w': dc['size_x'], 'h': dc['size_y'],
        'viz': dc.get('visualization_settings') or {},
        # tag name -> dashboard parameter id
        'params': {m['target'][1][1]: m['parameter_id'] for m in dc.get('parameter_mappings', [])
                   if isinstance(m.get('target'), list) and len(m['target']) > 1 and m['target'][1][0] == 'template-tag'},
    })

params = [{'id': p['id'], 'name': p['name'], 'slug': p.get('slug'), 'type': p['type'], 'default': p.get('default'),
           'required': bool(p.get('required')), 'multi': p.get('isMultiSelect', True),
           'values': [v[0] for v in ((p.get('values_source_config') or {}).get('values') or [])]}
          for p in dash.get('parameters', [])]
tabs = [{'id': t['id'], 'name': t['name']} for t in sorted(dash.get('tabs', []), key=lambda t: t.get('position', 0))]

os.makedirs(os.path.dirname(OUT), exist_ok=True)
json.dump({'source': '%s/dashboard/%d' % (U, DASH_ID), 'name': dash['name'], 'tabs': tabs, 'params': params,
           'dashcards': dashcards, 'cards': {str(k): v for k, v in cards.items()}},
          open(OUT, 'w'), indent=1)
print('wrote %s: %d tabs, %d dashcards, %d cards' % (OUT, len(tabs), len(dashcards), len(cards)))
