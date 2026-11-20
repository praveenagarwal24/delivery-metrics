#!/usr/bin/env python3
"""
Build public/qc_team_performance.html from eventila.qc_performance on ClickHouse.

Self-contained: runs the queries, assembles the embedded JSON payload, injects it
into tools/qc_dashboard_template.html, and writes public/qc_team_performance.html.
Page loads never hit ClickHouse; only this build does.

Credentials from env (same names as the server's APP_SECRETS):
  CLICKHOUSE_URL   (host, host:port, or https URL)
  CLICKHOUSE_USER
  CLICKHOUSE_PASSWORD
"""
import os, sys, json, datetime, urllib.request, urllib.parse, base64, statistics, pathlib, ssl

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parent
TEMPLATE = HERE / "qc_dashboard_template.html"
OUT = ROOT / "public" / "qc_team_performance.html"
# Staging page (/qc_team_performance_staging): same payload, staging template (try changes there first).
STAGING_TEMPLATE = HERE / "qc_dashboard_template_staging.html"
STAGING_OUT = ROOT / "public" / "qc_team_performance_staging.html"

WINDOW_DAYS = 91          # rolling window pulled from ClickHouse
SHIFT_GAP = 10800         # >3h gap => new shift (for shift-day bucketing)

def ch_base():
    raw = (os.environ.get("CLICKHOUSE_URL") or "").strip()
    if not raw:
        sys.exit("CLICKHOUSE_URL not set")
    if raw.startswith("http://") or raw.startswith("https://"):
        base = raw.rstrip("/")
    else:
        host = raw.split("://")[-1]
        # strip any native-protocol port; use HTTPS 8443
        host = host.split(":")[0]
        base = "https://%s:8443" % host
    return base

def ch(sql):
    base = ch_base()
    user = os.environ.get("CLICKHOUSE_USER") or ""
    pwd = os.environ.get("CLICKHOUSE_PASSWORD") or ""
    # ClickHouse Cloud load-balances reads across replicas; without this a build can
    # hit a replica that hasn't caught up on the latest peerdb inserts and silently
    # drop whoever's most-recent rows haven't replicated yet. Force consistent reads.
    req = urllib.request.Request(base + "/?select_sequential_consistency=1", data=sql.encode("utf-8"))
    tok = base64.b64encode(("%s:%s" % (user, pwd)).encode()).decode()
    req.add_header("Authorization", "Basic " + tok)
    ctx = ssl.create_default_context()
    try:
        import certifi
        ctx.load_verify_locations(certifi.where())
    except Exception:
        pass
    if os.environ.get("CH_INSECURE") == "1":   # local testing only
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    body = None
    last = None
    for attempt in range(3):   # retry transient network errors
        try:
            with urllib.request.urlopen(req, timeout=300, context=ctx) as r:
                body = r.read().decode("utf-8")
            break
        except Exception as e:
            last = e
            import time as _t
            _t.sleep(5 * (attempt + 1))
    if body is None:
        sys.exit("ClickHouse request failed after retries: " + str(last))
    try:
        j = json.loads(body)
    except Exception:
        sys.exit("ClickHouse error: " + body[:500])
    if "exception" in j:
        sys.exit("ClickHouse exception: " + j["exception"][:500])
    return j.get("data", [])

W = "created_on >= now()-INTERVAL %d DAY" % WINDOW_DAYS
SHIFT_DAY = ("toString(toDate(toTimeZone(min(ts) OVER (PARTITION BY uid,sid),"
             "'Asia/Kolkata')))")

VIN_DAYS = 7              # VIN drill-down lists are embedded only for the last N shift-days
WV = "created_on >= now()-INTERVAL %d DAY" % (VIN_DAYS + 1)  # +1 day stabilises the shift boundary

# Performance tab: long-horizon per-person history (weekly / monthly rollup) from this date.
# Much longer than WINDOW_DAYS, but aggregated to week/month in Python so the embedded
# payload stays small. The queries run server-side on ClickHouse (not in the container), so
# the longer scan is cheap here; only the returned rows + final payload matter for memory.
PERF_FROM = "2026-04-01"
PW = "toDate(toTimeZone(created_on,'Asia/Kolkata')) >= '%s'" % PERF_FROM

# Slack avatars: email(lowercase) -> public Slack image URL, snapshotted from the
# "Contact Details" sheet (filled by the Slack-contacts-sync). Loaded here so the build
# can stamp each user's photo by email; the file is committed so the 15-min rebuild (which
# has no Slack/Sheets access) still has it. Refresh the snapshot occasionally.
AVATARS = {}
try:
    with open(HERE / "slack_avatars.json") as _f:
        AVATARS = {str(k).lower(): v for k, v in json.load(_f).items() if v}
except Exception as _e:
    pass

# Per-person recent Slack messages (from/mentioning them across the delivery, QC and
# attendance channels), keyed by email. Built by tools/build_slack_snapshot.py and
# committed; the drill-down shows each person's latest messages. Snapshot (refresh
# periodically); the 15-min dashboard build has no Slack access so it reads this file.
SLACK = {}
try:
    with open(HERE / "slack_people.json") as _f:
        SLACK = {str(k).lower(): v for k, v in json.load(_f).items() if v}
except Exception as _e:
    pass

# Default exclusions, applied for everyone (viewers can re-include any of them from the
# Exclude panel on the page; their choice is remembered in their own browser). Put the
# user_ids / enterprise_ids of test or internal entities here to drop them from the metrics.
EXCL_USERS = []           # user_ids dropped from every view
EXCL_ACCTS = []           # enterprise_ids dropped from account-filterable metrics

def q_ut():
    # Classify each user by their PREDOMINANT type (most rows), not any() -- any() is
    # non-deterministic, so for the ~85% of people who do both QC and editor work it
    # randomly returned 'editor' some builds, which hid them from the QC-default
    # heatmap. argMax(user_type, count) is deterministic and correct.
    return ch("SELECT user_id, argMax(user_type, c) FROM ("
              "SELECT user_id, user_type, count() c FROM eventila.qc_performance "
              "WHERE _peerdb_is_deleted=0 AND %s GROUP BY user_id, user_type"
              ") GROUP BY user_id FORMAT JSONCompact" % W)

