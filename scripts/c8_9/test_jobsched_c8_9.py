#!/usr/bin/env python3
"""Tests for the Pega Job Scheduler -> Camunda 8.9 mapping (tools/c8_9_tools/jobsched_c8_9_*.py). Synthetic rules only.

  --simulate  also run simulate_timers_c8_9.py (Zeebe's own scheduling code, Java 17+): a daylight-saving zone at a
              safe time must pass for every deployment moment, and a time inside a daylight-saving gap must be
              reported as a mismatch (proves the check catches drift).

Usage: test_jobsched_c8_9.py [--simulate]          Exit codes: 0 pass | 1 failure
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
TOOLS = JOBS_DIR
sys.path.insert(0, TOOLS)

import jobsched_c8_9_map as jm  # noqa: E402
import jobsched_c8_9_schedule as js  # noqa: E402

BPMN = "{http://www.omg.org/spec/BPMN/20100524/MODEL}"
ZEEBE = "{http://camunda.org/schema/zeebe/1.0}"


def rule(name, mode="Daily", freq="Daily-EveryNDays", every="1", start="091500", zone="Europe/Berlin", enabled="true",
         applicable="Associated node", activity="RunJob", extra=None):
    rp = {"pyDayFrequency": freq, "pyDailyInterval": every, "pyStartTime": start, "pyUseTimeZone": zone,
          "pxObjClass": "Embed-Data-Event-Schedule-Pattern"}
    P = {"pyRuleName": name, "pyMode": mode, "pyRecurringFrequency": mode, "pyRecurrencePattern": rp,
         "pyIsEnabled": enabled, "pyApplicableTo": applicable, "pyActivityName": activity, "pyBaseClass": "Org-App-Work",
         "pyNodeTypesText": "BackgroundProcessing", "pyAccessGroupContext": "true",
         "pyAlertsConfiguration": [{"pyID": "PEGA0118", "pyLabel": "Long running", "pyIsEnabled": "true", "pyThreshold": "10000"}]}
    P.update(extra or {})
    return {"key": "RULE-ASYNC-JOBSCHEDULER %s #20260101T000000.000 GMT" % name.upper(), "class": "RULE-ASYNC-JOBSCHEDULER",
            "name": "%s #20260101T000000.000 GMT" % name.upper(), "ruleset": "App", "summary": {}, "properties": P}


def cats():
    return {"job_schedulers": [
        rule("DailyBerlin"),
        rule("Every3Days", every="3"),
        rule("WeeklyJob", mode="Weekly", freq=""),
        rule("Disabled", enabled="false", start="235959", zone="Asia/Tokyo"),
        rule("NoZone", zone=""),
        rule("BadTime", start="25xx00"),
        rule("AllNodes", applicable="All associated nodes"),
        rule("NoActivity", activity=None),
        rule("Mailer", activity="SendDigest"),
    ], "integration_activities": [
        {"name": "ORG-APP-WORK SENDDIGEST", "summary": {"calls": [{"kind": "email"}]}}]}


def test_schedule_helpers():
    assert js.parse_time("063000") == (6, 30, 0) and js.parse_time("240000") is None and js.parse_time("6300") is None
    e = js.feel_daily_cycle("Asia/Tokyo", (23, 59, 59), 2)
    assert e.startswith('={z: "Asia/Tokyo", t: time("23:59:59@Asia/Tokyo")') and e.endswith('/P2D"}.cycle'), e


def test_mapping():
    c = cats()
    items = {}
    for r in c["job_schedulers"]:
        m, bpmn = jm.map_scheduler(r, c, "8.9")
        items[m["pega"]["name"]] = (m, bpmn)
    m, bpmn = items["DailyBerlin"]
    assert m["complete"] and m["schedule"]["time"] == "09:15:00" and m["schedule"]["zone"] == "Europe/Berlin"
    assert m["job_type"] == "pega.activity.RunJob" and m["process_id"] == "PegaJobScheduler_DailyBerlin"
    root = ET.fromstring(bpmn.split("\n", 1)[1])
    tc = root.find(".//%stimeCycle" % BPMN)
    assert tc is not None and tc.text == m["schedule"]["cycle_expression"]
    td = root.find(".//%staskDefinition" % ZEEBE)
    assert td.get("type") == "pega.activity.RunJob"
    hdr = {h.get("key"): h.get("value") for h in root.iter("%sheader" % ZEEBE)}
    assert hdr == {"pegaActivity": "RunJob", "pegaClass": "Org-App-Work", "pegaJobScheduler": "DailyBerlin"}
    notes = " | ".join(m["notes"])
    assert "BackgroundProcessing" in notes and "access group" in notes and "PEGA0118" in notes and "overdue" in notes
    m3 = items["Every3Days"][0]
    assert not m3["complete"] and m3["schedule"]["every_days"] == 3 and "first run date" in m3["unresolved"][0]
    assert m3["schedule"]["cycle_expression"].endswith('/P3D"}.cycle')
    mw = items["WeeklyJob"][0]
    assert mw["schedule"] is None and not mw["complete"] and "not supported yet" in mw["unresolved"][0]
    assert ET.fromstring(items["WeeklyJob"][1].split("\n", 1)[1]).find(".//%stimeCycle" % BPMN) is None
    md, bd = items["Disabled"]
    assert md["complete"] and not md["enabled_in_pega"] and md["schedule"]["time"] == "23:59:59"
    assert ET.fromstring(bd.split("\n", 1)[1]).find(".//%stimerEventDefinition" % BPMN) is None  # none start event
    assert any("disabled" in n for n in md["notes"])
    assert "not an IANA zone id" in items["NoZone"][0]["unresolved"][0]
    assert "not HHMMSS" in items["BadTime"][0]["unresolved"][0]
    assert "running on every node has no equivalent" in " ".join(items["AllNodes"][0]["unresolved"])
    assert "activity (pyActivityName) not in the rule" in items["NoActivity"][0]["unresolved"]
    assert any("map_connectors.py" in n for n in items["Mailer"][0]["notes"])


def test_cli():
    with tempfile.TemporaryDirectory() as d:
        ex = os.path.join(d, "extract.json")
        json.dump({"categories": cats()}, open(ex, "w", encoding="utf-8"))
        cli = [sys.executable, "-I", os.path.join(TOOLS, "jobsched_c8_9_map.py"), ex]
        outs = []
        for k in (1, 2):
            o = os.path.join(d, "o%d" % k)
            r = subprocess.run(cli + ["--out-dir", o], capture_output=True, text=True)
            assert r.returncode == 0, r.stderr
            outs.append(sorted((f, open(os.path.join(o, f), encoding="utf-8").read()) for f in os.listdir(o)))
        assert outs[0] == outs[1], "not deterministic"
        files = [f for f, _ in outs[0]]
        assert "jobscheduler-mapping.json" in files and "PegaJobScheduler_DailyBerlin.bpmn" in files and len(files) == 10
        assert subprocess.run(cli + ["--out-dir", d, "--strict"], capture_output=True).returncode == 4
        assert subprocess.run(cli + ["--out-dir", d, "--camunda", "8.10"], capture_output=True).returncode == 2
        bad = os.path.join(d, "bad.json")
        open(bad, "w").write("{}")
        assert subprocess.run(cli[:3] + [bad, "--out-dir", d], capture_output=True).returncode == 2
        return os.path.join(d, "o1")


def test_simulation():
    """Zeebe's own code: a DST zone at a safe time passes; a time inside the New York spring-forward gap is caught."""
    with tempfile.TemporaryDirectory() as d:
        good = {"items": [{"pega": {"name": "Berlin0915"}, "unresolved": [], "schedule": {
            "kind": "daily", "every_days": 1, "time": "09:15:00", "zone": "Europe/Berlin",
            "cycle_expression": js.feel_daily_cycle("Europe/Berlin", (9, 15, 0), 1)}},
            {"pega": {"name": "Tokyo2359every2"}, "unresolved": [], "schedule": {
                "kind": "daily", "every_days": 2, "time": "23:59:59", "zone": "Asia/Tokyo",
                "cycle_expression": js.feel_daily_cycle("Asia/Tokyo", (23, 59, 59), 2)}}]}
        gap = {"items": [{"pega": {"name": "NewYork0230"}, "unresolved": [], "schedule": {
            "kind": "daily", "every_days": 1, "time": "02:30:00", "zone": "America/New_York",
            "cycle_expression": js.feel_daily_cycle("America/New_York", (2, 30, 0), 1)}}]}
        sim = [sys.executable, "-I", os.path.join(HERE, "simulate_timers_c8_9.py")]
        for name, data, want in (("good", good, 0), ("gap", gap, 1)):
            p = os.path.join(d, name + ".json")
            json.dump(data, open(p, "w", encoding="utf-8"))
            r = subprocess.run(sim + [p, "--count", "800"], capture_output=True, text=True, timeout=1800)
            print(r.stdout.strip().splitlines()[-1])
            assert r.returncode == want, (name, r.stdout[-1500:], r.stderr[-800:])
            if name == "gap":
                assert "MISMATCH" in r.stdout and "03:30" in r.stdout


def main(argv):
    test_schedule_helpers()
    test_mapping()
    test_cli()
    if "--simulate" in argv:
        test_simulation()
    print("job scheduler (Camunda 8.9) tests passed%s" % (" incl. Zeebe simulation" if "--simulate" in argv else ""))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except AssertionError as e:
        import traceback
        traceback.print_exc()
        print("FAILED: %s" % e, file=sys.stderr)
        sys.exit(1)
