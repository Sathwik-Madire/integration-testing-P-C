#!/usr/bin/env python3
"""Acceptance test of notify_c8_9_map.py output on a real Camunda 8 Run 8.9 (synthetic data, no customer data).

One Pega notification (e-mail channel, default Instant, users may change it) is sent for three work items to eight
recipients. Expected, as in Pega:
  user.instant (Instant)                       3 e-mails now
  ext@... (e-mail address = Pega "Email ID")  3 e-mails now (Pega applies no user preference)
  user.daily (Daily)                           0 now, 1 daily digest with the 3 items
  user.weekly (Weekly)                         0 now, 1 weekly digest with the 3 items
  user.off (Disable)                           0
  user.global (Receive notifications off, although an Instant choice exists)  0
  user.case (case type Daily, case instance C-2 Instant)  1 e-mail now (C-2), 1 daily digest with the 2 C-1 items
  user.late (Daily, opts out before the digest time)      0 (the preference is re-checked at digest time)
  nobody (operator id without an e-mail address)         0, delivery result "no e-mail address"

Steps: start SMTP stub; (re)start c8run with the test secrets; generate the processes with a digest time ~2 minutes
ahead; deploy; start three wrapper instances; redeploy the preference decision with user.late's opt-out; wait for
the digests; check every e-mail and that no incident was raised.

Usage: c8run_notify_test.py --c8run-dir <c8run 8.9> [--keep-running]     Exit codes: 0 pass | 1 fail | 3 setup
"""
import argparse
import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import c8run_runtime_test as rt  # noqa: E402

CONN_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-connector-to-camunda-c8-9", "scripts"))
JOBS_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-job-scheduler-to-camunda-c8-9", "scripts"))
QUEUE_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-queue-processor-to-camunda-c8-9", "scripts"))
ACT_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-activity-to-code", "scripts"))
SHARED_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts"))
for _d in (CONN_DIR, JOBS_DIR, QUEUE_DIR, ACT_DIR, SHARED_DIR):
    sys.path.insert(0, _d)
TOOLS = CONN_DIR
LEAD = 150  # seconds from generation to the digest time


def extract():
    def item(cls, name, summary, props=None):
        return {"key": "%s %s" % (cls, name), "class": cls, "name": name, "ruleset": "App", "summary": summary,
                "properties": props or {}}
    return {"categories": {
        "notifications": [item("RULE-NOTIFICATION", "ORG-APP-WORK-CASE NOTICEA", {
            "subject": "Item updated", "show_in_user_preference": "true", "channels": {
                "Email": {"pyEnableChannel": "true", "pyCorrespondence": "NoticeAMail", "default_frequency": "INSTANT"},
                "Gadget": {"pyEnableChannel": "true"}}})],
        "correspondence": [item("RULE-OBJ-CORR", "ORG-APP-WORK-CASE NOTICEAMAIL!EMAIL", {"stream_name": "NoticeAMail"},
                                {"pySourceStream": '<p>Item <pega:reference name=".ItemRef"/> changed.</p>'})],
        "operators": [item("DATA-ADMIN-OPERATOR-ID", op.upper(), {"name": op, "email": mail}) for op, mail in (
            ("user.instant", "user.instant@example.test"), ("user.daily", "user.daily@example.test"),
            ("user.weekly", "user.weekly@example.test"), ("user.off", "user.off@example.test"),
            ("user.global", "user.global@example.test"), ("user.case", "user.case@example.test"),
            ("user.late", "user.late@example.test"), ("nobody", None))]}}


PREFS = [{"operator": "user.daily", "notification": "NoticeA", "email": "Daily"},
         {"operator": "user.weekly", "notification": "NoticeA", "email": "Weekly"},
         {"operator": "user.off", "notification": "NoticeA", "email": "Disable"},
         {"operator": "user.global", "receive_notifications": False},
         {"operator": "user.global", "notification": "NoticeA", "email": "Instant"},
         {"operator": "user.case", "notification": "NoticeA", "case_type": "Org-App-Work-Case", "email": "Daily"},
         {"operator": "user.case", "notification": "NoticeA", "case_type": "Org-App-Work-Case", "case_id": "C-2",
          "email": "Instant"},
         {"operator": "user.late", "notification": "NoticeA", "email": "Daily"}]
