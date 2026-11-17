#!/usr/bin/env python3
"""
Build tools/slack_people.json: for each person (by email), their latest Slack messages
(from them OR mentioning them) across the delivery/QC/attendance channels.

The QC dashboard build (build_qc_dashboard.py) embeds this file so each person's
drill-down can show their recent Slack activity. This script is meant to run on a
schedule (hourly snapshot); it needs Slack creds:

  SLACK_QC_BOT_TOKEN        (preferred: dedicated xoxb- bot token), else
  SLACK_XOXC / SLACK_XOXD   (browser session tokens; falls back to the Slack MCP
                             keys SLACK_MCP_XOXC_TOKEN / SLACK_MCP_XOXD_TOKEN in
                             ~/.claude.json for local runs)
"""
import os, json, time, re, pathlib, datetime, ssl
import urllib.request, urllib.parse, urllib.error

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE / "slack_people.json"

CHANNELS = {
    "C0999H4LDA6": "delivery",
    "C0994PA0B0T": "qc",
    "C0996CFREP5": "attendance",
    "C0BGYLS4QH0": "videoqc",
    "C099S1M9WKB": "video360",
}
DAYS = 21         # how far back to pull
PER_PERSON = 6    # keep this many latest relevant messages per person


def creds():
    xoxc = os.environ.get("SLACK_XOXC") or ""
    xoxd = os.environ.get("SLACK_XOXD") or ""
    if xoxc and xoxd:
        return xoxc, xoxd
    try:
        d = json.load(open(os.path.expanduser("~/.claude.json")))
        s = json.dumps(d)
        xoxc = re.search(r'"SLACK_MCP_XOXC_TOKEN"\s*:\s*"([^"]+)"', s)
        xoxd = re.search(r'"SLACK_MCP_XOXD_TOKEN"\s*:\s*"([^"]+)"', s)
        if xoxc and xoxd:
            return xoxc.group(1), xoxd.group(1)
    except Exception:
        pass
    raise SystemExit("No Slack creds (SLACK_XOXC/SLACK_XOXD)")


BOT = os.environ.get("SLACK_QC_BOT_TOKEN") or os.environ.get("SLACK_XOXB") or ""
if BOT:
    HEADERS = {"Authorization": "Bearer " + BOT}          # bot token (xoxb-), preferred
    XOXC = None
else:
    XOXC, XOXD = creds()                                   # local fallback: browser session
    HEADERS = {"Cookie": "d=" + XOXD}
_SSL = ssl.create_default_context()
try:
    import certifi
    _SSL.load_verify_locations(certifi.where())
except Exception:
    pass


def api(method, **params):
    if not BOT:
        params["token"] = XOXC
    data = urllib.parse.urlencode(params).encode()
    for attempt in range(4):
        req = urllib.request.Request("https://slack.com/api/" + method, data=data, headers=HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=30, context=_SSL) as r:
                j = json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 429:
                time.sleep(int(e.headers.get("Retry-After", "3")) + 1)
                continue
            raise SystemExit("Slack %s HTTP %s" % (method, e.code))
        if j.get("ok"):
            return j
        if j.get("error") == "ratelimited":
            time.sleep(3)
            continue
        raise SystemExit("Slack %s failed: %s" % (method, j.get("error")))
    raise SystemExit("Slack %s ratelimited" % method)


def load_users():
    """user_id -> {name, email}"""
    users, cursor = {}, ""
    while True:
        j = api("users.list", limit=200, cursor=cursor)
        for m in j.get("members", []):
            p = m.get("profile", {}) or {}
            name = (p.get("display_name") or p.get("real_name") or m.get("name") or "").strip()
            email = (p.get("email") or "").strip().lower()
            users[m["id"]] = {"name": name, "email": email}
        cursor = (j.get("response_metadata") or {}).get("next_cursor") or ""
        if not cursor:
            break
    return users


def fetch_channel(cid, oldest):
    msgs, cursor = [], ""
    while True:
        try:
            j = api("conversations.history", channel=cid, oldest=str(oldest), limit=200, cursor=cursor)
        except SystemExit as e:
            # bot not invited / no access -> skip this channel, don't fail the whole snapshot
            import sys as _sys
            print("[slack] skip channel %s: %s" % (cid, e), file=_sys.stderr)
            return msgs
        msgs.extend(j.get("messages", []))
        cursor = (j.get("response_metadata") or {}).get("next_cursor") or ""
        if not cursor or len(msgs) > 2000:
            break
    return msgs


MENTION = re.compile(r"<@([A-Z0-9]+)>")
CHANREF = re.compile(r"<#[A-Z0-9]+\|([^>]+)>")
URLREF = re.compile(r"<(https?://[^|>]+)(\|[^>]+)?>")

