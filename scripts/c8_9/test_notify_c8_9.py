#!/usr/bin/env python3
"""Unit tests of tools/c8_9_tools/notify_c8_9_*.py (Pega notification e-mail channel -> Camunda 8.9), synthetic data only.

Covers: preference rows (precedence order, validation), digest schedule validation, the FEEL of the digest body,
the mapping of a notification with and without supplements (what is unresolved and why), the sender lookup, a
supplied body replacing an empty archive body, DMN / BPMN well-formedness and, with --validate, Zeebe 8.9 model +
FEEL validation of the generated BPMN (scripts/validate_bpmn_camunda.py, needs Java).
The behaviour on a real engine is covered by c8run_notify_test.py.

Usage: test_notify_c8_9.py [--validate]          Exit codes: 0 pass | 1 failure
"""
import json
import os
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
CONN_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-connector-to-camunda-c8-9", "scripts"))
JOBS_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-job-scheduler-to-camunda-c8-9", "scripts"))
QUEUE_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-queue-processor-to-camunda-c8-9", "scripts"))
ACT_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "c8_9", "pega-activity-to-code", "scripts"))
SHARED_DIR = os.path.normpath(os.path.join(HERE, "..", "..", "skills", "shared", "pega-to-camunda-integration-migration", "scripts"))
for _d in (CONN_DIR, JOBS_DIR, QUEUE_DIR, ACT_DIR, SHARED_DIR):
    sys.path.insert(0, _d)
TOOLS = CONN_DIR
sys.path.insert(0, TOOLS)

import map_connectors as mc  # noqa: E402
import notify_c8_9_bpmn as nb  # noqa: E402
import notify_c8_9_dmn as nd  # noqa: E402
import notify_c8_9_map as nm  # noqa: E402

CATALOG = json.load(open(os.path.join(TOOLS, "c8_9-connector-catalog.json"), encoding="utf-8"))


def item(cls, name, summary, props=None):
    return {"key": "%s %s" % (cls, name), "class": cls, "name": name, "ruleset": "App", "summary": summary,
            "properties": props or {}}


def cats(default="INSTANT", can_change="true", body='<p>Item <pega:reference name=".ItemRef"/></p>'):
    return {"notifications": [item("RULE-NOTIFICATION", "ORG-APP-WORK-X NOTE1", {
        "subject": "Hello", "show_in_user_preference": can_change, "channels": {
            "Email": {"pyEnableChannel": "true", "pyCorrespondence": "Note1Mail", "default_frequency": default,
                      "pySubject": "OtherSubject"},
            "MobilePush": {"pyEnableChannel": "true"}}}),
        item("RULE-NOTIFICATION", "ORG-APP-WORK-X QUIET", {"channels": {"Email": {"pyEnableChannel": "false"}}})],
        "correspondence": [item("RULE-OBJ-CORR", "ORG-APP-WORK-X NOTE1MAIL!EMAIL", {"stream_name": "Note1Mail"},
                                {"pySourceStream": body})],
        "operators": [item("DATA-ADMIN-OPERATOR-ID", "OP1", {"email": "op1@example.test"}),
                      item("DATA-ADMIN-OPERATOR-ID", "OP2", {})]}


def extras(**kw):
    e = {"notification_recipients": {}, "operators": {}, "sources": []}
    e.update(kw)
    return e


def test_rows():
    rows = nd.preference_rows([
        {"operator": "a", "notification": "N", "email": "Daily"},
        {"operator": "a", "notification": "N", "case_type": "T", "email": "weekly"},
        {"operator": "a", "notification": "N", "case_id": "C-1", "email": "Never"},
        {"operator": "b", "receive_notifications": False},
        {"operator": "c", "receive_notifications": True}])
    assert [(r[0], r[4], r[5]) for r in rows] == [("b", "DISABLE", "global"), ("a", "DISABLE", "user"),
                                                  ("a", "WEEKLY", "user"), ("a", "DAILY", "user")], rows
    for bad in ({"notification": "N", "email": "Daily"}, {"operator": "a", "notification": "N", "email": "Hourly"},
                {"operator": "a", "email": "Daily"}):
        try:
            nd.preference_rows([bad])
            raise AssertionError("accepted %r" % bad)
        except ValueError:
            pass
    dmn = ET.fromstring(nd.preference_dmn(rows).split("\n", 1)[1])
    rules = dmn.findall(".//{%s}rule" % nd.DMN_NS)
    assert len(rules) == len(rows) + 1
    assert [e.text for e in rules[-1].findall("{%s}outputEntry/{%s}text" % (nd.DMN_NS, nd.DMN_NS))] == ["null", "null"]
    assert '"A"' in nd.preference_dmn(rows)  # operator ids compared upper-cased
    em = nd.operator_email_dmn({"OP1": "x@example.test", "OP2": None})
    assert em.count("<rule ") == 2 and '"x@example.test"' in em