def q_q1():
    return ch("""
WITH ordered AS (
  SELECT user_id uid, id, coalesce(start_time,created_on) ts, sku_submitted subst, user_type utp,
    no_of_images ni, no_of_accepted_images acci, images_for_reedit reedi, no_of_skipped_images skipi,
    no_of_image_editingtool nit, time_taken tt, editing_tool_time_taken ett,
    dateDiff('second', lagInFrame(coalesce(start_time,created_on)) OVER (PARTITION BY user_id ORDER BY coalesce(start_time,created_on), id), coalesce(start_time,created_on)) gap
  FROM eventila.qc_performance WHERE _peerdb_is_deleted=0 AND %s ),
marked AS (SELECT *, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY ts, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid FROM ordered),
withday AS (SELECT *, %s d FROM marked)
SELECT uid, d, countIf(subst='SUBMITTED') c_sub, countIf(subst='UNASSIGNED_AFTER_STARTING') c_ab,
  toUInt64(sum(if(subst='SUBMITTED',ni,0))) s_imgs, toUInt64(sum(if(subst='SUBMITTED',acci,0))) s_acc,
  toUInt64(sum(if(subst='SUBMITTED',reedi,0))) s_reed, toUInt64(sum(if(subst='SUBMITTED',skipi,0))) s_skip,
  toUInt64(sumIf(least(tt,3600000), subst='SUBMITTED' AND tt BETWEEN 1000 AND 3600000)) s_tms,
  toUInt64(sumIf(ni, subst='SUBMITTED' AND tt BETWEEN 1000 AND 3600000 AND ni>0)) s_timg,
  toUInt64(sumIf(least(tt,3600000), subst='SUBMITTED' AND utp='qc' AND tt BETWEEN 1000 AND 3600000)) qc_t,
  toUInt64(sumIf(greatest(least(ett,least(tt,3600000)),0), subst='SUBMITTED' AND utp='qc' AND tt BETWEEN 1000 AND 3600000 AND ett>0)) tool_t,
  toUInt64(sumIf(least(tt,3600000), subst='SUBMITTED' AND utp='editor' AND tt BETWEEN 1000 AND 3600000)) ed_t,
  toUInt64(sum(if(subst='SUBMITTED' AND utp='qc', ni, 0))) qc_img,
  toUInt64(sum(if(subst='SUBMITTED' AND utp='editor', ni, 0))) ed_img,
  toUInt64(sum(if(subst='SUBMITTED', nit, 0))) tool_img
FROM withday GROUP BY uid, d FORMAT JSONCompact""" % (W, SHIFT_GAP, SHIFT_DAY))

def q_q2():
    return ch("""
WITH ordered AS (SELECT user_id uid, id, start_time st, end_time en, dateDiff('second', lagInFrame(end_time) OVER (PARTITION BY user_id ORDER BY start_time, id), start_time) gap FROM eventila.qc_performance WHERE _peerdb_is_deleted=0 AND %s AND sku_submitted='SUBMITTED' AND start_time IS NOT NULL AND end_time IS NOT NULL AND end_time>=start_time),
marked AS (SELECT uid, st, en, gap, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY st, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid, sum(if(gap IS NULL OR gap>3600,1,0)) OVER (PARTITION BY uid ORDER BY st, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sess FROM ordered),
withday AS (SELECT uid, st, en, gap, sess, toString(toDate(toTimeZone(min(st) OVER (PARTITION BY uid,sid),'Asia/Kolkata'))) d FROM marked),
persess AS (SELECT uid, d, sess, dateDiff('second',min(st),max(en)) span, sum(least(dateDiff('second',st,en),3600)) prod, countIf(gap>=300 AND gap<=3600) b5, countIf(gap>=60 AND gap<300) mic, maxIf(gap,gap<=3600) longest, sumIf(gap,gap>=60 AND gap<=3600) idle, count() tasks FROM withday GROUP BY uid,d,sess)
SELECT uid, d, toUInt64(count()) sessions, toUInt64(sum(span)) span, toUInt64(sum(prod)) prod, toUInt64(sum(idle)) idle, toUInt64(sum(b5)) b5, toUInt64(sum(mic)) mic, toUInt64(max(longest)) longest, toUInt64(sum(tasks)) tasks FROM persess GROUP BY uid,d FORMAT JSONCompact""" % (W, SHIFT_GAP))

def q_q3():
    return ch("""
WITH ordered AS (SELECT user_id uid, id, coalesce(start_time,created_on) ts, user_type utp, no_of_images ni, no_of_image_editingtool nit, dateDiff('second', lagInFrame(coalesce(start_time,created_on)) OVER (PARTITION BY user_id ORDER BY coalesce(start_time,created_on), id), coalesce(start_time,created_on)) gap FROM eventila.qc_performance WHERE _peerdb_is_deleted=0 AND %s AND sku_submitted='SUBMITTED'),
marked AS (SELECT uid, ts, utp, ni, nit, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY ts, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid FROM ordered),
withday AS (SELECT uid, ni, nit, utp,
   least(toHour(toTimeZone(ts,'Asia/Kolkata'))*4 + intDiv(toMinute(toTimeZone(ts,'Asia/Kolkata')),15)
     + 96*dateDiff('day', toDate(toTimeZone(min(ts) OVER (PARTITION BY uid,sid),'Asia/Kolkata')), toDate(toTimeZone(ts,'Asia/Kolkata'))), 143) q,
   %s d FROM marked)
SELECT uid, d, q, toUInt64(sum(if(utp='qc',ni,0))) qc_img, toUInt64(sum(nit)) tool_img, toUInt64(sum(if(utp='editor',ni,0))) ed_img FROM withday GROUP BY uid,d,q FORMAT JSONCompact""" % (W, SHIFT_GAP, SHIFT_DAY))

def q_hbd():
    return ch("""
WITH ordered AS (SELECT user_id uid, id, coalesce(start_time,created_on) ts, no_of_images ni, dateDiff('second', lagInFrame(coalesce(start_time,created_on)) OVER (PARTITION BY user_id ORDER BY coalesce(start_time,created_on), id), coalesce(start_time,created_on)) gap FROM eventila.qc_performance WHERE _peerdb_is_deleted=0 AND %s AND sku_submitted='SUBMITTED'),
marked AS (SELECT uid, ts, ni, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY ts, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid FROM ordered),
withday AS (SELECT ni, toHour(toTimeZone(ts,'Asia/Kolkata')) h, %s d FROM marked)
SELECT d, h, toUInt64(sum(ni)) imgs FROM withday GROUP BY d,h FORMAT JSONCompact""" % (W, SHIFT_GAP, SHIFT_DAY))

def q_acctday():
    return ch("""
WITH ordered AS (SELECT user_id uid, id, enterprise_id ent, coalesce(start_time,created_on) ts, no_of_images ni, no_of_accepted_images acci, images_for_reedit reedi, dateDiff('second', lagInFrame(coalesce(start_time,created_on)) OVER (PARTITION BY user_id ORDER BY coalesce(start_time,created_on), id), coalesce(start_time,created_on)) gap FROM eventila.qc_performance WHERE _peerdb_is_deleted=0 AND %s AND sku_submitted='SUBMITTED'),
marked AS (SELECT uid,ent,ni,acci,reedi,ts, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY ts, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid FROM ordered),
withday AS (SELECT uid, ent, ni, acci, reedi, %s d FROM marked)
SELECT uid, ent, d, toUInt64(count()) sub, toUInt64(sum(ni)) imgs, toUInt64(sum(acci)) acc, toUInt64(sum(reedi)) reed FROM withday GROUP BY uid, ent, d FORMAT JSONCompact""" % (W, SHIFT_GAP, SHIFT_DAY))