# Keep only messages that look like an issue / escalation (not general chit-chat).
# Hinglish + English signals; the attendance channel also keeps leave/absence notices.
ISSUE_KW = ["issue", "problem", "error", "galat", "wrong", "mistake", "galti", "nahi ho",
            "nahi chal", "not work", "notwork", "stuck", "fail", "reject", "kharab",
            "defect", "escalat", "urgent", "asap", "immediat", "critical", "complaint",
            "pending", "delay", "missing", "incorrect", "sequenc", "quality", "compromise",
            "dhyan", "careful", "re-edit", "reedit", "rework", "redo", "dobara",
            "sahi nahi", "theek nahi", "slow", "repeat", "warning", "bohot", "bahut"]
ATT_KW = ["leave", "absent", "nahi aa", "not come", "fever", "sick", "unwell", "half day",
          "halfday", "wfh", "work from home", "chutti", "on leave", "off today", "late",
          "emergency", "resign"]


def is_issue(text, channel):
    t = (text or "").lower()
    if any(k in t for k in ISSUE_KW):
        return True
    if channel == "attendance" and any(k in t for k in ATT_KW):
        return True
    return False


# Noise to drop entirely: meeting/huddle invites & links, and bare acks/greetings.
MEETING = re.compile(r"meet\.google\.com|zoom\.us|teams\.microsoft|webex|/huddle|google meet|gmeet|has joined the (call|huddle|meeting)|started a (call|huddle|meeting)|join the (call|meeting|huddle)|calendar\.google", re.I)
ACK = re.compile(r"^(ok(ay)?|k|thanks?|thank you|thx|done|ji|nice|good|great|yes+|yup|yeah|noted|sure|welcome|good morning|good night|gm|gn|hello+|hi+|hey+|🙏|👍)[\s!.👍🙏]*$", re.I)


def clean(text, users):
    text = MENTION.sub(lambda m: "@" + (users.get(m.group(1), {}).get("name") or "user"), text or "")
    text = CHANREF.sub(lambda m: "#" + m.group(1), text)
    text = URLREF.sub(lambda m: m.group(1), text)
    text = text.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
    return " ".join(text.split())


def ist(ts):
    dt = datetime.datetime.fromtimestamp(float(ts), datetime.timezone.utc) + datetime.timedelta(hours=5, minutes=30)
    return dt.strftime("%d %b, %H:%M")


def main():
    team_url = (api("auth.test").get("url") or "").rstrip("/")   # e.g. https://spyne.slack.com
    users = load_users()
    oldest = int(time.time()) - DAYS * 86400
    acc = {}   # person_uid -> list of (ts, record)
    for cid, label in CHANNELS.items():
        for m in fetch_channel(cid, oldest):
            if m.get("type") != "message" or m.get("subtype"):
                continue
            author = m.get("user")
            txt = m.get("text") or ""
            imgs = []
            for fo in (m.get("files", []) or []):
                if str(fo.get("mimetype", "")).startswith("image/"):
                    thumb = fo.get("thumb_480") or fo.get("thumb_360") or fo.get("url_private")
                    full = fo.get("url_private") or thumb
                    if thumb:
                        imgs.append({"t": thumb, "f": full})
            if not txt.strip() and not imgs:
                continue
            if MEETING.search(txt):
                continue   # meeting/huddle invites & links -> drop
            core = re.sub(r"@\S+", "", clean(txt, users)).strip()   # text minus @mentions
            if not imgs and ACK.match(core):
                continue   # bare ack/greeting with no image -> drop
            ts = float(m["ts"])
            rec = {
                "ch": label,
                "from": (users.get(author, {}).get("name") or "?") if author else "?",
                "text": clean(txt, users),
                "imgs": imgs[:3],
                "t": ist(m["ts"]),
            }
            # Attribute only to people MENTIONED by someone else (issues/escalations raised
            # ABOUT them). A person's own messages are ignored.
            for uid in set(MENTION.findall(txt)):
                if uid and uid != author:
                    acc.setdefault(uid, []).append((ts, rec))

    out = {}
    for uid, items in acc.items():
        email = users.get(uid, {}).get("email")
        if not email:
            continue
        # de-dup same message appearing via author+mention, newest first
        seen, uniq = set(), []
        for ts, r in sorted(items, key=lambda x: x[0], reverse=True):
            key = (r["ch"], r["t"], r["text"][:40])
            if key in seen:
                continue
            seen.add(key)
            uniq.append(r)
        if not uniq:
            continue
        out[email] = {"n": len(uniq), "msgs": uniq[:PER_PERSON]}

    with open(OUT, "w") as _f:
        json.dump(out, _f, ensure_ascii=False)
    print("slack_people.json: %d people, %d channels, %d-day window (issues/escalations only)" % (len(out), len(CHANNELS), DAYS))


if __name__ == "__main__":
    main()