def test_digest_config():
    sched, lay = nm.check_digest({"DAILY": {"time": "07:30:00", "zone": "Europe/Berlin", "subject": "Daily"},
                                  "weekly": {"day": "monday", "time": "08:00:00", "zone": "Etc/UTC"},
                                  "item_html": "<li>{subject}: {body}</li>"})
    assert sched["WEEKLY"]["day"] == "Monday" and lay["DAILY"]["subject"] == "Daily" and lay["WEEKLY"]["subject"] is None
    for bad in ({"DAILY": {"time": "7:30", "zone": "Etc/UTC"}}, {"DAILY": {"time": "07:30:00", "zone": "x y"}},
                {"WEEKLY": {"day": "Someday", "time": "07:30:00", "zone": "Etc/UTC"}}):
        try:
            nm.check_digest(bad)
            raise AssertionError("accepted %r" % bad)
        except ValueError:
            pass
    ex = nb.digest_expressions(sched, lay)
    assert 'day of week(item) = "Monday"' in ex["due"] and 'time("07:30:00@Europe/Berlin")' in ex["due"]
    assert ex["body"] == ('="" + string join(for x in toSend return "<li>" + (if x.subject = null then "" else '
                          'string(x.subject)) + ": " + (if x.htmlBody = null then "" else string(x.htmlBody)) + '
                          '"</li>", "") + ""'), ex["body"]
    assert ex["subject"] == '=if digestFrequency = "WEEKLY" then null else "Daily"'
    assert nb.digest_expressions({}, {"ITEM": {}})["due"].endswith("then null else if digestFrequency = \"DAILY\" "
                                                                   "then null else null")


def unresolved(it):
    return " | ".join(it["unresolved"])


def test_mapping():
    items, out = nm.map_notifications(cats(), CATALOG, extras())
    assert [i["name"] for i in items] == ["NOTE1"]  # e-mail channel disabled -> not mapped
    it = items[0]
    u = unresolved(it)
    for x in ("sender:", "recipients:", "saved e-mail preferences", "DAILY digest:", "WEEKLY digest layout"):
        assert x in u, (x, u)
    assert not it["complete"]
    inp = {i[0]: i[1] for i in it["call_inputs"]} if isinstance(it["call_inputs"][0], tuple) else \
        {i["target"]: i["source"] for i in it["call_inputs"]}
    assert inp["recipients"] == "=note1Recipients" and inp["defaultFrequency"] == '="INSTANT"'
    assert inp["userCanChange"] == "=true" and inp["caseType"] == '="ORG-APP-WORK-X"' and inp["subject"] == '="Hello"'
    assert "ItemRef" in inp["htmlBody"]
    assert any("OtherSubject" in n for n in it["notes"]) and any("MobilePush" in n for n in it["notes"])
    assert sorted(out) == ["PegaNotificationDigest_DEFAULT.bpmn", "PegaNotificationPreference.dmn",
                           "PegaNotify_NOTE1.bpmn", "PegaOperatorEmail.dmn", "PegaSendNotification_DEFAULT.bpmn"]
    assert '"OP1"' in out["PegaOperatorEmail.dmn"] and '"OP2"' not in out["PegaOperatorEmail.dmn"]
    for fn, xml in out.items():
        ET.fromstring(xml.split("\n", 1)[1])

    # users cannot change it, default Instant: no digest needed; the global switch still needs the preferences
    items, _ = nm.map_notifications(cats(can_change="false"), CATALOG, extras())
    u = unresolved(items[0])
    assert "digest" not in u and "Receive notifications switch)" in u, u
    # complete with every supplement
    c = cats(default="DAILY")
    c["email_accounts"] = [item("DATA-EMAILACCOUNT", "ORG-APP-WORK!NOTIFY", {
        "account_name": "Org-App-Work", "address": "app@example.test",
        "send": {"protocol": "smtp", "host": "smtp.example.test", "port": "587"}})]
    full = extras(notification_recipients={"NOTE1": ("=[\"op1\"]", "s.json")},
                  notification_preferences=([{"operator": "op1", "notification": "Note1", "email": "Weekly"}], "s.json"),
                  notification_digest=({"DAILY": {"time": "07:00:00", "zone": "Etc/UTC", "subject": "D"},
                                        "WEEKLY": {"day": "Friday", "time": "07:00:00", "zone": "Etc/UTC",
                                                   "subject": "W"}}, "s.json"))
    items, out = nm.map_notifications(c, CATALOG, full)
    it = items[0]
    assert it["complete"], it["unresolved"]
    assert it["account"] == "ORG_APP_WORK" and "PegaSendNotification_ORG_APP_WORK.bpmn" in out
    assert any("standard sender lookup chose account 'Org-App-Work'" in n for n in it["notes"])
    assert "EMAIL_ORG_APP_WORK_PASSWORD" in it["secrets"] and "CAMUNDA_API_URL" in it["secrets"]
    send = out["PegaSendNotification_ORG_APP_WORK.bpmn"]
    assert "smtp.example.test" in send and "PegaNotificationQueued_ORG_APP_WORK" in send
    assert 'calledDecision decisionId="PegaNotificationPreference"' in send and 'isSequential="true"' in send
    dg = out["PegaNotificationDigest_ORG_APP_WORK.bpmn"]
    assert 'isInterrupting="false"' in dg and 'correlationKey="=digestKey"' in dg and "=digestDue" in dg
    # weekly needed only because op1 chose Weekly; with no Weekly row and default Daily only Daily is required
    full2 = dict(full, notification_preferences=([], "s.json"),
                 notification_digest=({"DAILY": {"time": "07:00:00", "zone": "Etc/UTC", "subject": "D"}}, "s.json"))
    assert nm.map_notifications(c, CATALOG, full2)[0][0]["complete"]
    # basic auth for the Orchestration Cluster REST API
    items, out = nm.map_notifications(c, CATALOG, full, api_auth="basic")
    assert "CAMUNDA_API_PASSWORD" in items[0]["secrets"]
    assert "{{secrets.CAMUNDA_API_PASSWORD}}" in out["PegaSendNotification_ORG_APP_WORK.bpmn"]