RECIPIENTS = ["user.instant", "USER.DAILY", "user.weekly", "user.off", "user.global", "user.case", "user.late",
              "ext@example.test", "nobody"]
ITEMS = [("R-1", "C-1"), ("R-2", "C-1"), ("R-3", "C-2")]


def generate(work, smtp_port, due):
    with open(os.path.join(work, "extract.json"), "w") as f:
        json.dump(extract(), f)
    sup = {"email_accounts": [{"name": "Default", "address": "notify@example.test", "host": "127.0.0.1", "port": 25}],
           "notification_recipients": {"NoticeA": "=reviewers"},
           "notification_preferences": PREFS,
           "notification_digest": {
               "DAILY": {"time": due.strftime("%H:%M:%S"), "zone": "Etc/UTC", "subject": "Your daily digest"},
               "WEEKLY": {"day": due.strftime("%A"), "time": (due + dt.timedelta(seconds=20)).strftime("%H:%M:%S"),
                          "zone": "Etc/UTC", "subject": "Your weekly digest"},
               "header_html": "<p>Notifications:</p>", "item_html": "<div><b>{subject}</b> {body}</div>"}}
    with open(os.path.join(work, "sup.json"), "w") as f:
        json.dump(sup, f)
    out = os.path.join(work, "out")
    r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "notify_c8_9_map.py"), os.path.join(work, "extract.json"),
                        "--out-dir", out, "--supplement", os.path.join(work, "sup.json"), "--strict"],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError("notify_c8_9_map.py failed: " + r.stdout + r.stderr)
    files = {}
    for fn in sorted(os.listdir(out)):
        if fn.endswith((".bpmn", ".dmn")):
            txt = open(os.path.join(out, fn), encoding="utf-8").read()
            files[fn] = rt.redirect(txt, "notify", "http://127.0.0.1", smtp_port) if fn.endswith(".bpmn") else txt
    return files, out


