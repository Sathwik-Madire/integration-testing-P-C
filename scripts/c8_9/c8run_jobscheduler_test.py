#!/usr/bin/env python3
"""Run converted Pega job schedulers (jobsched_c8_9_map.py) on a real Camunda 8 Run 8.9 and check they fire as Pega would.

  1. deploys every process of the given jobscheduler-mapping.json files (Orchestration Cluster REST API);
  2. adds a synthetic ENABLED scheduler made by the same mapper (zone UTC, daily at <now + lead> seconds), so a
     firing can be observed within minutes;
  3. checks on the engine: nothing fires on deployment; the synthetic scheduler fires exactly once, not before
     its scheduled second; the instance waits at the activity task with job type pega.activity.<Activity>;
     schedulers disabled in Pega (none start event) never fire.
Long-run behaviour (every day at the right local time, daylight saving) is verified by simulate_timers_c8_9.py.

Usage:
  c8run_jobscheduler_test.py [--mapping DIR/jobscheduler-mapping.json ...] [--c8run-dir PATH] [--api URL]
                             [--lead 150] [--keep-running]
Exit codes: 0 pass | 1 a check failed | 2 bad arguments | 3 c8run did not start
"""
import argparse
import datetime as dt
import json
import os
import sys
import time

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
sys.path.insert(0, HERE)
import c8run_runtime_test as rt  # noqa: E402  (REST helpers, c8run start/stop)
import jobsched_c8_9_map as jm  # noqa: E402


def instances(api, pid):
    st, res = rt.api(api, "POST", "/v2/process-instances/search", {"filter": {"processDefinitionId": pid}, "page": {"limit": 50}})
    return res.get("items", []) if st == 200 else []


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--mapping", action="append", default=[])
    ap.add_argument("--c8run-dir")
    ap.add_argument("--api", default="http://localhost:8080")
    ap.add_argument("--lead", type=int, default=150, help="seconds from now to the synthetic scheduler's run time")
    ap.add_argument("--keep-running", action="store_true")
    a = ap.parse_args(argv)
    files, disabled, problems = [], [], []
    for m in a.mapping:
        if not os.path.isfile(m):
            print("error: not a file: %s" % m, file=sys.stderr)
            return 2
        data = json.load(open(m, encoding="utf-8"))
        for it in data["items"]:
            files.append((it["bpmn_file"], open(os.path.join(os.path.dirname(m), it["bpmn_file"]), encoding="utf-8").read()))
            if not it["enabled_in_pega"] or not it["schedule"]:
                disabled.append(it["process_id"])
    if a.c8run_dir:
        rt.c8run(a.c8run_dir, "stop")
        rt.c8run(a.c8run_dir, "start", env=dict(os.environ))
        if not rt.wait_ready(a.api):
            print("error: c8run did not become ready", file=sys.stderr)
            return 3
    elif not rt.wait_ready(a.api, timeout=10):
        print("error: no Camunda at %s" % a.api, file=sys.stderr)
        return 3

    due = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=a.lead)).replace(microsecond=0)
    name = "LiveFire%s" % due.strftime("%H%M%S")
    synthetic = {"key": "RULE-ASYNC-JOBSCHEDULER %s" % name.upper(), "class": "RULE-ASYNC-JOBSCHEDULER", "name": name.upper(),
                 "ruleset": "Test", "summary": {}, "properties": {
                     "pyRuleName": name, "pyMode": "Daily", "pyIsEnabled": "true", "pyApplicableTo": "Associated node",
                     "pyActivityName": "LiveFireActivity", "pyBaseClass": "Test-Work",
                     "pyRecurrencePattern": {"pyDayFrequency": "Daily-EveryNDays", "pyDailyInterval": "1",
                                             "pyStartTime": due.strftime("%H%M%S"), "pyUseTimeZone": "UTC"}}}
    sm, sbpmn = jm.map_scheduler(synthetic, {}, "8.9")
    files.append((sm["process_id"] + ".bpmn", sbpmn))
    st, dep = rt.deploy(a.api, files)
    if st != 200:
        print("DEPLOYMENT FAILED (%s): %s" % (st, json.dumps(dep)[:2000]))
        return 1
    deployed_at = dt.datetime.now(dt.timezone.utc)
    print("deployed %d scheduler process(es); synthetic %s due %s (in %ds)" % (len(files), sm["process_id"], due.isoformat(),
                                                                                  int((due - deployed_at).total_seconds())))
    time.sleep(20)
    early = instances(a.api, sm["process_id"])
    print("after 20 s: synthetic instances = %d (expected 0: no firing on deployment)" % len(early))
    if early:
        problems.append("synthetic scheduler fired on deployment")
    end = due + dt.timedelta(seconds=120)
    fired = []
    while dt.datetime.now(dt.timezone.utc) < end and not fired:
        time.sleep(5)
        fired = instances(a.api, sm["process_id"])
    time.sleep(10)
    fired = instances(a.api, sm["process_id"])
    if len(fired) != 1:
        problems.append("synthetic scheduler fired %d time(s), expected exactly 1" % len(fired))
    else:
        start = dt.datetime.fromisoformat(fired[0]["startDate"].replace("Z", "+00:00"))
        print("synthetic fired once: instance %s started %s (due %s, %+.1f s)" % (
            fired[0]["processInstanceKey"], start.isoformat(), due.isoformat(), (start - due).total_seconds()))
        if start < due:
            problems.append("fired before its due time")
        st, jobs = rt.api(a.api, "POST", "/v2/jobs/search", {"filter": {"processInstanceKey": fired[0]["processInstanceKey"]}})
        types = [j.get("type") for j in jobs.get("items", [])] if st == 200 else []
        print("waiting job(s): %s" % types)
        if sm["job_type"] not in types:
            problems.append("no %s job waiting (found %s)" % (sm["job_type"], types))
    for pid in disabled:
        n = len(instances(a.api, pid))
        print("%s (disabled in Pega / no schedule): instances = %d (expected 0)" % (pid, n))
        if n:
            problems.append("%s fired although it is disabled" % pid)
    if a.c8run_dir and not a.keep_running:
        rt.c8run(a.c8run_dir, "stop")
    for p in problems:
        print("PROBLEM: " + p)
    print("RESULT: %s" % ("PASS" if not problems else "FAIL"))
    return 0 if not problems else 1


if __name__ == "__main__":
    sys.exit(main())
