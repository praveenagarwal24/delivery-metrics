#!/usr/bin/env python3
"""Build sql/efficiency/metabase/<card>.sql — the 5 Efficiency cards' Metabase SQL with every target number turned into a
slot (see efficiency_targets.js). Source: the card SQL in sql/production/cards.json (dashboard 1093 snapshot).
Each replacement is asserted, so a card whose SQL no longer looks as expected fails here instead of silently losing a slot.
Then run tools/build_efficiency_sql.py (dashboard form) and `node tools/check_efficiency_templates.js` (filled with today's
values the templates must give back the Metabase SQL).

    python3 tools/build_efficiency_templates.py
"""
import json, os, re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CARDS = json.load(open(os.path.join(ROOT, 'sql', 'production', 'cards.json')))['cards']
OUT = os.path.join(ROOT, 'sql', 'efficiency', 'metabase')

def one(sql, old, new, what):
    assert sql.count(old) == 1, '%s: expected exactly one %r, found %d' % (what, old, sql.count(old))
    return sql.replace(old, new)

def ent_block(sql, last_line, slot, what):
    """Replace the whole `multiIf( ... last_line )` enterprise block with an @@E slot (one occurrence)."""
    m = list(re.finditer(r'multiIf\(\n(?:[^\n]*\n)*?[ \t]*' + re.escape(last_line) + r'\n[ \t]*\)', sql))
    assert len(m) == 1, '%s: enterprise multiIf block not found exactly once (%d)' % (what, len(m))
    return sql[:m[0].start()] + slot + sql[m[0].end():]

def qc(sql):
    sql = ent_block(sql, '480 / 7500.', '@@E|qc.ent|COALESCE(t2.name, t3.name)|Hourly_Date|dot|16@@', '6480')
    return one(sql, 'SUM(qc_performance.no_of_image_editingtool) * 0.33',
               'SUM(qc_performance.no_of_image_editingtool) * @@N|qc.tool_min|Hourly_Date|raw@@', '6480')

def editor(sql):
    # The enterprise block also holds the Data Annotation team rows (da_team = '...'), first; the @@E slot renders both
    # (efficiency_targets.js: editor.da_team via editor.ent's `pre`), so the card must still give every row its da_team.
    assert 'COALESCE(da_team.team_id, \'\') AS da_team' in sql and 'fl.da_team AS da_team' in sql, '6457: da_team column missing'
    sql = ent_block(sql, '480 / 380.', '@@E|editor.ent|COALESCE(t2_name, t3_name)|Hourly_Date|dot|12@@', '6457')
    for alias, key in (('r360', '360'), ('ruv', 'uvrbg'), ('rod', 'opendoor'), ('rbk', 'bike')):
        sql = one(sql, 'multiIf(%s.image_id IS NOT NULL, 1.74, 0)' % alias,
                  'multiIf(%s.image_id IS NOT NULL, @@N|editor.bonus.%s|fl.created_on + toIntervalMinute(330)|raw@@, 0)' % (alias, key), '6457')
    return sql

