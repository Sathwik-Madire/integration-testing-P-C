#!/usr/bin/env python3
"""
c7_baseline.py -- run bindings.testScenarios[] on a RUNNING Camunda 7 engine and record the baseline.

    python .claude/skills/c7-test-to-cpt/scripts/c7_baseline.py --project projects/<slug> [--rest <Camunda 7 engine-rest address, default: c7BaselineRun in configuration/ports.json>]
                                [--out <path>] [--scenarios <json>] [--timeout 60]

Writes migration/<slug>-c7-baseline.json = {scenarioId: {"endEvents": [...], "variables": {...}}},
the file `runtime_smoke.py --baseline` consumes. Scenario format = runtime_smoke.py's (processId,
variables, steps: complete-user-task / publish-message / wait). The process-instance business key is
variables.businessKey (also sent as a variable, mirroring the C8 run). --scenarios merges a JSON list
into bindings.testScenarios first (by scenarioId). Exit 1 on any failure (engine unreachable included).
See c7c8/c7rest.py for how C7 value types are represented.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-test-to-cpt" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-api-to-camundaclient" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-forms-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-bpmn-conversion" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-deploy" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-intake" / "scripts"))
sys.path.insert(0, str(_SKILLS / "juel-to-feel" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-optimize" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-remediation" / "scripts"))
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import ports  # noqa: E402
from c7c8 import c7rest  # noqa: E402
from c7c8.common import Project, read_json, require_local, write_json  # noqa: E402


class C7Rest:
    def __init__(self, base: str, timeout: int = 60):
        self.base = base.rstrip("/")
        self.timeout = timeout

    def call(self, method, path, body=None, query=None):
        url = self.base + path + ("?" + urllib.parse.urlencode(query) if query else "")
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method,
                                     headers={"Content-Type": "application/json"} if data else {})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                text = r.read().decode()
                return json.loads(text) if text else None
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"{method} {path} -> {e.code}: {e.read().decode()[:500]}") from None
        except urllib.error.URLError as e:
            raise ConnectionError(str(e.reason)) from None
        except TimeoutError:
            raise ConnectionError(f"{method} {path} timed out after {self.timeout}s") from None


def wait_for(fn, timeout, interval=0.5):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(interval)
    return None


def run_scenario(c7: C7Rest, s: dict, timeout: int):
    """Returns (entry|None, log [str], problems [str])."""
    log: list[str] = []
    vars_in = s.get("variables", {})
    bk = vars_in.get("businessKey")
    body = {"variables": c7rest.to_c7_variables(vars_in)}
    if bk:
        body["businessKey"] = bk
    pi = c7.call("POST", f"/process-definition/key/{s['processId']}/start", body)
    pid = pi["id"]
    log.append(f"started {s['processId']} -> {pid}")
    for step in s.get("steps", []):
        act = step["action"]
        if act in ("complete-user-task", "claim-user-task"):
            task = wait_for(lambda: next(iter(c7.call("GET", "/task", query={
                "processInstanceId": pid, "taskDefinitionKey": step["elementId"]}) or []), None), timeout)
            if not task:
                log.append(f"user task {step['elementId']} not reached")
                return None, log, []
        if act == "claim-user-task":
            c7.call("POST", f"/task/{task['id']}/claim", {"userId": step["assignee"]})
            log.append(f"claimed user task {step['elementId']} as {step['assignee']}")
        elif act == "complete-user-task":
            c7.call("POST", f"/task/{task['id']}/complete", {"variables": c7rest.to_c7_variables(step.get("variables"))})
            log.append(f"completed user task {step['elementId']}")
        elif act == "publish-message":
            if step.get("elementId"):
                wait_for(lambda: c7.call("GET", "/execution", query={"processInstanceId": pid, "activityId": step["elementId"]}), timeout)
            msg = {"messageName": step["messageName"],
                   "processVariables": c7rest.to_c7_variables(step.get("variables"))}
            if step.get("correlationKey"):
                msg["businessKey"] = step["correlationKey"]
            else:
                msg["processInstanceId"] = pid
            c7.call("POST", "/message", msg)
            log.append(f"published message {step['messageName']}")
        elif act == "wait":
            time.sleep(float(step.get("seconds", 2)))
        else:
            log.append(f"unsupported step action {act}")
            return None, log, []
    done = wait_for(lambda: (c7.call("GET", f"/history/process-instance/{pid}") or {}).get("endTime"), timeout)
    if not done:
        log.append("instance did not finish within timeout")
        return None, log, []
    acts = c7.call("GET", "/history/activity-instance", query={"processInstanceId": pid, "maxResults": 1000})
    vis = c7.call("GET", "/history/variable-instance", query={
        "processInstanceId": pid, "deserializeValues": "true", "maxResults": 1000})
    entry, problems = c7rest.baseline_entry(acts, vis)
    log.append(f"ended at {entry['endEvents']}")
    return entry, log, problems


def merge_scenarios(bindings: dict, scenarios: list[dict]) -> dict:
    cur = {s["scenarioId"]: s for s in bindings.get("testScenarios", [])}
    for s in scenarios:
        cur[s["scenarioId"]] = s
    bindings["testScenarios"] = list(cur.values())
    return bindings


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--rest", default=ports.local_url("c7BaselineRun", "/engine-rest"))
    ap.add_argument("--out")
    ap.add_argument("--scenarios", help="JSON list of scenarios to merge into bindings.testScenarios")
    ap.add_argument("--timeout", type=int, default=60)
    a = ap.parse_args()
    project = Project(Path(a.project).resolve())
    b = read_json(project.bindings, "bindings")
    c7 = C7Rest(require_local(a.rest), a.timeout)
    try:
        ver = c7.call("GET", "/version")
        print(f"Camunda 7 engine {ver.get('version')} at {a.rest}")
    except (ConnectionError, RuntimeError, ValueError) as e:
        print(f"ERROR: Camunda 7 engine not reachable at {a.rest}: {e}", file=sys.stderr)
        return 1
    if a.scenarios:
        merge_scenarios(b, read_json(Path(a.scenarios), "scenarios"))
        write_json(project.bindings, b)
        print(f"Merged scenarios from {a.scenarios} into {project.bindings}")
    scenarios = b.get("testScenarios", [])
    if not scenarios:
        print("ERROR: no testScenarios in bindings", file=sys.stderr)
        return 1
    out, failed = {}, 0
    for s in scenarios:
        try:
            entry, log, problems = run_scenario(c7, s, a.timeout)
        except (ConnectionError, RuntimeError, KeyError) as e:
            entry, log, problems = None, [str(e)], []
        if entry is None or problems:
            failed += 1
            print(f"  FAILED {s['scenarioId']}: {'; '.join(log + problems)[:400]}")
        else:
            out[s["scenarioId"]] = entry
            print(f"  OK     {s['scenarioId']}: {'; '.join(log)[:200]}")
    path = Path(a.out) if a.out else project.migration / f"{project.slug}-c7-baseline.json"
    if failed:
        print(f"ERROR: {failed}/{len(scenarios)} scenario(s) failed; baseline NOT written (existing {path} left untouched)", file=sys.stderr)
        return 1
    write_json(path, out)
    print(f"Wrote {path} ({len(out)}/{len(scenarios)} scenarios)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