def q_shiftprof():
    return ch("""
WITH ordered AS (SELECT user_id uid, id, start_time st, end_time en, no_of_images imgs, dateDiff('second', lagInFrame(end_time) OVER (PARTITION BY user_id ORDER BY start_time, id), start_time) gap FROM eventila.qc_performance WHERE _peerdb_is_deleted=0 AND %s AND sku_submitted='SUBMITTED' AND start_time IS NOT NULL AND end_time IS NOT NULL AND end_time>=start_time),
flagged AS (SELECT uid,st,en,imgs, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY st, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) shift FROM ordered),
ps AS (SELECT uid, shift, toHour(toTimeZone(min(st),'Asia/Kolkata')) sh, toHour(toTimeZone(max(en),'Asia/Kolkata')) eh, toUInt8(toDate(toTimeZone(max(en),'Asia/Kolkata'))!=toDate(toTimeZone(min(st),'Asia/Kolkata'))) crossm, dateDiff('second',min(st),max(en)) span, sum(imgs) imgs FROM flagged GROUP BY uid,shift)
SELECT uid, toUInt64(count()) shifts, toUInt64(round(quantile(0.5)(sh))) med_start, toUInt64(round(quantile(0.5)(eh))) med_end, toUInt64(round(100*sum(crossm)/count())) pct_cross, round(quantile(0.5)(span)/3600,1) med_span_h, toUInt64(round(avg(imgs))) avg_imgs FROM ps GROUP BY uid FORMAT JSONCompact""" % (W, SHIFT_GAP))

def q_perf_counts():
    # Performance history (since PERF_FROM), per user per IST calendar day: SKUs submitted,
    # unassigned-after-starting, images QC'd, images sent for re-edit. Calendar-date bucketing
    # (no window functions) -- cheap, and plenty precise once rolled up to week/month.
    return ch("""
SELECT user_id uid, toString(toDate(toTimeZone(created_on,'Asia/Kolkata'))) d,
  toUInt64(countIf(sku_submitted='SUBMITTED')) sub,
  toUInt64(countIf(sku_submitted='UNASSIGNED_AFTER_STARTING')) ab,
  toUInt64(sum(if(sku_submitted='SUBMITTED',no_of_images,0))) imgs,
  toUInt64(sum(if(sku_submitted='SUBMITTED',images_for_reedit,0))) reed
FROM eventila.qc_performance WHERE _peerdb_is_deleted=0 AND %s
GROUP BY uid, d FORMAT JSONCompact""" % PW)

def q_perf_sessions():
    # Performance history (since PERF_FROM), per user per shift-day: productive seconds (time at
    # work, each task capped at 1h), idle seconds (in-shift gaps 1-60 min) and break count
    # (gaps 5-60 min). Same session/shift-day logic as q_q2, over the longer PERF window.
    return ch("""
WITH ordered AS (SELECT user_id uid, id, start_time st, end_time en, dateDiff('second', lagInFrame(end_time) OVER (PARTITION BY user_id ORDER BY start_time, id), start_time) gap FROM eventila.qc_performance WHERE _peerdb_is_deleted=0 AND %s AND sku_submitted='SUBMITTED' AND start_time IS NOT NULL AND end_time IS NOT NULL AND end_time>=start_time),
marked AS (SELECT uid, st, en, gap, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY st, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid FROM ordered),
withday AS (SELECT uid, st, en, gap, toString(toDate(toTimeZone(min(st) OVER (PARTITION BY uid,sid),'Asia/Kolkata'))) d FROM marked)
SELECT uid, d, toUInt64(sum(least(dateDiff('second',st,en),3600))) prod, toUInt64(sumIf(gap,gap>=60 AND gap<=3600)) idle, toUInt64(countIf(gap>=300 AND gap<=3600)) breaks
FROM withday GROUP BY uid, d FORMAT JSONCompact""" % (PW, SHIFT_GAP))

def q_vins():
    # Per user, per shift-day: the actual SKUs behind the Abandon count and the Rework%
    # (re-edit), for drill-down when those numbers are clicked. Shift-day is computed over
    # ALL rows (same >3h-gap bucketing as the summary) and only then filtered to abandoned /
    # rework rows, so attribution matches the table counts. Each row carries enterprise_id,
    # team_id (from ai_sku), the VIN (ai_sku.sku_name when it's a real dealer code, else
    # dealerVinId, else a short sku_id), the full sku_id and created_on (epoch secs).
    # Bounded to the last VIN_DAYS to keep the embedded payload (committed every 15 min)
    # lean; capped 500 rows/day/kind. Names resolved to maps in build() (not per row).
    return ch("""
WITH ordered AS (
  SELECT user_id uid, id, sku_id skid, enterprise_id ent, created_on con, coalesce(start_time,created_on) ts, sku_submitted subst, images_for_reedit reedi,
    dateDiff('second', lagInFrame(coalesce(start_time,created_on)) OVER (PARTITION BY user_id ORDER BY coalesce(start_time,created_on), id), coalesce(start_time,created_on)) gap
  FROM eventila.qc_performance WHERE _peerdb_is_deleted=0 AND %s ),
marked AS (SELECT uid, id, skid, ent, con, ts, subst, reedi, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY ts, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid FROM ordered),
dayed AS (SELECT uid, skid, ent, con, subst, reedi, %s d FROM marked),
flt AS (SELECT uid, skid, ent, con, subst, d FROM dayed WHERE subst='UNASSIGNED_AFTER_STARTING' OR (subst='SUBMITTED' AND reedi>0)),
j AS (SELECT f.uid uid, f.d d, f.subst subst, f.ent ent, ifNull(s.team_id,'') team_id,
        multiIf(s.sku_name IS NOT NULL AND s.sku_name!='' AND s.sku_name NOT LIKE 'null/%%', s.sku_name,
                s.dealerVinId IS NOT NULL AND s.dealerVinId!='', s.dealerVinId,
                substring(f.skid,1,8)) vin,
        f.skid skid, ifNull(toInt64(toUnixTimestamp(f.con)),0) con
      FROM flt f LEFT JOIN (SELECT sku_id, argMax(sku_name,id) sku_name, argMax(dealerVinId,id) dealerVinId, argMax(team_id,id) team_id FROM eventila.ai_sku WHERE sku_id IN (SELECT sku_id FROM eventila.qc_performance WHERE _peerdb_is_deleted=0 AND %s AND (sku_submitted='UNASSIGNED_AFTER_STARTING' OR (sku_submitted='SUBMITTED' AND images_for_reedit>0))) GROUP BY sku_id) s ON f.skid=s.sku_id)
SELECT uid, d,
  arraySlice(groupArrayIf((ent,team_id,vin,skid,con), subst='UNASSIGNED_AFTER_STARTING'),1,500) ab,
  arraySlice(groupArrayIf((ent,team_id,vin,skid,con), subst='SUBMITTED'),1,500) rw
FROM j GROUP BY uid, d FORMAT JSONCompact""" % (WV, SHIFT_GAP, SHIFT_DAY, WV))

def q_teamnames(team_ids):
    if not team_ids:
        return []
    return ch("SELECT team_id, argMax(coalesce(nullIf(team_name,''),team_id), _peerdb_version) "
              "FROM eventila.enterprise_team_details WHERE _peerdb_is_deleted=0 AND team_id IN (%s) "
              "GROUP BY team_id FORMAT JSONCompact" % in_list(team_ids))

def in_list(ids):
    return ",".join("'" + i.replace("'", "") + "'" for i in ids)

def _tc(s):
    # Capitalize the first letter of each word (word = run after a non-alphanumeric),
    # leaving already-capitalized letters as-is. "sneha swami"->"Sneha Swami",
    # "kavi.singh"->"Kavi.Singh", "TEJAS"->"TEJAS", "Rashid Rehan Khan" unchanged.
    if not s:
        return s
    out = []
    cap = True
    for ch in str(s):
        if ch.isalpha():
            out.append(ch.upper() if cap else ch)
            cap = False
        else:
            out.append(ch)
            cap = not ch.isalnum()  # next letter capitalized after space/dot/etc.
    return "".join(out)

