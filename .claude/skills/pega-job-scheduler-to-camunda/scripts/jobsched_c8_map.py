#!/usr/bin/env python3
"""jobsched_c8_map.py - deterministic mapping of Pega Job Scheduler rules to Camunda 8.9.

Reads the parser output (parser_integration.py -> integration-extract.json, category job_schedulers) and writes,
per Rule-Async-JobScheduler, one Camunda 8.9 process and a field-by-field mapping:

  Pega field                                   Camunda 8.9
  pyRecurrencePattern (Daily, every N days,    timer start event, timeCycle = FEEL evaluated on deployment:
    pyStartTime, pyUseTimeZone)                  R/<next run in the zone, with [zone]>/P<N>D   (jobsched_c8_schedule.py)
  pyIsEnabled = false                          none start event (never runs on a schedule); cycle kept to enable it
  pyApplicableTo "Associated node"             a timer fires once per cluster: same as one node of the node type
  pyActivityName + pyBaseClass                 service task, job type pega.activity.<Activity>, headers pegaActivity /
                                               pegaClass (the activity's steps are application logic: implement the
                                               worker; if the activity sends e-mail / calls connectors, those calls are
                                               mapped by map_connectors.py)
  pyNodeTypes, pyAccessGroupContext,           no BPMN equivalent: deployment of the worker / its credentials /
    pyAlertsConfiguration                      monitoring; listed as notes
Unsupported recurrences are reported (never guessed). Verify the generated cycles with
.claude/skills/pega-job-scheduler-to-camunda/scripts/simulate_timers_c8.py (Zeebe's own scheduling code) before relying on them.

Usage:
  jobsched_c8_map.py EXTRACT.json --out-dir DIR [--camunda 8.9] [--strict]

Outputs in DIR: jobscheduler-mapping.json, <process id>.bpmn per scheduler.
Exit codes: 0 ok | 2 bad input | 4 --strict and a scheduler is not completely mapped
Standard library only. Python 3.9+.
"""
import argparse
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python -I removes the script dir from sys.path

from jobsched_c8_bpmn import build_process  # noqa: E402
from jobsched_c8_schedule import schedule_of  # noqa: E402

SUPPORTED = ("8.9",)


