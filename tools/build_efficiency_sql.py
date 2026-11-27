#!/usr/bin/env python3
"""Build sql/efficiency/*.sql for /production-efficiency-userwise (efficiency.js) from the Metabase dashboard 1093
snapshot in sql/production/cards.json — the 5 cards on its Efficiency tab, with the email filter left empty (one run
for ALL users; efficiency.js slices by email) and the Date Range filter filled the way production.js buildSql does.
Dates are written as placeholders: 1999-01-01 = window start, 1999-01-03 = window end (exclusive); efficiency.js
replaces them at run time. Two cost fixes, proven to return the same rows as the original on all users (2026-11-18):
  6457 Editor: image_reedit read once for the 4 re-edit reasons, only for images edited in the window (9.8 -> 2.8 GB/day)
  6454 Video:  notEmpty(meta) instead of meta <> '' (same meaning) and the separate Total row dropped (11.4 -> 7.8 GB)
One grouping change: 9258 360 NK is grouped by IST hour (toStartOfHour) instead of IST date, so every card is hourly and the
page can show exactly the last 9/12/18/24/48 h. Hours add up to the day within ~0.2% (a spin whose QC/editing/tool events
fall in different hours counts once per hour instead of once per day).
Run after refreshing sql/production/cards.json + tools/build_efficiency_templates.py:  python3 tools/build_efficiency_sql.py
"""
import datetime, json, os, re
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
D = json.load(open(os.path.join(ROOT, 'sql', 'production', 'cards.json')))
PT = {p['id']: p['type'] for p in D['params']}
DATE_PARAM, EMAIL_PARAM = '24b08301', 'a4e3feb0'
CARDS = {2817: 'qc_6480', 2818: 'editor_6457', 2950: 'da_autopix_6450', 7421: 'video_qc_6454', 10694: 'qc_360_nk_9258'}

def ts(s): return "`parseDateTimeBestEffort`('" + s + " 00:00:00.000', 'UTC')"

def build(dcid, date_range):   # mirror of production.js buildSql (date filled, email empty)
    dc = [x for x in D['dashcards'] if x['id'] == dcid][0]
    card = D['cards'][str(dc['card_id'])]
    cond = {}
    for name, tag in (card.get('tags') or {}).items():
        pid = (dc.get('params') or {}).get(name)
        if pid == DATE_PARAM:
            a, b = date_range.split('~')
            nb = (datetime.date.fromisoformat(b) + datetime.timedelta(days=1)).isoformat()
            cond[name] = tag['col'] + ' >= ' + ts(a) + ' AND ' + tag['col'] + ' < ' + ts(nb)
        else:
            cond[name] = None
    # target numbers come as slots from sql/efficiency/metabase/<card>.sql (tools/build_efficiency_templates.py)
    sql = open(os.path.join(ROOT, 'sql', 'efficiency', 'metabase', str(dc['card_id']) + '.sql')).read()
    sql = re.sub(r'\[\[([\s\S]*?)\]\]', lambda m: m.group(1) if all(cond.get(n.strip()) for n in re.findall(r'\{\{\s*([^}]+?)\s*\}\}', m.group(1))) else '', sql)
    sql = re.sub(r'\{\{\s*([^}]+?)\s*\}\}', lambda m: cond.get(m.group(1).strip()) or '1 = 1', sql)
    return re.sub(r';\s*$', '', sql.strip()), dc['card_id']

REASONS = [("reedit_360", "360int"), ("reedit_uvrbg", "Unsupported Vehicle-RBG"),
           ("reedit_opendoor", "Open-Door Exterior"), ("reedit_bike", "Bike_RemoveBG")]
ALIAS = {"reedit_360": "r360", "reedit_uvrbg": "ruv", "reedit_opendoor": "rod", "reedit_bike": "rbk"}

def opt(dcid, sql):
    if dcid == 2818:
        m = re.search(r"WHERE\s+image_activity_log\.updated_status = 'qc_unassigned'\s+AND image_activity_log\.old_status = 'editing_started'\s+AND (.+?)\n", sql)
        assert m, 'editor: date condition not found'
        i = sql.index("reedit_360 AS ("); j = sql.index("enriched AS (")
        sql = sql[:i] + ("reedit_any AS (\n    SELECT image_id,\n" +
            ",\n".join("        max(rejected_comment = '%s') AS has_%s" % (c, n) for n, c in REASONS) +
            "\n    FROM eventila.image_reedit\n    WHERE image_action = 're-edit'\n      AND rejected_comment IN (" +
            ", ".join("'%s'" % c for n, c in REASONS) + ")\n" +
            "      AND image_id IN (SELECT image_id FROM eventila.image_activity_log WHERE updated_status = 'qc_unassigned' AND old_status = 'editing_started' AND " + m.group(1).strip() + ")\n" +
            "    GROUP BY image_id\n),\n\n") + sql[j:]
        for n, c in REASONS:
            pat = r"multiIf\(%s\.image_id IS NOT NULL, (@@N\|[^@]+@@), 0\) AS %s_bonus" % (ALIAS[n], n)
            assert len(re.findall(pat, sql)) == 1, pat
            sql = re.sub(pat, lambda m: "multiIf(ifNull(ra.has_%s, 0) = 1, %s, 0) AS %s_bonus" % (n, m.group(1), n), sql)
        k = sql.index("    FROM filtered_log AS fl\n"); e = sql.index("\n)", k)
        sql = sql[:k] + "    FROM filtered_log AS fl\n    LEFT JOIN reedit_any AS ra\n        ON fl.image_id = ra.image_id" + sql[e:]
    if dcid == 10694:   # 360 NK: one row per IST hour instead of per IST day, so the page can show any last-N-hours window
        a = "toDate(q.created_on + toIntervalMinute(330)) AS DateValue"
        assert sql.count(a) == 1
        sql = sql.replace(a, "toStartOfHour(q.created_on + toIntervalMinute(330)) AS DateValue")
    if dcid == 7421:
        assert sql.count("AND meta <> ''") == 1
        sql = sql.replace("AND meta <> ''", "AND notEmpty(meta)")
        i = sql.index("SELECT\n    NULL AS qc_day,"); j = sql.index("UNION ALL\n\nSELECT\n    e.qc_day,")
        sql = sql[:i] + sql[j + len("UNION ALL\n\n"):]
    return sql

if __name__ == '__main__':
    out = os.path.join(ROOT, 'sql', 'efficiency'); os.makedirs(out, exist_ok=True)
    for dcid, name in CARDS.items():
        sql, card_id = build(dcid, '1999-01-01~1999-01-02')
        sql = opt(dcid, sql)
        assert "1999-01-01 00:00:00.000" in sql and "1999-01-03 00:00:00.000" in sql, name
        head = ("-- GENERATED by tools/build_efficiency_sql.py from sql/efficiency/metabase/%d.sql (Metabase dashboard 1093, Efficiency tab,\n"
                "-- card %d, dashcard %d). Do not edit by hand. 1999-01-01 / 1999-01-03 = window start / end (replaced at run time);\n"
                "-- Target numbers are slots, filled from the admin targets by efficiency_targets.js.\n" % (card_id, card_id, dcid))
        open(os.path.join(out, name + '.sql'), 'w').write(head + sql + '\n')
        print('wrote', name + '.sql')