def q_names(uids):
    if not uids: return []
    return ch("SELECT user_id, argMax(coalesce(nullIf(user_name,''),email_id,user_id), _peerdb_version) FROM eventila.user_details WHERE _peerdb_is_deleted=0 AND user_id IN (%s) GROUP BY user_id FORMAT JSONCompact" % in_list(uids))

def q_emails(uids):
    if not uids: return []
    return ch("SELECT user_id, argMax(coalesce(email_id,''), _peerdb_version) FROM eventila.user_details WHERE _peerdb_is_deleted=0 AND user_id IN (%s) GROUP BY user_id FORMAT JSONCompact" % in_list(uids))

def q_hier(uids):
    if not uids: return []
    return ch("SELECT user_id, argMax(coalesce(nullIf(l1_manager_id,''),'NONE'), _peerdb_version), argMax(coalesce(nullIf(department,''),'Unknown'), _peerdb_version) FROM eventila.user_hierarchy_details WHERE _peerdb_is_deleted=0 AND user_id IN (%s) GROUP BY user_id FORMAT JSONCompact" % in_list(uids))

def q_entnames(ents):
    if not ents: return []
    return ch("SELECT enterprise_id, argMax(coalesce(nullIf(name,''),enterprise_id), _peerdb_version) FROM eventila.enterprise_details WHERE _peerdb_is_deleted=0 AND enterprise_id IN (%s) GROUP BY enterprise_id FORMAT JSONCompact" % in_list(ents))

# ---------- 360 product (staging page only) ----------
# Spins QC'd, edited images and tool use, as in the 360 QC productivity Metabase query:
# QC-completed, non-reprocess rows of 360_spin.qc_activity_log, counted on the IST date of
# created_on, with edits and tool use joined by spin. Time is the query's target minutes
# is actual: qc_start_time -> qc_done_time of each QC log row (it includes tool use and editing),
# summed separately for normal QC (qc_reprocess_time NULL) and reprocess rows.
W360 = "created_on >= now() - INTERVAL %d DAY" % WINDOW_DAYS
QC360 = ("SELECT DISTINCT id, spin_id, qc_user_id uid, enterprise_id ent, created_on, qc_start_time, qc_done_time "
         "FROM 360_spin.qc_activity_log WHERE qc_done_time IS NOT NULL AND qc_reprocess_time IS NULL AND " + W360)
EDIT_OK = ("lower(e.status) = 'done' AND e.is_hidden = 0 AND e.output_image_hres_url IS NOT NULL "
           "AND e.output_image_hres_url != ''")
SEQ_OK = ("lower(t.tool_used) = 'sequencing_tool' AND JSONExtractBool(toString(t.metadata), 'is_direct_interaction') = 1 "
          "AND t.image_id IS NOT NULL AND t.image_id != ''")
PLACE_OK = "lower(t.tool_used) = 'placement_correction' AND t.image_id IS NOT NULL AND t.image_id != ''"
CAT_TASKS = ("SELECT user_id uid, toString(id) k, start_time st, end_time en FROM eventila.qc_performance "
             "WHERE _peerdb_is_deleted=0 AND %s AND sku_submitted='SUBMITTED' AND start_time IS NOT NULL "
             "AND end_time IS NOT NULL AND end_time>=start_time" % W)
TASKS_360 = ("SELECT DISTINCT qc_user_id uid, toString(id) k, qc_start_time st, qc_done_time en "
             "FROM 360_spin.qc_activity_log WHERE qc_done_time IS NOT NULL AND qc_start_time IS NOT NULL "
             "AND qc_done_time>=qc_start_time AND " + W360)
TASKS_ALL = "%s UNION ALL %s" % (CAT_TASKS, TASKS_360)

# ---------- video product ----------
# video.video_qc_logs is a status-audit trail (one row per status transition on a video,
# not one row per QC task): old_status/updated_status walk qc_unassigned -> qc_inprogress ->
# qc_done (or back to qc_unassigned on reassignment/rejection). A completed QC task is the
# pair of consecutive rows, same video_id, where a row's old_status='qc_inprogress' ->
# updated_status='qc_done' immediately follows the row that set it to qc_inprogress (same
# qc_user_id on both) -- start = that earlier row's created_on, end = the qc_done row's
# created_on. "Video QCed" is a flat count of these pairs; no reprocess/rework split.
W_VIDEO = "created_on >= now() - INTERVAL %d DAY" % WINDOW_DAYS
TASKS_VIDEO = ("SELECT uid, toString(id) k, st, en FROM ("
               "WITH ordered AS ("
               "SELECT video_id, toString(qc_user_id) uid, updated_status, created_on, id,"
               " lagInFrame(created_on) OVER (PARTITION BY video_id ORDER BY created_on, id) prev_ts,"
               " lagInFrame(updated_status) OVER (PARTITION BY video_id ORDER BY created_on, id) prev_status,"
               " lagInFrame(toString(qc_user_id)) OVER (PARTITION BY video_id ORDER BY created_on, id) prev_uid"
               " FROM video.video_qc_logs WHERE %s)"
               " SELECT uid, id, prev_ts st, created_on en FROM ordered"
               " WHERE updated_status='qc_done' AND prev_status='qc_inprogress' AND prev_uid=uid)" % W_VIDEO)
# Same pairing as TASKS_VIDEO, but also carries video_id so q_video_day can join video.video
# for the video's current verified_status (values: 'verified' / 'rejected' / 'none', only
# meaningful once crm_status='qc_done'). A video reassigned/reprocessed more than once in the
# window has one row per completed pair, all crediting the SAME final verified_status -- fine
# for this flat, no-reprocess-split metric, but worth knowing if a reprocessed video's numbers
# ever look doubled.
TASKS_VIDEO_WITH_VID = ("SELECT uid, toString(id) k, vid, st, en FROM ("
               "WITH ordered AS ("
               "SELECT video_id vid, toString(qc_user_id) uid, updated_status, created_on, id,"
               " lagInFrame(created_on) OVER (PARTITION BY video_id ORDER BY created_on, id) prev_ts,"
               " lagInFrame(updated_status) OVER (PARTITION BY video_id ORDER BY created_on, id) prev_status,"
               " lagInFrame(toString(qc_user_id)) OVER (PARTITION BY video_id ORDER BY created_on, id) prev_uid"
               " FROM video.video_qc_logs WHERE %s)"
               " SELECT uid, id, vid, prev_ts st, created_on en FROM ordered"
               " WHERE updated_status='qc_done' AND prev_status='qc_inprogress' AND prev_uid=uid)" % W_VIDEO)

def q_video_day():
    # Per user / shift-day: videos QCed (count of completed pairs), actual QC seconds, and how
    # many of those videos are currently verified / rejected (crm_status='qc_done' + verified_status).
    return ch("""
WITH ordered AS (SELECT uid, k, st, en, vid, dateDiff('second', lagInFrame(en) OVER (PARTITION BY uid ORDER BY st, k), st) gap FROM (%s)),
marked AS (SELECT uid, st, en, vid, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY st, k ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid FROM ordered),
withday AS (SELECT uid, st, en, vid, toString(toDate(toTimeZone(min(st) OVER (PARTITION BY uid,sid),'Asia/Kolkata'))) d FROM marked),
joined AS (SELECT w.uid uid, w.d d, w.st st, w.en en, v.verified_status vs FROM withday w LEFT JOIN video.video v ON w.vid = v.video_id)
SELECT uid, d, toUInt64(count()) qced, toUInt64(sum(dateDiff('second',st,en))) secs,
  toUInt64(countIf(vs='verified')) verified, toUInt64(countIf(vs='rejected')) rejected
FROM joined GROUP BY uid, d
FORMAT JSONCompact""" % (TASKS_VIDEO_WITH_VID, SHIFT_GAP))

