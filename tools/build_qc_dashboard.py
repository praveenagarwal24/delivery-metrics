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

def in_list(ids):
    return ",".join("'" + i.replace("'", "") + "'" for i in ids)

def q_names(uids):
    if not uids: return []
    return ch("SELECT user_id, argMax(coalesce(nullIf(user_name,''),email_id,user_id), _peerdb_version) FROM eventila.user_details WHERE _peerdb_is_deleted=0 AND user_id IN (%s) GROUP BY user_id FORMAT JSONCompact" % in_list(uids))

def q_hier(uids):
    if not uids: return []
    return ch("SELECT user_id, argMax(coalesce(nullIf(l1_manager_id,''),'NONE'), _peerdb_version), argMax(coalesce(nullIf(department,''),'Unknown'), _peerdb_version) FROM eventila.user_hierarchy_details WHERE _peerdb_is_deleted=0 AND user_id IN (%s) GROUP BY user_id FORMAT JSONCompact" % in_list(uids))

def q_entnames(ents):
    if not ents: return []
    return ch("SELECT enterprise_id, argMax(coalesce(nullIf(name,''),enterprise_id), _peerdb_version) FROM eventila.enterprise_details WHERE _peerdb_is_deleted=0 AND enterprise_id IN (%s) GROUP BY enterprise_id FORMAT JSONCompact" % in_list(ents))

def build():
    ut = {r[0]: r[1] for r in q_ut()}
    q1 = q_q1(); q2 = q_q2(); q3 = q_q3(); hbd = q_hbd()
    acctday = q_acctday(); shiftprof = q_shiftprof()

    active = sorted({r[0] for r in q1})
    hier = {r[0]: (r[1], r[2]) for r in q_hier(active)}
    mgr_ids = sorted({v[0] for v in hier.values() if v[0] and v[0] != 'NONE'})
    name_ids = sorted(set(active) | set(mgr_ids))
    names = {r[0]: r[1] for r in q_names(name_ids)}
    ents = sorted({r[1] for r in acctday})
    entname = {r[0]: r[1] for r in q_entnames(ents)}
    sp = {r[0]: dict(shifts=r[1], start=r[2], end=r[3], cross=r[4], span=r[5], avg=r[6]) for r in shiftprof}

    users = {}
    def U(uid):
        if uid not in users:
            mg, dept = hier.get(uid, ('NONE', 'Unknown'))
            mgr = names.get(mg, 'Unassigned') if mg and mg != 'NONE' else 'Unassigned'
            users[uid] = dict(uid=uid, name=names.get(uid, uid), ut=ut.get(uid, 'qc'),
                              mgr=mgr, dept=dept, days={}, hd={}, shift=sp.get(uid), ad=[])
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
        hd = U(uid)['hd'].setdefault(d, [[0, 0, 0] for _ in range(144)])
        hd[int(q)] = [qc_img, tool_img, ed_img]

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

    payload = dict(users=list(users.values()), dates=dates, entNames=entNames,
                   hourByDate=hbd_map, method="shift-start-date",
                   generated=datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"))
    return payload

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

def main():
    payload = build()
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
    tpl = TEMPLATE.read_text()
    assert "__DATA__" in tpl, "template missing __DATA__ placeholder"
    html = tpl.replace("__DATA__", json.dumps(payload))
    OUT.write_text(html)
    print("wrote %s  (%d users, %d dates, %.1f MB)" %
          (OUT, len(payload["users"]), len(payload["dates"]), len(html)/1048576))

if __name__ == "__main__":
    main()
