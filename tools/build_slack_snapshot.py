#!/usr/bin/env python3
"""
Build tools/slack_people.json: for each person (by email), their latest Slack messages
(from them OR mentioning them) across the delivery/QC/attendance channels.

The QC dashboard build (build_qc_dashboard.py) embeds this file so each person's
drill-down can show their recent Slack activity. This script is meant to run on a
schedule (hourly snapshot); it needs Slack creds:

  SLACK_XOXC / SLACK_XOXD   (browser session tokens; falls back to the Slack MCP
                             keys SLACK_MCP_XOXC_TOKEN / SLACK_MCP_XOXD_TOKEN in
                             ~/.claude.json for local runs)
"""
import os, json, time, re, pathlib, datetime
import requests

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE / "slack_people.json"

CHANNELS = {
    "C0999H4LDA6": "delivery",
    "C0994PA0B0T": "qc",
    "C0996CFREP5": "attendance",
}
DAYS = 7          # how far back to pull
PER_PERSON = 5    # keep this many latest messages per person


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


XOXC, XOXD = creds()
SESS = requests.Session()
SESS.cookies.set("d", XOXD, domain=".slack.com")


def api(method, **params):
    params["token"] = XOXC
    for attempt in range(4):
        r = SESS.post("https://slack.com/api/" + method, data=params, timeout=30)
        j = r.json()
        if j.get("ok"):
            return j
        if j.get("error") == "ratelimited":
            time.sleep(int(r.headers.get("Retry-After", "3")) + 1)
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
        j = api("conversations.history", channel=cid, oldest=str(oldest), limit=200, cursor=cursor)
        msgs.extend(j.get("messages", []))
        cursor = (j.get("response_metadata") or {}).get("next_cursor") or ""
        if not cursor or len(msgs) > 2000:
            break
    return msgs


MENTION = re.compile(r"<@([A-Z0-9]+)>")
CHANREF = re.compile(r"<#[A-Z0-9]+\|([^>]+)>")
URLREF = re.compile(r"<(https?://[^|>]+)(\|[^>]+)?>")


def clean(text, users):
    text = MENTION.sub(lambda m: "@" + (users.get(m.group(1), {}).get("name") or "user"), text or "")
    text = CHANREF.sub(lambda m: "#" + m.group(1), text)
    text = URLREF.sub(lambda m: m.group(1), text)
    text = text.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
    return " ".join(text.split())


def ist(ts):
    dt = datetime.datetime.utcfromtimestamp(float(ts)) + datetime.timedelta(hours=5, minutes=30)
    return dt.strftime("%d %b, %H:%M")


def main():
    users = load_users()
    by_email = {u["email"]: uid for uid, u in users.items() if u["email"]}
    oldest = int(time.time()) - DAYS * 86400
    # person_uid -> list of (ts_float, record)
    acc = {}
    for cid, label in CHANNELS.items():
        for m in fetch_channel(cid, oldest):
            if m.get("type") != "message" or m.get("subtype"):
                continue
            author = m.get("user")
            txt = m.get("text") or ""
            if not txt.strip() and not m.get("files"):
                continue
            targets = set()
            if author:
                targets.add(author)
            for uid in MENTION.findall(txt):
                targets.add(uid)
            if not targets:
                continue
            rec = {
                "ch": label,
                "from": (users.get(author, {}).get("name") or "?") if author else "?",
                "text": clean(txt, users) or ("[" + str(len(m.get("files", []))) + " image(s)]" if m.get("files") else ""),
                "t": ist(m["ts"]),
                "ts": float(m["ts"]),
            }
            for uid in targets:
                acc.setdefault(uid, []).append((float(m["ts"]), rec))

    out = {}
    for uid, items in acc.items():
        email = users.get(uid, {}).get("email")
        if not email:
            continue
        items.sort(key=lambda x: x[0], reverse=True)
        msgs = [r for _, r in items[:PER_PERSON]]
        out[email] = {"n": len(items), "msgs": [{k: r[k] for k in ("ch", "from", "text", "t")} for r in msgs]}

    json.dump(out, open(OUT, "w"), ensure_ascii=False)
    print("slack_people.json: %d people, %d channels, %d-day window" % (len(out), len(CHANNELS), DAYS))


if __name__ == "__main__":
    main()