def q_video_hd():
    # Videos QCed per 15-minute bin, on the task's own shift-day (same bucketing as q_tasks_hd).
    return q_tasks_hd(TASKS_VIDEO)

def q_360_day():
    return ch("""
WITH
base AS (SELECT DISTINCT spin_id, toDate(created_on + toIntervalMinute(330)) d, uid, ent FROM (%s)),
qcd AS (SELECT uid, d, ent, count() spins FROM base GROUP BY uid, d, ent),
ed AS (SELECT b.uid uid, b.d d, b.ent ent, uniqExact(e.image_id) edited
  FROM base b INNER JOIN 360_spin.spin_editing_image_logs e ON b.spin_id = e.spin_id
  WHERE %s GROUP BY uid, d, ent),
tl AS (SELECT uid, d, ent, sum(sq) seq, sum(pc) place, sum(wh) wall FROM (
  SELECT b.uid uid, b.d d, b.ent ent, t.spin_id,
    countDistinctIf(t.image_id, %s) sq, countDistinctIf(t.image_id, %s) pc,
    countDistinctIf(t.spin_id, lower(t.tool_used) = 'wall_height') wh
  FROM 360_spin.360_qc_tools_activity_log t INNER JOIN base b ON t.spin_id = b.spin_id
  GROUP BY uid, d, ent, t.spin_id) GROUP BY uid, d, ent)
SELECT q.uid, toString(q.d), q.ent, toUInt64(q.spins), toUInt64(ed.edited), toUInt64(tl.seq), toUInt64(tl.place), toUInt64(tl.wall)
FROM qcd q
LEFT JOIN ed ON q.uid = ed.uid AND q.d = ed.d AND q.ent = ed.ent
LEFT JOIN tl ON q.uid = tl.uid AND q.d = tl.d AND q.ent = tl.ent
FORMAT JSONCompact""" % (QC360, EDIT_OK, SEQ_OK, PLACE_OK))

def q_360_time():
    # Actual seconds per user / IST day / enterprise: normal QC and reprocess, start -> done.
    return ch("""
SELECT uid, toString(toDate(created_on + toIntervalMinute(330))) d, ent,
  toUInt64(sumIf(dateDiff('second', qc_start_time, qc_done_time), qc_reprocess_time IS NULL)) qc_s,
  toUInt64(sumIf(dateDiff('second', qc_start_time, qc_done_time), qc_reprocess_time IS NOT NULL)) rp_s,
  toUInt64(countIf(qc_reprocess_time IS NOT NULL)) rp_n
FROM (SELECT DISTINCT id, qc_user_id uid, enterprise_id ent, created_on, qc_start_time, qc_done_time, qc_reprocess_time
      FROM 360_spin.qc_activity_log
      WHERE qc_done_time IS NOT NULL AND qc_start_time IS NOT NULL AND qc_done_time >= qc_start_time AND %s)
GROUP BY uid, d, ent
FORMAT JSONCompact""" % W360)

def q_sessions(tasks):
    # Same session/break logic as q_q2, over any task list (uid, st, en).
    return ch("""
WITH ordered AS (SELECT uid, k, st, en, dateDiff('second', lagInFrame(en) OVER (PARTITION BY uid ORDER BY st, k), st) gap FROM (%s)),
marked AS (SELECT uid, st, en, gap, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY st, k ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid, sum(if(gap IS NULL OR gap>3600,1,0)) OVER (PARTITION BY uid ORDER BY st, k ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sess FROM ordered),
withday AS (SELECT uid, st, en, gap, sess, toString(toDate(toTimeZone(min(st) OVER (PARTITION BY uid,sid),'Asia/Kolkata'))) d FROM marked),
persess AS (SELECT uid, d, sess, dateDiff('second',min(st),max(en)) span, sum(least(dateDiff('second',st,en),3600)) prod, countIf(gap>=300 AND gap<=3600) b5, countIf(gap>=60 AND gap<300) mic, maxIf(gap,gap<=3600) longest, sumIf(gap,gap>=60 AND gap<=3600) idle, count() tasks FROM withday GROUP BY uid,d,sess)
SELECT uid, d, toUInt64(count()) sessions, toUInt64(sum(span)) span, toUInt64(sum(prod)) prod, toUInt64(sum(idle)) idle, toUInt64(sum(b5)) b5, toUInt64(sum(mic)) mic, toUInt64(max(longest)) longest, toUInt64(sum(tasks)) tasks FROM persess GROUP BY uid,d
FORMAT JSONCompact""" % (tasks, SHIFT_GAP))

def q_tasks_hd(tasks):
    # Tasks started per 15-minute bin, on the shift-day of that task list (as q_q3).
    return ch("""
WITH ordered AS (SELECT uid, k, st, dateDiff('second', lagInFrame(st) OVER (PARTITION BY uid ORDER BY st, k), st) gap FROM (%s)),
marked AS (SELECT uid, st, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY st, k ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid FROM ordered),
withday AS (SELECT uid, toDate(toTimeZone(min(st) OVER (PARTITION BY uid,sid),'Asia/Kolkata')) sd, st FROM marked)
SELECT uid, toString(sd), toUInt16(least(greatest(toHour(toTimeZone(st,'Asia/Kolkata'))*4 + intDiv(toMinute(toTimeZone(st,'Asia/Kolkata')),15)
     + 96*dateDiff('day', sd, toDate(toTimeZone(st,'Asia/Kolkata'))), 0), 143)) q, toUInt64(count()) n
FROM withday GROUP BY uid, sd, q
FORMAT JSONCompact""" % (tasks, SHIFT_GAP))

def q_360_hd():
    # 360 work per 15-minute bin: spins QC'd (at qc_done_time), images edited and sequencing +
    # placement uses (each at its own log time), on the spin's 360 shift-day.
    return ch("""
WITH
spins AS (SELECT uid, spin_id, min(qc_done_time) ts FROM (%s) GROUP BY uid, spin_id),
ordered AS (SELECT uid, spin_id, ts, dateDiff('second', lagInFrame(ts) OVER (PARTITION BY uid ORDER BY ts, spin_id), ts) gap FROM spins),
marked AS (SELECT uid, spin_id, ts, sum(if(gap IS NULL OR gap>%d,1,0)) OVER (PARTITION BY uid ORDER BY ts, spin_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) sid FROM ordered),
sday AS (SELECT uid, spin_id, ts, toDate(toTimeZone(min(ts) OVER (PARTITION BY uid,sid),'Asia/Kolkata')) sd FROM marked),
ev AS (
  SELECT uid, sd, ts, 0 k FROM sday
  UNION ALL
  SELECT s.uid, s.sd, min(e.created_on), 1 FROM sday s INNER JOIN 360_spin.spin_editing_image_logs e ON s.spin_id = e.spin_id
    WHERE %s GROUP BY s.uid, s.sd, s.spin_id, e.image_id
  UNION ALL
  SELECT s.uid, s.sd, min(t.created_on), 2 FROM sday s INNER JOIN 360_spin.360_qc_tools_activity_log t ON s.spin_id = t.spin_id
    WHERE (%s) OR (%s) GROUP BY s.uid, s.sd, s.spin_id, t.image_id, lower(t.tool_used))
SELECT uid, toString(sd), toUInt16(least(greatest(toHour(toTimeZone(ts,'Asia/Kolkata'))*4 + intDiv(toMinute(toTimeZone(ts,'Asia/Kolkata')),15)
     + 96*dateDiff('day', sd, toDate(toTimeZone(ts,'Asia/Kolkata'))), 0), 143)) q,
  toUInt64(countIf(k=0)) spins, toUInt64(countIf(k=1)) edited, toUInt64(countIf(k=2)) tools
FROM ev GROUP BY uid, sd, q
FORMAT JSONCompact""" % (QC360, SHIFT_GAP, EDIT_OK, SEQ_OK, PLACE_OK))