def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def map_scheduler(item, cats, version):
    P = item["properties"]
    name = re.sub(r"\s#\d{8}T\d{6}\.\d{3} GMT$", "", item["name"]).split(" ")[-1]
    rule = P.get("pyRuleName") or name
    sched, fields, unresolved, unsupported = schedule_of(P)
    enabled = str(P.get("pyIsEnabled", "true")).lower() != "false"
    notes = []
    activity, klass = P.get("pyActivityName"), P.get("pyBaseClass")
    out_fields = [{"pega": f, "pega_value": v, "camunda": "timer start event (timeCycle)", "rule": r} for f, v, r in fields]
    if unsupported:
        unresolved.append(unsupported)
    if not activity:
        unresolved.append("activity (pyActivityName) not in the rule")
    out_fields.append({"pega": "pyIsEnabled", "pega_value": P.get("pyIsEnabled"),
                       "camunda": "timer start event" if enabled else "none start event",
                       "rule": "enabled -> runs on the schedule; disabled -> never runs on a schedule"})
    if not enabled and sched:
        notes.append("The Pega rule is disabled: the process has a none start event. To enable it, use the timer start "
                     "event with the cycle in schedule.cycle_expression.")
    applicable = str(P.get("pyApplicableTo") or "")
    if applicable and applicable.lower() != "associated node":
        unresolved.append("pyApplicableTo %r: a Camunda timer fires once per cluster; running on every node has no "
                          "equivalent (run one instance per node from the worker side)" % applicable)
    else:
        out_fields.append({"pega": "pyApplicableTo", "pega_value": applicable or None, "camunda": "(timer fires once)",
                           "rule": "one node of the node type == one firing per cluster"})
    job_type = "pega.activity.%s" % ident(activity or rule)
    out_fields.append({"pega": "pyActivityName / pyBaseClass", "pega_value": "%s.%s" % (klass, activity),
                       "camunda": "service task job type %s" % job_type, "rule": "the scheduler runs this activity"})
    if P.get("pyNodeTypesText") or P.get("pyNodeTypes"):
        notes.append("Pega node type %r: deploy the job worker for %s where that work should run."
                     % (P.get("pyNodeTypesText"), job_type))
    if str(P.get("pyAccessGroupContext", "")).lower() == "true":
        notes.append("Pega ran the activity in the application's access group context: give the job worker the "
                     "equivalent credentials / permissions.")
    for al in P.get("pyAlertsConfiguration") or []:
        if isinstance(al, dict) and str(al.get("pyIsEnabled")).lower() == "true":
            notes.append("Pega alert %s (%s, threshold %s ms): no BPMN equivalent; monitor the job duration in your "
                         "observability stack." % (al.get("pyID"), al.get("pyLabel"), al.get("pyThreshold")))
    calls = [a for a in cats.get("integration_activities", []) if activity and
             a["name"].split(" ")[-1].upper() == str(activity).upper()]
    for a in calls:
        notes.append("Activity %s sends e-mail / calls connectors (%d call(s)): those are mapped by map_connectors.py."
                     % (a["name"], len(a["summary"].get("calls", []))))
    notes.append("Zeebe fires an overdue timer once after a broker outage (Pega's catch-up behaviour may differ).")
    pid = "PegaJobScheduler_" + ident(rule)
    doc = ("Pega Job Scheduler %s (%s): activity %s.%s, %s. Generated by jobsched_c8_map.py."
           % (rule, item.get("ruleset"), klass, activity,
              ("%s every %d day(s) at %s %s" % (sched["kind"], sched["every_days"], sched["time"], sched["zone"])) if sched
              else "recurrence not supported"))
    bpmn = build_process(pid, "Pega job scheduler %s" % rule, doc, sched and sched["cycle_expression"], enabled,
                         job_type, {"pegaActivity": activity, "pegaClass": klass, "pegaJobScheduler": rule}, version)
    complete = not unresolved
    return {"pega": {"class": item["class"], "name": rule, "key": item["key"], "ruleset": item.get("ruleset")},
            "process_id": pid, "enabled_in_pega": enabled, "schedule": sched, "job_type": job_type,
            "complete": complete, "fields": out_fields, "unresolved": unresolved, "notes": notes}, bpmn


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("extract", help="integration-extract.json written by parser_integration.py")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--camunda", default="8.9", choices=SUPPORTED)
    ap.add_argument("--strict", action="store_true")
    a = ap.parse_args(argv)
    try:
        with open(a.extract, encoding="utf-8") as f:
            cats = json.load(f)["categories"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("error: cannot read %s as parser_integration.py output: %s" % (a.extract, e), file=sys.stderr)
        return 2
    os.makedirs(a.out_dir, exist_ok=True)
    items = []
    for it in sorted(cats.get("job_schedulers", []), key=lambda x: x["key"]):
        m, bpmn = map_scheduler(it, cats, a.camunda)
        with open(os.path.join(a.out_dir, m["process_id"] + ".bpmn"), "w", encoding="utf-8") as f:
            f.write(bpmn)
        m["bpmn_file"] = m["process_id"] + ".bpmn"
        items.append(m)
    out = {"schema": "pega-c8-jobscheduler-mapping/1", "camunda_version": a.camunda,
           "summary": {"schedulers": len(items), "complete": sum(1 for i in items if i["complete"])}, "items": items}
    with open(os.path.join(a.out_dir, "jobscheduler-mapping.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2, ensure_ascii=False)
    print("mapped %d job scheduler(s) for Camunda %s; complete %d/%d" % (len(items), a.camunda, out["summary"]["complete"],
                                                                        len(items)), file=sys.stderr)
    for it in items:
        for u in it["unresolved"]:
            print("unresolved: %s: %s" % (it["pega"]["name"], u), file=sys.stderr)
    return 4 if a.strict and out["summary"]["complete"] < len(items) else 0


if __name__ == "__main__":
    sys.exit(main())