DA = [  # condition text in the card (whitespace-normalised) -> slot key; both the row block and the Total block use them
    ("t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'Mask Creation' AND t3.project_name = 'Remove-BG'", 'r01'),
    ("t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'QC' AND t3.project_name = 'Video 360'", 'r02'),
    ("t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'Mask Creation' AND t3.project_name = 'logo/sticker'", 'r03'),
    ("t4.entp_name LIKE 'Spyne-%' AND t3.project_name = 'logo/sticker'", 'r04'),
    ("t4.entp_name LIKE 'Spyne-%' AND t3.project_name = 'mask correction'", 'r05'),
    ("t4.entp_name = '3Sixty' and editor_jobs.editing_type = 'QC'", 'r06'),
    ("t4.entp_name = '3Sixty' AND t3.project_name = 'Manual' and editor_jobs.editing_type = 'Editing'", 'r07'),
    ("t4.entp_name = '3Sixty' AND t3.project_name = 'AI' and editor_jobs.editing_type = 'Editing'", 'r08'),
    ("t4.entp_name = '3Sixty' AND t3.project_name = 'Re-work (Manual)' and editor_jobs.editing_type = 'Editing'", 'r09'),
    ("t4.entp_name = '3Sixty' AND t3.project_name = 'Re-work (AI)' and editor_jobs.editing_type = 'Editing'", 'r10'),
    ("t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Manual' and editor_jobs.editing_type = 'QC'", 'r11'),
    ("t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Studio' and editor_jobs.editing_type = 'QC'", 'r12'),
    ("t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Manual' and editor_jobs.editing_type = 'Video & Motion Graph'", 'r13'),
    ("t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Studio' and editor_jobs.editing_type = 'Video & Motion Graph'", 'r14'),
    ("t4.entp_name = 'Spyne-Automobile' AND t3.project_name = 'Video_Studio' and editor_jobs.editing_type = 'Re-QC'", 'r15'),
    ("t4.entp_name = 'Spyne-Automobile' AND t3.project_name = '360' and editor_jobs.editing_type = 'QC'", 'r16'),
    ("t4.entp_name = 'Spyne-Automobile' AND t3.project_name = '360(8 to 8)' and editor_jobs.editing_type = 'QC'", 'r17'),
    ("t4.entp_name = 'Spyne-Automobile' AND t3.project_name = '360(8 to 8) manual' and editor_jobs.editing_type = 'QC'", 'r18'),
    ("t4.entp_name LIKE 'Spyne-%' AND editor_jobs.editing_type = 'Editing' AND t3.project_name = 'Remove-BG'", 'r19'),
]
DA_DATE = "editor_jobs.job_start + interval '330 minute'"
def da(sql):
    keys = {c: k for c, k in DA}
    seen = {}
    def sub(m):
        cond = re.sub(r'\s+', ' ', m.group(1).strip())
        assert cond in keys, '6450: unknown rule %r' % cond
        seen[cond] = seen.get(cond, 0) + 1
        return m.group(0)[:m.start(2) - m.start(0)] + '@@N|da.%s|%s|2@@' % (keys[cond], DA_DATE) + m.group(0)[m.end(2) - m.start(0):]
    sql = re.sub(r"WHEN (.*?) THEN \(480/([\d.]+)\)\*image_count_done", sub, sql)
    assert all(seen.get(c) == 2 for c in keys), '6450: every rule should appear in the row block and the Total block: %r' % seen
    n = len(re.findall(r"ELSE \(480/7000\.00\)\*image_count_done", sql))
    assert n == 2, '6450: ELSE found %d times' % n
    return sql.replace("ELSE (480/7000.00)*image_count_done", "ELSE (480/@@N|da.default|%s|2@@)*image_count_done" % DA_DATE)

def video(sql):
    sql = one(sql, "'QC' AS Type, 4.29 AS Sum_Target", "'QC' AS Type, @@N|video.qc_min|qc_day|raw@@ AS Sum_Target", '6454')
    return one(sql, "'ReQC' AS Type, 1.71 AS Sum_Target", "'ReQC' AS Type, @@N|video.reqc_min|qc_day|raw@@ AS Sum_Target", '6454')

def nk(sql):
    sql = one(sql, 'qc.QC_Done * (480.0 / 770.0)', 'qc.QC_Done * (480.0 / @@N|nk.qc_spins|qc.DateValue|1@@)', '9258')
    for v, key in (('20.0', 'edit_sec'), ('3.0', 'seq_sec'), ('8.0', 'place_sec')):
        sql = one(sql, '(%s / 60.0)' % v, '(@@N|nk.%s|qc.DateValue|1@@ / 60.0)' % key, '9258')
    return sql

BUILD = {'6480': qc, '6457': editor, '6450': da, '6454': video, '9258': nk}

if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    for cid, fn in BUILD.items():
        t = fn(CARDS[cid]['sql'])
        open(os.path.join(OUT, cid + '.sql'), 'w').write(t)
        print('wrote sql/efficiency/metabase/%s.sql (%d slots)' % (cid, len(re.findall(r'@@[NE]\|', t))))