SES_KEYS = ['sessions', 'span', 'prod', 'idle', 'b5', 'mic', 'longest', 'tasks']

def add_360(payload, ctx):
    """Adds the 360 product and the per-product sessions to the payload, in place.
    Per user: d3 {date: [spins, edited, seq, place, wall, qc_s, rp_s, rp_n]} and
    a3 [[ent, date, spins, edited, seq, place, wall, qc_s, rp_s, rp_n]] (qc_s / rp_s = actual seconds),
    h3 {shift-day: [[q, spins, edited, tools]]}, s3/sa {shift-day: [SES_KEYS]} for 360 / all products.
    ('ha', the all-products 15-min pattern, is built separately by fix_ha() from each product's
    own already-correct per-day bins, not re-derived here -- see fix_ha for why.)"""
    U, ents, names, hier, emails = ctx['U'], ctx['ents'], ctx['names'], ctx['hier'], ctx['emails']
    # counts and actual time, joined on (user, IST day, enterprise)
    merged = {}
    for uid, d, ent, *v in q_360_day():
        merged[(uid, d, ent)] = [x or 0 for x in v] + [0, 0, 0]   # LEFT JOIN misses can come back NULL
    for uid, d, ent, *v in q_360_time():
        merged.setdefault((uid, d, ent), [0] * 8)[5:8] = [x or 0 for x in v]
    day = [list(k) + v for k, v in merged.items()]
    ses3 = q_sessions(TASKS_360); sesa = q_sessions(TASKS_ALL)
    hd3 = q_360_hd()
    # people seen only in 360: their names and managers (U reads these dicts)
    new_uids = sorted({r[0] for r in day} - set(ctx['users']))
    hier.update({r[0]: (r[1], r[2]) for r in q_hier(new_uids)})
    need = sorted((set(new_uids) | {v[0] for v in hier.values() if v[0] and v[0] != 'NONE'}) - set(names))
    names.update({r[0]: _tc(r[1]) for r in q_names(need)})
    emails.update({r[0]: (r[1] or '').lower() for r in q_emails(need)})
    new_ents = sorted({r[2] for r in day} - set(ents))
    entname = {r[0]: r[1] for r in q_entnames(new_ents)}
    ent_names = payload['entNames']; ent_ids = payload['entIds']
    eidx = {e: i for i, e in enumerate(ents)}
    for e in new_ents:
        eidx[e] = len(ent_names); ent_names.append(entname.get(e, e)); ent_ids.append(e)
    dates = set(payload['dates'])
    for r in day: dates.add(r[1])
    for rows in (ses3, sesa, hd3):
        for r in rows:
            if r[1] is not None: dates.add(r[1])
    payload['dates'] = sorted(dates)
    didx = {d: i for i, d in enumerate(payload['dates'])}
    # catalog account rows point at date indexes; re-point them at the merged list
    old = payload.pop('_old_dates')
    for u in payload['users']:
        for row in u['ad']: row[1] = didx[old[row[1]]]
    for uid, d, ent, *v in day:
        u = U(uid)
        rec = u.setdefault('d3', {}).setdefault(d, [0] * 8)
        for i, x in enumerate(v): rec[i] += x
        u.setdefault('a3', []).append([eidx[ent], didx[d]] + v)
    for key, rows in (('s3', ses3), ('sa', sesa)):
        for r in rows:
            if r[1] is None: continue
            U(r[0]).setdefault(key, {})[r[1]] = list(r[2:])
    for uid, d, q, spins, edited, tools in hd3:
        if d is None: continue
        U(uid).setdefault('h3', {}).setdefault(d, []).append([q, spins, edited, tools])
    payload['users'] = list(ctx['users'].values())

def add_video(payload, ctx):
    """Adds the video product to the payload, in place. Per user: dV {date: [qced, secs,
    verified, rejected]} (qced = videos QCed, secs = actual QC seconds, verified/rejected =
    how many of those videos currently have that verified_status), sV {shift-day: [SES_KEYS]}
    for video-only sessions, hV {shift-day: [[q, qced]]} for the 15-minute pattern. Also recomputes 'sa'
    (all-products sessions, previously catalog+360 only) to include video, so the "All
    products" Sessions & Breaks table / person popup Active% cover all three products.
    ('ha' is handled separately by fix_ha() -- see there for why.)"""
    U, names, hier, emails = ctx['U'], ctx['names'], ctx['hier'], ctx['emails']
    day = q_video_day()
    new_uids = sorted({r[0] for r in day} - set(ctx['users']))
    hier.update({r[0]: (r[1], r[2]) for r in q_hier(new_uids)})
    need = sorted((set(new_uids) | {v[0] for v in hier.values() if v[0] and v[0] != 'NONE'}) - set(names))
    names.update({r[0]: _tc(r[1]) for r in q_names(need)})
    emails.update({r[0]: (r[1] or '').lower() for r in q_emails(need)})
    sesV = q_sessions(TASKS_VIDEO)
    hdV = q_video_hd()
    tasks_all3 = "%s UNION ALL %s" % (TASKS_ALL, TASKS_VIDEO)
    sesAll = q_sessions(tasks_all3)
    dates = set(payload['dates'])
    for rows in (day, sesV, hdV, sesAll):
        for r in rows:
            if r[1] is not None: dates.add(r[1])
    payload['dates'] = sorted(dates)
    didx = {d: i for i, d in enumerate(payload['dates'])}
    # catalog (ad) and 360 (a3) account rows point at date indexes; re-point at the merged list
    old = payload.pop('_old_dates')
    for u in payload['users']:
        for row in u['ad']: row[1] = didx[old[row[1]]]
        for row in u.get('a3', []): row[1] = didx[old[row[1]]]
    for uid, d, qced, secs, verified, rejected in day:
        if d is None: continue
        U(uid).setdefault('dV', {})[d] = [qced, secs, verified, rejected]
    for r in sesV:
        if r[1] is None: continue
        U(r[0]).setdefault('sV', {})[r[1]] = list(r[2:])
    for uid, d, q, nn in hdV:
        if d is None: continue
        U(uid).setdefault('hV', {}).setdefault(d, []).append([q, nn])
    # replace the catalog+360-only 'sa' with the catalog+360+video version
    for u in payload['users']:
        u.pop('sa', None)
    for r in sesAll:
        if r[1] is None: continue
        U(r[0]).setdefault('sa', {})[r[1]] = list(r[2:])
    payload['users'] = list(ctx['users'].values())

