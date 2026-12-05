#!/usr/bin/env python3
"""Verify converted Pega job schedulers against Zeebe's own scheduling code (Camunda 8.9).

For every scheduler in a jobscheduler-mapping.json (jobsched_c8_map.py) that has a schedule, builds a probe process
with its timer start event (also for rules disabled in Pega), and runs ZeebeTimerSimulator.java - Zeebe's
RepeatingInterval/Interval classes and the Camunda FEEL engine with a fixed clock, mirroring the engine's
deploy-time evaluation and rescheduling - from several deployment moments. Checks, per deployment moment:
  * every occurrence is at the rule's local time (HH:MM:SS) in the rule's zone;
  * consecutive occurrences are exactly every_days calendar days apart (local dates);
  * the first occurrence is after the deployment moment and is the first matching local time (no firing on deploy).
A time inside a daylight-saving gap of the zone fails these checks (Zeebe keeps the moved time): such a rule is
reported, not passed.

Usage:
  simulate_timers_c8.py jobscheduler-mapping.json [--deploy-at ISO ...] [--count 800] [--camunda 8.9]
Default deployment moments: now, and around 2026/2027 daylight-saving changes and year ends.
Needs Java 17+; jars as validate_bpmn_camunda.py (downloaded once, SHA-1 checked).
Exit codes: 0 all checks passed | 1 a check failed | 2 bad arguments | 3 Java missing / download failed
"""
import argparse
import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, str(_SKILLS / "camunda-bpmn" / "scripts"))
import validate_bpmn_camunda as vb  # noqa: E402  (jar set, cache and Java check per Camunda version)

SIMULATOR = os.path.join(HERE, "ZeebeTimerSimulator.java")
DEFAULT_MOMENTS = ["2026-03-07T12:00:00Z", "2026-03-28T22:00:00Z", "2026-10-24T22:00:00Z", "2026-10-31T12:00:00Z",
                   "2026-12-31T23:59:30Z", "2027-02-28T18:00:00Z", "2027-03-13T12:00:00Z"]
PROBE = """<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="Definitions_Probe" targetNamespace="t">
  <bpmn:process id="Probe" isExecutable="true">
    <bpmn:startEvent id="{sid}"><bpmn:timerEventDefinition><bpmn:timeCycle>{expr}</bpmn:timeCycle></bpmn:timerEventDefinition></bpmn:startEvent>
  </bpmn:process>
</bpmn:definitions>
"""


def esc(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def local(s):
    """'2026-03-08T06:30' / '2026-03-08T06:30:15' -> datetime (naive local)."""
    return dt.datetime.fromisoformat(s)


def check(sched, deploy_at, occ):
    """List of problems (empty = equivalent) for one deployment moment."""
    problems = []
    want = dt.time.fromisoformat(sched["time"])
    deploy = dt.datetime.fromisoformat(deploy_at.replace("Z", "+00:00"))
    first = dt.datetime.fromisoformat(occ[0]["instant"].replace("Z", "+00:00"))
    if first <= deploy:
        problems.append("first run %s is not after the deployment moment %s" % (occ[0]["instant"], deploy_at))
    if first - deploy > dt.timedelta(days=sched["every_days"], hours=1):
        problems.append("first run %s is more than one period after the deployment moment" % occ[0]["instant"])
    for o in occ:
        if local(o["local"]).time() != want:
            problems.append("run at %s (local %s) is not at %s" % (o["instant"], o["local"], sched["time"]))
            break
    for a, b in zip(occ, occ[1:]):
        gap = (local(b["local"]).date() - local(a["local"]).date()).days
        if gap != sched["every_days"]:
            problems.append("runs %s -> %s are %d day(s) apart, not %d" % (a["local"], b["local"], gap, sched["every_days"]))
            break
    return problems


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mapping")
    ap.add_argument("--deploy-at", action="append", help="deployment moment, ISO instant (repeatable)")
    ap.add_argument("--count", type=int, default=800)
    ap.add_argument("--camunda", default="8.9", choices=sorted(vb.VERSIONS))
    a = ap.parse_args(argv)
    if not os.path.isfile(a.mapping):
        print("error: not a file: %s" % a.mapping, file=sys.stderr)
        return 2
    java, err = vb.java_ok()
    if not java:
        print("error: " + err, file=sys.stderr)
        return 3
    lib = vb.default_lib_dir(a.camunda)
    try:
        vb.ensure_jars(a.camunda, lib)
    except RuntimeError as e:
        print("error: %s" % e, file=sys.stderr)
        return 3
    cp = os.pathsep.join(os.path.join(lib, "%s-%s.jar" % (art, ver)) for _, art, ver in vb.COMMON + vb.VERSIONS[a.camunda])
    moments = a.deploy_at or ([dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")]
                              + DEFAULT_MOMENTS)
    mapping = json.load(open(a.mapping, encoding="utf-8"))
    ok_all, checked = True, 0
    with tempfile.TemporaryDirectory() as d:
        for it in mapping.get("items", []):
            sched = it.get("schedule")
            if not sched:
                print("%-40s SKIPPED (no supported schedule: %s)" % (it["pega"]["name"], "; ".join(it["unresolved"])[:200]))
                continue
            probe = os.path.join(d, "probe.bpmn")
            with open(probe, "w", encoding="utf-8") as f:
                f.write(PROBE.format(sid="Timer", expr=esc(sched["cycle_expression"])))
            for m in moments:
                r = subprocess.run([java, "-cp", cp, SIMULATOR, probe, "--deploy-at", m, "--count", str(a.count)],
                                   capture_output=True, text=True)
                if r.returncode != 0:
                    err = " | ".join(x for x in (r.stdout + r.stderr).splitlines() if not x.startswith("SLF4J"))
                    print("%-40s deploy %s: SIMULATION FAILED %s" % (it["pega"]["name"], m, err[:700]))
                    ok_all = False
                    continue
                res = json.loads(r.stdout)[0]
                problems = check(sched, m, res["occurrences"])
                checked += 1
                ok_all &= not problems
                occ = res["occurrences"]
                print("%-40s deploy %s: %s  first %s, last %s (%d runs, cycle %s)" % (
                    it["pega"]["name"][:40], m, "OK" if not problems else "MISMATCH", occ[0]["local"], occ[-1]["local"],
                    len(occ), res["cycle_at_deploy"]))
                for p in problems:
                    print("      " + p)
    print("RESULT: %s (%d simulation(s))" % ("PASS" if ok_all else "FAIL", checked))
    return 0 if ok_all else 1


if __name__ == "__main__":
    sys.exit(main())
