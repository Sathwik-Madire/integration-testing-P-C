#!/usr/bin/env python3
"""
runtime_smoke.py -- Stage 8: run bindings.testScenarios[] against a live Camunda 8 cluster.

    python .claude/skills/migrate-pipeline/scripts/runtime_smoke.py --project projects/<slug> [--rest <Camunda 8 address, default: camundaRun in configuration/ports.json>] [--deploy] [--timeout 120]
                                  [--baseline c7-baseline.json]

Uses the Orchestration Cluster REST API (/v2). With --deploy, deploys every file in resources/.
Per scenario: start an instance of processId with `variables`, then run `steps`
(complete-user-task, publish-message, complete-job, throw-error, broadcast-signal, wait), wait for completion, and assert that one of
expectedEndEventIds completed and no incident was raised. Workers must be running (the migrated app).
With --baseline ({scenarioId: {endEvents, variables}}), each scenario's end events and variables
must also match the C7 baseline (scenario `baselineIgnore` names are skipped entirely; `baselineIgnoreValue` names must still exist on both sides but their value is not compared); no entry = failure.
Writes migration/<slug>-runtime-evidence.json. Exit 1 if any scenario fails.
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import sys
import time
import urllib.error
import urllib.request
import uuid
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
from c7c8.baseline import compare, normalize  # noqa: E402
from c7c8.common import Project, now_iso, read_json, require_local, write_json  # noqa: E402


PAGE_LIMIT = 100
MAX_PAGES = 50


class Rest:
    def __init__(self, base: str):
        self.base = base.rstrip("/") + "/v2"

    def call(self, method, path, body=None, raw=None, headers=None):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        req = urllib.request.Request(self.base + path, data=data, method=method,
                                     headers=headers or ({"Content-Type": "application/json"} if data else {}))
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                text = r.read().decode() or "{}"
                return json.loads(text)
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"{method} {path} -> {e.code}: {e.read().decode()[:500]}") from None

    def search(self, what, flt):
        return self.call("POST", f"/{what}/search", {"filter": flt, "page": {"limit": 100}}).get("items", [])

    def search_page(self, what, flt, after=None, limit=PAGE_LIMIT):
        page = {"limit": limit, **({"after": after} if after else {})}
        return self.call("POST", f"/{what}/search", {"filter": flt, "page": page})

    def deploy(self, files):
        boundary = uuid.uuid4().hex
        parts = []
        for f in files:
            ctype = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
            parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"resources\"; filename=\"{f.name}\"\r\n"
                         f"Content-Type: {ctype}\r\n\r\n".encode() + f.read_bytes() + b"\r\n")
        body = b"".join(parts) + f"--{boundary}--\r\n".encode()
        return self.call("POST", "/deployments", raw=body, headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})


def wait_for(fn, timeout, interval=1.0):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(interval)
    return None


def collect_variables(fetch_page, fetch_full, limit=PAGE_LIMIT, max_pages=MAX_PAGES, instance_key=None, local_out=None):
    """Collect all variables of an instance. Returns (raw {name: JSON-encoded str}, problems [str]).

    fetch_page(after) -> variables/search response ({"page": {"endCursor"}, "items": [...]});
    fetch_full(variableKey) -> GET /variables/{key} response (used when an item has isTruncated).
    With instance_key only process-scope items (scopeKey == instance_key) are returned, matching the C7
    baseline (process-level variables); other items' names are appended to local_out (informational).
    Reports incomplete paging, unresolvable truncation, and a name present in several scopes.
    """
    raw, scopes, problems, after = {}, {}, [], None
    for _ in range(max_pages):
        resp = fetch_page(after)
        items = resp.get("items", [])
        for it in items:
            name, val = it["name"], it.get("value")
            if instance_key is not None and str(it.get("scopeKey")) != str(instance_key):
                if local_out is not None:
                    local_out.append(name)
                continue
            if it.get("isTruncated"):
                try:
                    val = fetch_full(it["variableKey"]).get("value")
                except RuntimeError as e:
                    problems.append(f"variable {name} is truncated and its full value could not be fetched: {e}")
                    continue
            if name in raw and scopes[name] != it.get("scopeKey"):
                problems.append(f"variable {name} exists in several scopes ({scopes[name]}, {it.get('scopeKey')}); cannot compare")
            raw[name], scopes[name] = val, it.get("scopeKey")
        after = resp.get("page", {}).get("endCursor")
        if len(items) < limit:
            return raw, problems
        if not after:
            problems.append("variables page was full but has no endCursor; cannot confirm all variables were collected")
            return raw, problems
    problems.append(f"variables not fully collected after {max_pages} pages")
    return raw, problems


def check_expected_variables(expected_vars: dict, variables: dict) -> list[str]:
    """Failure messages for a scenario's `expectedVariables` vs the C8 variables/search values.

    Same semantics as the baseline path: each C8 value (a JSON-encoded string) is json-decoded once and
    compared through baseline.normalize, so "786" != 786, "true" != true and 1 != true. A variable absent
    from `variables` is missing (a failure even when the expected value is null).
    """
    msgs = []
    for name, want in expected_vars.items():
        if name not in variables:
            msgs.append(f"variable {name}: missing in C8 (expected {want!r})")
            continue
        raw = variables[name]
        try:
            got = json.loads(raw) if isinstance(raw, str) else raw
        except ValueError:
            msgs.append(f"variable {name}: C8 value {raw!r} is undecodable (not JSON)")
            continue
        if normalize(want) != normalize(got):
            msgs.append(f"variable {name}: expected {want!r}, got {got!r}")
    return msgs


def check_against_baseline(end_events, variables, baseline_entry, ignore, ignore_values=()) -> list[str]:
    """Failure messages for a C8 run vs its C7 baseline entry (empty list = match).

    `variables` are C8 variables/search values, i.e. JSON-encoded strings; each is decoded
    with json.loads, and an undecodable value is a mismatch (never raw-compared).
    """
    if baseline_entry is None:
        return ["no baseline entry for this scenario (--baseline given)"]
    if (not isinstance(baseline_entry, dict) or not isinstance(baseline_entry.get("endEvents"), list)
            or not isinstance(baseline_entry.get("variables"), dict)):
        return ['baseline entry must be {"endEvents": [...], "variables": {...}}']
    ignore = set(ignore or ())
    msgs, decoded, bad = [], {}, set()
    for name, val in (variables or {}).items():
        if name in ignore:
            continue
        try:
            decoded[name] = json.loads(val) if isinstance(val, str) else val
        except ValueError:
            msgs.append(f"variable {name}: C8 value {val!r} is undecodable (not JSON)")
            bad.add(name)
    got = {"endEvents": list(end_events or []), "variables": decoded}
    return msgs + [m.message for m in compare(baseline_entry, got, ignore | bad, set(ignore_values or ()))]


def run_scenario(rest: Rest, s: dict, timeout: int, baseline: dict | None = None) -> dict:
    result = {"scenarioId": s["scenarioId"], "processId": s["processId"], "status": "failed", "log": []}
    log = result["log"].append
    if s.get("startMessage"):
        # message-start-only process: publish the start message and take the instance it creates
        known = {str(p["processInstanceKey"]) for p in rest.search("process-instances", {"processDefinitionId": s["processId"]})}
        rest.call("POST", "/messages/publication", {"name": s["startMessage"], "correlationKey": "",
                                                    "variables": s.get("variables", {}), "timeToLive": 60000})
        pi = wait_for(lambda: next((p for p in rest.search("process-instances", {"processDefinitionId": s["processId"]})
                                    if str(p["processInstanceKey"]) not in known), None), timeout)
        if not pi:
            result["log"].append(f"start message {s['startMessage']} created no instance of {s['processId']}")
            return result
    else:
        pi = rest.call("POST", "/process-instances", {"processDefinitionId": s["processId"], "variables": s.get("variables", {})})
    key = str(pi["processInstanceKey"])
    result["processInstanceKey"] = key
    log(f"started {s['processId']} -> {key}")
    for step in s.get("steps", []):
        act = step["action"]
        if act in ("complete-user-task", "claim-user-task"):
            task = wait_for(lambda: next(iter(rest.search("user-tasks", {"processInstanceKey": key, "elementId": step["elementId"],
                                                                         "state": "CREATED"})), None), timeout)
            if not task:
                log(f"user task {step['elementId']} not reached")
                return result
            if act == "claim-user-task":
                rest.call("POST", f"/user-tasks/{task['userTaskKey']}/assignment",
                          {"assignee": step["assignee"], "allowOverride": True})
                log(f"claimed user task {step['elementId']} as {step['assignee']}")
            else:
                rest.call("POST", f"/user-tasks/{task['userTaskKey']}/completion", {"variables": step.get("variables", {})})
                log(f"completed user task {step['elementId']}")
        elif act == "publish-message":
            if step.get("elementId"):
                wait_for(lambda: rest.search("element-instances", {"processInstanceKey": key, "elementId": step["elementId"],
                                                                   "state": "ACTIVE"}), timeout)
            rest.call("POST", "/messages/publication", {"name": step["messageName"], "correlationKey": step.get("correlationKey", ""),
                                                        "variables": step.get("variables", {}), "timeToLive": 60000})
            log(f"published message {step['messageName']}")
        elif act in ("complete-job", "throw-error"):
            # manual job handling: disable the real worker for this job type first
            # (camunda.client.worker.override.<jobType>.enabled=false) or it will race with us
            jt = step["jobType"]
            jobs = wait_for(lambda: rest.call("POST", "/jobs/activation", {
                "type": jt, "worker": "runtime-smoke", "timeout": 30000, "maxJobsToActivate": 1,
                "requestTimeout": 2000}).get("jobs"), timeout)
            if not jobs:
                log(f"no job of type {jt} activated")
                return result
            jk = jobs[0]["jobKey"]
            if act == "complete-job":
                rest.call("POST", f"/jobs/{jk}/completion", {"variables": step.get("variables", {})})
            else:
                rest.call("POST", f"/jobs/{jk}/error", {"errorCode": step["errorCode"], "variables": step.get("variables", {})})
            log(f"{act} {jt}")
        elif act == "broadcast-signal":
            rest.call("POST", "/signals/broadcast", {"signalName": step["signalName"], "variables": step.get("variables", {})})
            log(f"broadcast signal {step['signalName']}")
        elif act == "wait":
            time.sleep(float(step.get("seconds", 2)))
        else:
            log(f"unsupported step action {act}")
            return result
    done = wait_for(lambda: next((p for p in rest.search("process-instances", {"processInstanceKey": key})
                                  if p.get("state") in ("COMPLETED", "TERMINATED", "CANCELED")), None), timeout)
    incidents = rest.search("incidents", {"processInstanceKey": key})
    result["incidents"] = [{"elementId": i.get("elementId"), "errorType": i.get("errorType"), "errorMessage": i.get("errorMessage")}
                           for i in incidents]
    if not done:
        log("instance did not complete within timeout")
        return result
    ends = [e["elementId"] for e in rest.search("element-instances", {"processInstanceKey": key, "type": "END_EVENT", "state": "COMPLETED"})]
    result["endEvents"] = ends
    expected = set(s.get("expectedEndEventIds", []))
    expected_vars = s.get("expectedVariables", {})
    if incidents:
        log(f"incidents: {result['incidents']}")
    elif expected and not expected & set(ends):
        log(f"ended at {ends}, expected one of {sorted(expected)}")
    else:
        ok = True
        vars_found: dict = {}
        if baseline is not None:
            local_names: list[str] = []
            vars_found, problems = collect_variables(
                lambda after: rest.search_page("variables", {"processInstanceKey": key}, after),
                lambda vk: rest.call("GET", f"/variables/{vk}"), instance_key=key, local_out=local_names)
            if local_names:
                log(f"baseline: info: {len(local_names)} non-process-scope variable(s) not compared: {sorted(set(local_names))}")
            for pr in problems:
                log(f"baseline: {pr}")
            ok = not problems
        elif expected_vars:
            vars_found = {v["name"]: v.get("value") for v in rest.search("variables", {"processInstanceKey": key})}
        if expected_vars or baseline is not None:
            result["variables"] = vars_found
        for m in check_expected_variables(expected_vars, vars_found):
            log(m)
            ok = False
        if baseline is not None:
            msgs = check_against_baseline(ends, vars_found, baseline.get(s["scenarioId"]), s.get("baselineIgnore", []),
                                         s.get("baselineIgnoreValue", []))
            for m in msgs:
                log(f"baseline: {m}")
            ok = ok and not msgs
        if ok:
            result["status"] = "passed"
    return result


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--rest", default=ports.local_url("camundaRun", runtime="c8"))
    ap.add_argument("--deploy", action="store_true")
    ap.add_argument("--timeout", type=int, default=120)
    ap.add_argument("--baseline", help="C7 baseline JSON {scenarioId: {endEvents, variables}}")
    a = ap.parse_args()
    project = Project(Path(a.project).resolve())
    b = read_json(project.bindings, "bindings")
    rest = Rest(require_local(a.rest))
    try:
        topo = rest.call("GET", "/topology")
        print(f"Cluster: gateway {topo.get('gatewayVersion')} at {a.rest}")
    except Exception as e:  # noqa: BLE001
        print(f"ERROR: cluster not reachable at {a.rest}: {e}", file=sys.stderr)
        return 1
    if a.deploy:
        files = sorted(p for p in project.resources.iterdir() if p.suffix in (".bpmn", ".dmn", ".form"))
        dep = rest.deploy(files)
        print(f"Deployed {len(files)} resource(s): deploymentKey {dep.get('deploymentKey')}")
    baseline = read_json(Path(a.baseline), "baseline") if a.baseline else None
    scenarios = b.get("testScenarios", [])
    if not scenarios:
        print("ERROR: no testScenarios in bindings", file=sys.stderr)
        return 1
    results = []
    for s in scenarios:
        try:
            r = run_scenario(rest, s, a.timeout, baseline)
        except RuntimeError as e:
            r = {"scenarioId": s["scenarioId"], "processId": s["processId"], "status": "failed", "log": [str(e)]}
        results.append(r)
        print(f"  {r['status'].upper():6} {s['scenarioId']}: {'; '.join(r['log'])[:300]}")
    write_json(project.migration / f"{project.slug}-runtime-evidence.json",
               {"checkedAt": now_iso(), "rest": a.rest, "results": results})
    failed = [r for r in results if r["status"] != "passed"]
    print(f"Runtime smoke: {'PASSED' if not failed else 'FAILED'} ({len(results) - len(failed)}/{len(results)} passed)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