def fix_ha(payload):
    """Builds 'ha' (the All-products 15-minute pattern) as a straight per-bin sum of each
    product's OWN already-correct shift-day bucketing (hd for catalog, h3 for 360, hV for
    video) -- instead of re-deriving a fresh shift-day from a merged catalog+360+video
    session pass (q_sessions/q_tasks_hd over TASKS_ALL-style unions), which is what this
    used to do. That re-derivation is right for 'sa' (Sessions & Breaks genuinely needs a
    merged timeline to measure real idle time across product switches) but wrong for a
    plain "when did they work" heatmap: it can re-date a short burst in one product to an
    earlier day because of unrelated activity in another product nearby in time, making
    that day vanish from "All products" even though every single-product view still shows
    it on its own (correct) day. Summing the per-product bins directly guarantees a day
    that shows up in any one product's pattern always shows up in "All products" too."""
    for u in payload['users']:
        ha = {}
        dates = set(u.get('hd', {})) | set(u.get('h3', {})) | set(u.get('hV', {}))
        for d in dates:
            bins = [0] * 144
            hd = u.get('hd', {}).get(d)
            if hd:
                for q, row in hd.items():
                    bins[int(q)] += (row[0] or 0) + (row[2] or 0)
            for q, spins, edited, tools in u.get('h3', {}).get(d, []):
                bins[q] += (spins or 0) + (edited or 0) + (tools or 0)
            for q, nn in u.get('hV', {}).get(d, []):
                bins[q] += nn or 0
            nz = [[i, v] for i, v in enumerate(bins) if v]
            if nz: ha[d] = nz
        if ha: u['ha'] = ha
        else: u.pop('ha', None)

def _iso_week_monday(dstr):
    y, m, d = (int(x) for x in dstr.split("-"))
    dt = datetime.date(y, m, d)
    return (dt - datetime.timedelta(days=dt.weekday())).isoformat()

def build_perf(keep_uids):
    """Long-horizon per-person performance history, rolled up to ISO-week (Monday key) and
    month (YYYY-MM). Returns {uid: {w:{weekKey:[imgs,reed,sub,ab,time,idle,breaks]},
    m:{monthKey:[...]}}} for uids in keep_uids. Time/idle in seconds. Counts (calendar-day)
    and sessions (shift-day) are rolled up by their date string; the slight boundary mismatch
    washes out at week/month granularity."""
    M = 7  # imgs, reed, sub, ab, time, idle, breaks
    perf = {}
    def slot(uid, key, which):
        bucket = perf.setdefault(uid, {"w": {}, "m": {}})[which]
        return bucket.setdefault(key, [0] * M)
    def add(uid, dstr, idx, vals):
        if uid not in keep_uids or not dstr:
            return
        wk, mo = _iso_week_monday(dstr), dstr[:7]
        for key, which in ((wk, "w"), (mo, "m")):
            row = slot(uid, key, which)
            for j, v in zip(idx, vals):
                row[j] += v or 0
    for uid, d, sub, ab, imgs, reed in q_perf_counts():
        add(uid, d, (0, 1, 2, 3), (imgs, reed, sub, ab))
    for uid, d, prod, idle, breaks in q_perf_sessions():
        add(uid, d, (4, 5, 6), (prod, idle, breaks))
    return perf

def build():
    ut = {r[0]: r[1] for r in q_ut()}
    q1 = q_q1(); q2 = q_q2(); q3 = q_q3(); hbd = q_hbd()
    acctday = q_acctday(); shiftprof = q_shiftprof(); vins = q_vins()

    active = sorted({r[0] for r in q1})
    hier = {r[0]: (r[1], r[2]) for r in q_hier(active)}
    mgr_ids = sorted({v[0] for v in hier.values() if v[0] and v[0] != 'NONE'})
    name_ids = sorted(set(active) | set(mgr_ids))
    names = {r[0]: _tc(r[1]) for r in q_names(name_ids)}
    emails = {r[0]: (r[1] or '').lower() for r in q_emails(name_ids)}
    ents = sorted({r[1] for r in acctday})
    entname = {r[0]: r[1] for r in q_entnames(ents)}
    sp = {r[0]: dict(shifts=r[1], start=r[2], end=r[3], cross=r[4], span=r[5], avg=r[6]) for r in shiftprof}

    users = {}
    def U(uid):
        if uid not in users:
            mg, dept = hier.get(uid, ('NONE', 'Unknown'))
            mgr = names.get(mg, 'Unassigned') if mg and mg != 'NONE' else 'Unassigned'
            users[uid] = dict(uid=uid, name=names.get(uid, uid), ut=ut.get(uid, 'qc'),
                              mgr=mgr, dept=dept, days={}, hd={}, shift=sp.get(uid), ad=[], vd={},
                              img=AVATARS.get(emails.get(uid, ''), None),
                              sl=SLACK.get(emails.get(uid, ''), None),
                              em=emails.get(uid, ''))   # joined to Keka (keka_daily_status) in the page
        return users[uid]

    for r in q1:
        uid, d = r[0], r[1]
        if d is None: continue
        rec = U(uid)['days'].setdefault(d, {})
        rec.update(sub=r[2], ab=r[3], imgs=r[4], acc=r[5], reed=r[6], skip=r[7], tms=r[8], timg=r[9],
                   qc_t=r[10], tool_t=r[11], ed_t=r[12], qc_img=r[13], ed_img=r[14], tool_img=r[15])
    for uid, d, sessions, span, prod, idle, b5, mic, longest, tasks in q2:
        if d is None: continue
        rec = U(uid)['days'].setdefault(d, {})
        rec.update(sessions=sessions, span=span, prod=prod, idle=idle, b5=b5, mic=mic, longest=longest, tasks=tasks)
    for uid, d, q, qc_img, tool_img, ed_img in q3:
        if d is None: continue
        # sparse: only store 15-min bins that have activity (was a dense 144-slot array
        # per user/day, ~40% of the payload in mostly-zeros -> OOM'd the small container).
        if qc_img or tool_img or ed_img:
            U(uid)['hd'].setdefault(d, {})[int(q)] = [qc_img, tool_img, ed_img]

    # Abandoned / rework detail rows (last VIN_DAYS), for click-through drill-down.
    # Each row = [enterprise_id, team_id, vin, sku_id, created_on_epoch]. Collect the
    # enterprise/team ids so their names can be resolved once into lookup maps.
    vin_ents, vin_teams = set(), set()
    for uid, d, ab, rw in vins:
        if d is None or uid not in users: continue
        if ab or rw:
            users[uid]['vd'][d] = [ab or [], rw or []]
            for row in (ab or []) + (rw or []):
                if row[0]: vin_ents.add(row[0])
                if row[1]: vin_teams.add(row[1])
    ent_name_map = {r[0]: r[1] for r in q_entnames(sorted(vin_ents))} if vin_ents else {}
    team_name_map = {r[0]: r[1] for r in q_teamnames(sorted(vin_teams))}

    acc_by_u = {}
    for uid, ent, d, sub, imgs, acc, reed in acctday:
        if d is None: continue
        acc_by_u.setdefault(uid, []).append(dict(name=entname.get(ent, ent), sub=sub, imgs=imgs, acc=acc, reed=reed))

    # per-user account-day index rows (built after ent index below)
    all_dates = set()
    for u in users.values():
        for d in u['days']: all_dates.add(d)
    for r in acctday:
        if r[2] is not None: all_dates.add(r[2])
    dates = sorted(all_dates)
    didx = {d: i for i, d in enumerate(dates)}
    eidx = {e: i for i, e in enumerate(ents)}
    entNames = [entname.get(e, e) for e in ents]
    entIds = list(ents)   # enterprise ids aligned with entNames (index -> id); kept in lockstep below
    for uid, ent, d, sub, imgs, acc, reed in acctday:
        if d is None: continue
        U(uid)['ad'].append([eidx[ent], didx[d], imgs, sub, acc, reed])

    FIELDS = ['sub','ab','imgs','acc','reed','skip','tms','timg','sessions','span','prod','idle','b5','mic','longest','tasks','qc_t','tool_t','ed_t','qc_img','ed_img','tool_img']
    for u in users.values():
        for d, r in u['days'].items():
            for k in FIELDS: r.setdefault(k, 0)

    hbd_map = {}
    for d, h, imgs in hbd:
        if d is None: continue
        hbd_map.setdefault(d, [0]*24)[int(h)] = imgs

    # Free the large raw query results now that they're folded into `users` -- this
    # container runs on a small (512 MB) task alongside Node, and holding these plus the
    # ~15 MB payload + the 360/video queries that follow was OOM-killing the build
    # intermittently (-> stale dashboard). Dropping them before those steps cuts the peak.
    import gc
    del q1, q2, q3, hbd, acctday, shiftprof, vins
    gc.collect()

    # Oracle completeness check: the complex window-function queries (q1/q3) very
    # occasionally return a partial result in the container, silently dropping some
    # recently-active people. A trusted, simple query (no window functions) lists who
    # has really been active in the last day; EVERY one of them must appear in the
    # built output's recent shift-days. If any are missing the build is incomplete ->
    # abort, so the caller keeps the last good file (the 15-min retry rebuilds clean).
    oracle = ch("SELECT DISTINCT user_id FROM eventila.qc_performance "
                "WHERE _peerdb_is_deleted=0 AND created_on >= now()-INTERVAL 1 DAY "
                "AND sku_submitted='SUBMITTED' AND no_of_images>0 FORMAT JSONCompact")
    oracle_uids = {r[0] for r in oracle}
    recent = set(dates[-4:])  # wide window so shift-day vs calendar-day never false-aborts
    built_active = {u['uid'] for u in users.values() if any(u['hd'].get(d) for d in recent)}
    dropped = oracle_uids - built_active
    if dropped:
        names = [users[m]['name'] if m in users else m for m in list(dropped)[:8]]
        sys.exit("[qc] INCOMPLETE build: %d recently-active user(s) missing from output "
                 "(%s) -- aborting, keeping last good file." % (len(dropped), ", ".join(names)))

    # Long-horizon performance history (weekly/monthly rollup since PERF_FROM) for the people
    # already in the payload. Runs after the heavy per-day queries are freed, so its own two
    # queries don't add to the build's peak.
    perf = build_perf(set(users))

    payload = dict(users=list(users.values()), dates=dates, entNames=entNames, entIds=entIds,
                   exclUsers=EXCL_USERS, exclAccts=EXCL_ACCTS, perf=perf, perfFrom=PERF_FROM,
                   entById=ent_name_map, teamById=team_name_map, vinDays=VIN_DAYS,
                   hourByDate=hbd_map, method="shift-start-date",
                   generated=(datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(hours=5, minutes=30)).strftime("%Y-%m-%d %H:%M IST"))
    return payload, dict(U=U, users=users, ents=ents, names=names, hier=hier, emails=emails)