def search(api, path, flt):
    st, res = rt.api(api, "POST", path, {"filter": flt, "page": {"limit": 200}})
    return res.get("items", []) if st == 200 else []


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--c8run-dir", help="c8run folder (stopped and started with the test secrets)")
    ap.add_argument("--api", default="http://localhost:8080")
    ap.add_argument("--keep-running", action="store_true")
    a = ap.parse_args(argv)
    smtp_port = rt.free_port()
    threading.Thread(target=rt.ThreadingTCP(("127.0.0.1", smtp_port), rt.SmtpStub).serve_forever, daemon=True).start()
    env = dict(os.environ)
    for s, v in (("EMAIL_DEFAULT_USERNAME", "test-user"), ("EMAIL_DEFAULT_PASSWORD", "test-password"),
                 ("CAMUNDA_API_URL", a.api)):
        env[s] = env["SECRET_" + s] = v
    if a.c8run_dir:
        print("restarting c8run with the test secrets ...", file=sys.stderr)
        rt.c8run(a.c8run_dir, "stop")
        rt.c8run(a.c8run_dir, "start", env=env)
    if not rt.wait_ready(a.api, timeout=600 if a.c8run_dir else 10):
        print("error: Camunda not ready at %s" % a.api, file=sys.stderr)
        return 3
    work = tempfile.mkdtemp(prefix="notify-test-")
    due = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=LEAD)).replace(microsecond=0)
    files, _ = generate(work, smtp_port, due)
    st, res = rt.deploy(a.api, sorted(files.items()))
    if st != 200:
        print("error: deployment failed: %s" % json.dumps(res)[:3000], file=sys.stderr)
        return 1
    print("deployed %s; digest due %s UTC" % (", ".join(sorted(files)), due.strftime("%H:%M:%S")), file=sys.stderr)
    keys = []
    for ref, case in ITEMS:
        st, r = rt.api(a.api, "POST", "/v2/process-instances", {
            "processDefinitionId": "PegaNotify_NOTICEA",
            "variables": {"reviewers": RECIPIENTS, "ItemRef": ref, "caseId": case}})
        if st != 200:
            print("error: start failed: %s" % r, file=sys.stderr)
            return 1
        keys.append(r["processInstanceKey"])
    end = time.time() + 120
    while time.time() < end:
        done = [i for i in search(a.api, "/v2/process-instances/search", {"processDefinitionId": "PegaNotify_NOTICEA"})
                if i.get("state") == "COMPLETED"]
        if len(done) >= len(ITEMS):
            break
        time.sleep(3)
    time.sleep(5)
    # user.late opts out after the items were queued: redeploy the preference decision
    late = [p if p["operator"] != "user.late" else dict(p, email="Disable") for p in PREFS]
    sys.path.insert(0, TOOLS)
    import notify_c8_9_dmn as nd
    st, res = rt.deploy(a.api, [("PegaNotificationPreference.dmn", nd.preference_dmn(nd.preference_rows(late)))])
    print("redeployed preferences (user.late -> Disable): %s" % st, file=sys.stderr)
    now_mails = list(rt.SMTP_LOG)
    wait = (due - dt.datetime.now(dt.timezone.utc)).total_seconds() + 80
    print("waiting %d s for the digests ..." % max(wait, 0), file=sys.stderr)
    time.sleep(max(wait, 0))
    mails = list(rt.SMTP_LOG)
    ours = ("PegaNotify_NOTICEA", "PegaSendNotification_DEFAULT", "PegaNotificationDigest_DEFAULT")
    incidents = [i for i in search(a.api, "/v2/incidents/search", {"state": "ACTIVE"})
                 if i.get("processDefinitionId") in ours]  # earlier runs on the same c8run may have left others
    digests = search(a.api, "/v2/process-instances/search", {"processDefinitionId": "PegaNotificationDigest_DEFAULT"})

    def to(addr, ms):
        return [m for m in ms if addr in m["to"]]
    fails = []

    def expect(cond, msg):
        print(("ok    " if cond else "FAIL  ") + msg)
        if not cond:
            fails.append(msg)
    imm = [m for m in now_mails if m["subject"] == "Item updated"]
    expect(len(to("user.instant@example.test", imm)) == 3, "Instant: 3 e-mails to user.instant")
    expect(len(to("ext@example.test", imm)) == 3, "Email ID recipient: 3 e-mails (no user preference)")
    expect(len(to("user.case@example.test", imm)) == 1 and "R-3" in to("user.case@example.test", imm)[0]["body"],
           "case instance override: 1 instant e-mail (R-3, case C-2)")
    for who in ("user.daily", "user.weekly", "user.off", "user.global", "user.late"):
        expect(not to(who + "@example.test", now_mails), "%s: no e-mail at send time" % who)
    dig = [m for m in mails if m["subject"] in ("Your daily digest", "Your weekly digest")]
    d = to("user.daily@example.test", dig)
    expect(len(d) == 1 and d[0]["subject"] == "Your daily digest" and all(x in d[0]["body"] for x in ("R-1", "R-2", "R-3")),
           "Daily: 1 digest with the 3 items")
    w = to("user.weekly@example.test", dig)
    expect(len(w) == 1 and w[0]["subject"] == "Your weekly digest" and all(x in w[0]["body"] for x in ("R-1", "R-2", "R-3")),
           "Weekly: 1 digest with the 3 items")
    c = to("user.case@example.test", dig)
    expect(len(c) == 1 and "R-1" in c[0]["body"] and "R-2" in c[0]["body"] and "R-3" not in c[0]["body"],
           "case type Daily: 1 digest with the 2 C-1 items")
    expect(not to("user.late@example.test", mails), "opt-out before the digest time: 0 e-mails to user.late")
    expect(not to("user.off@example.test", mails) and not to("user.global@example.test", mails),
           "Disable and Receive notifications off: 0 e-mails")
    expect(all(m["from"].strip("<>") == "notify@example.test" for m in mails), "sender: the Default account")
    expect(not incidents, "no incidents (%s)" % "; ".join(i.get("errorMessage", "")[:200] for i in incidents))
    expect(digests and all(i.get("state") == "COMPLETED" for i in digests),
           "digest instances completed (%d)" % len(digests))
    st, v = rt.api(a.api, "POST", "/v2/variables/search", {"filter": {"processInstanceKey": keys[0],
                                                                      "name": "notificationDeliveries"}})
    val = (v.get("items") or [{}])[0].get("value", "") if st == 200 else ""
    expect('no e-mail address' in val, "operator without an e-mail address: delivery result reported")
    print("e-mails: %d at send time, %d in total" % (len(now_mails), len(mails)))
    if a.c8run_dir and not a.keep_running:
        rt.c8run(a.c8run_dir, "stop")
    print("RESULT: %s" % ("PASS" if not fails else "FAIL (%d)" % len(fails)))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