def test_empty_body_supplement():
    c = cats(body="")
    items, _ = nm.map_notifications(c, CATALOG, extras())
    assert "empty body in the archive" in unresolved(items[0])
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "sup.json")
        json.dump({"correspondence": [{"name": "Note1Mail", "body": "<p>From supplement</p>"}],
                   "email_accounts": [{"name": "Default", "address": "d@example.test", "host": "h", "port": 25}]},
                  open(p, "w"))
        merged, notes = mc.merge_supplements(c, [mc.load_supplement(p)])
        assert any("empty body; supplement used" in n for n in notes), notes
        items, out = nm.map_notifications(merged, CATALOG, nm.read_extras([p]))
        u = unresolved(items[0])
        assert "empty body" not in u and "sender:" not in u, u
        assert "From supplement" in {i["target"]: i["source"] for i in items[0]["call_inputs"]}["htmlBody"]
        assert any("supplement sup.json" in n for n in items[0]["notes"])
    # a non-empty archive body still wins
    merged, notes = mc.merge_supplements(cats(), [{"correspondence": [dict(item(
        "RULE-OBJ-CORR", "X NOTE1MAIL!EMAIL", {"stream_name": "Note1Mail"}, {"pySourceStream": "s"}), supplement="s")]}])
    assert notes == ["correspondence X NOTE1MAIL!EMAIL (already in the archive)"], notes


def test_cli():
    with tempfile.TemporaryDirectory() as d:
        ex = os.path.join(d, "extract.json")
        json.dump({"categories": cats()}, open(ex, "w"))
        r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "notify_c8_9_map.py"), ex, "--out-dir", d, "--strict"],
                           capture_output=True, text=True)
        assert r.returncode == 3 and "unresolved: NOTE1: recipients" in r.stderr, (r.returncode, r.stderr)
        m = json.load(open(os.path.join(d, "notification-mapping.json")))
        assert m["camunda"] == "8.9" and len(m["files"]) == 5
        bad = os.path.join(d, "bad.json")
        json.dump({"notification_preferences": [{"operator": "x", "notification": "N", "email": "Hourly"}]}, open(bad, "w"))
        r = subprocess.run([sys.executable, "-I", os.path.join(TOOLS, "notify_c8_9_map.py"), ex, "--out-dir", d,
                            "--supplement", bad], capture_output=True, text=True)
        assert r.returncode == 2 and "must be one of" in r.stderr, r.stderr
        return d


def validate():
    with tempfile.TemporaryDirectory() as d:
        c = cats(default="DAILY")
        items, out = nm.map_notifications(c, CATALOG, extras(notification_digest=(
            {"DAILY": {"time": "07:00:00", "zone": "Etc/UTC", "subject": "D"},
             "WEEKLY": {"day": "Friday", "time": "07:00:00", "zone": "Etc/UTC", "subject": "W"}}, "s")))
        files = []
        for fn, xml in out.items():
            if fn.endswith(".bpmn"):
                files.append(os.path.join(d, fn))
                open(files[-1], "w", encoding="utf-8").write(xml)
        r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "validate_bpmn_camunda.py"), "--camunda", "8.9"]
                           + files, capture_output=True, text=True)
        assert r.returncode == 0 and " errors=0" in r.stdout and "errors=1" not in r.stdout, r.stdout + r.stderr
        print(r.stdout.strip().splitlines()[0])


def main():
    test_rows()
    test_digest_config()
    test_mapping()
    test_empty_body_supplement()
    test_cli()
    if "--validate" in sys.argv:
        validate()
    print("notification (Camunda 8.9) tests passed")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except AssertionError as e:
        print("FAILED: %s" % e, file=sys.stderr)
        raise