def _active_set(payload, date):
    # which users have 15-min data on this shift-day (i.e. show in the heatmap)
    return {u.get("uid") for u in payload.get("users", []) if u.get("hd", {}).get(date)}

def _load_existing():
    try:
        s = OUT.read_text()
        i = s.index("const DATA=")
        line = s[i + len("const DATA="):s.index("\n", i)]
        return json.loads(line.rstrip().rstrip(";"))
    except Exception:
        return None

def write(template, out, payload):
    tpl = template.read_text()
    assert "__DATA__" in tpl, "template missing __DATA__ placeholder"
    html = tpl.replace("__DATA__", json.dumps(payload))
    out.write_text(html)
    print("wrote %s  (%d users, %d dates, %.1f MB)" %
          (out, len(payload["users"]), len(payload["dates"]), len(html)/1048576))

def main():
    # If a Slack bot token is present, refresh the per-person Slack snapshot in-process
    # each build (so the drill-down stays fresh without a separate scheduled job). Runs
    # as a subprocess so a Slack hiccup can never break the dashboard build; on success we
    # reload the SLACK map before building. No token -> uses the committed snapshot as-is.
    if os.environ.get("SLACK_QC_BOT_TOKEN") or os.environ.get("SLACK_XOXB"):
        try:
            import subprocess
            _r = subprocess.run([sys.executable, str(HERE / "build_slack_snapshot.py")],
                                timeout=180, capture_output=True, text=True)
            if _r.returncode != 0:
                raise RuntimeError("rc=%d %s" % (_r.returncode, (_r.stderr or _r.stdout or "no output")[-400:]))
            global SLACK
            with open(HERE / "slack_people.json") as _f:
                SLACK = {str(k).lower(): v for k, v in json.load(_f).items() if v}
            print("[slack] snapshot refreshed: %d people" % len(SLACK))
        except Exception as e:
            print("[slack] snapshot refresh skipped: %s" % e)
    payload, ctx = build()
    # Completeness guard: shift detection can be non-deterministic when many rows
    # share a timestamp (NULL start_time -> batched created_on), so an occasional
    # build drops a few people from "today". Never let such a build overwrite a
    # good one: if, on the latest day the current file already knew, the new build
    # has materially fewer active people, keep the existing file.
    old = _load_existing()
    if old and old.get("dates"):
        d = old["dates"][-1]
        if d in payload.get("dates", []):
            dropped = _active_set(old, d) - _active_set(payload, d)
            if len(dropped) >= 2:
                print("[guard] %s: new build dropped %d people who were active in the "
                      "current file (%s...) -- likely an incomplete replica read; keeping "
                      "existing file, not overwriting." % (d, len(dropped), ",".join(str(x) for x in list(dropped)[:5])))
                return
    # Both pages carry the 360 product. If the 360 part fails, the pages are written with
    # catalog only (the template handles users without 360 data) rather than not at all.
    try:
        payload['_old_dates'] = list(payload['dates'])
        add_360(payload, ctx)
    except SystemExit as e:
        payload.pop('_old_dates', None)
        print("360 build failed, writing catalog only: %s" % e)
    # Video product: same graceful-degrade -- if it fails, the pages keep catalog + 360.
    try:
        payload['_old_dates'] = list(payload['dates'])
        add_video(payload, ctx)
    except SystemExit as e:
        payload.pop('_old_dates', None)
        print("video build failed, writing without video: %s" % e)
    fix_ha(payload)
    write(TEMPLATE, OUT, payload)
    if STAGING_TEMPLATE.exists():
        write(STAGING_TEMPLATE, STAGING_OUT, payload)

if __name__ == "__main__":
    main()
