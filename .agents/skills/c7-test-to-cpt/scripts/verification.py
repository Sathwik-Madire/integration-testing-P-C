#!/usr/bin/env python3
"""
verification.py -- the two kinds of testing of a migration, written down so a developer can read what exists and what is missing.

    python .claude/skills/c7-test-to-cpt/scripts/verification.py --project projects/<slug> run     [--report] [--json]
    python .claude/skills/c7-test-to-cpt/scripts/verification.py --project projects/<slug> gate

STATIC testing looks at the converted files without running a process: leftovers of Camunda 7, lint results, FEEL, job type coverage,
worker rules, variable names, configuration, secret-like text, and whether the counts add up. It is a review, not a proof.

DYNAMIC testing is worked out PER CONVERTED BPMN, from that process's own structure: every path from a start to an end through its
gateways, every boundary event (error, timer, message), every decision-table rule it calls, and the contract of every job type it uses.
For each such case the tool says whether a scenario covers it and whether that scenario passed (process tests, or the live run), and lists
the gaps as cases to add. A different process gets different cases: the loan approval has its own paths, rules and errors.

run     writes migration/<slug>-verification.json (and with --report docs/<slug>-verification-report-vN.md, kept per run).
gate    exit 1 when a static check failed, a test failed, or a path through a process has no scenario. Cases that are only proposed
        (decision rules, worker contracts) are listed but do not fail the gate: they are the next tests to write.

Deterministic: reads files only, runs nothing, no network. Evidence of a test run comes from the files the test runs left behind.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import project_paths as pp  # noqa: E402

sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
from c7c8.common import Project, configure_stdio, now_iso, write_json  # noqa: E402
import secrets_plan  # noqa: E402

NS = {"b": "http://www.omg.org/spec/BPMN/20100524/MODEL", "z": "http://camunda.org/schema/zeebe/1.0"}
B = "{%s}" % NS["b"]
Z = "{%s}" % NS["z"]
MAX_PATHS = 30


def _q(tag: str) -> str:
    return B + tag


def jload(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def check(cid: str, name: str, status: str, detail: str, how: str, fail_means: str) -> dict:
    return {"id": cid, "name": name, "status": status, "detail": detail, "how": how, "failMeans": fail_means}


# ---------------------------------------------------------------- static checks
def _read(files: list[Path]) -> list[tuple[Path, str]]:
    out = []
    for f in files:
        try:
            out.append((f, f.read_text(encoding="utf-8", errors="replace")))
        except OSError:
            pass
    return out


def static_checks(p: Project) -> list[dict]:
    res = sorted(p.resources.glob("*")) if p.resources.is_dir() else []
    models = [f for f in res if f.suffix in (".bpmn", ".dmn", ".form")]
    java = sorted((p.app / "src" / "main").rglob("*.java")) if (p.app / "src" / "main").is_dir() else []
    cfg = [f for f in (p.app / "src" / "main" / "resources").glob("application*") if f.is_file()] if (p.app / "src" / "main" / "resources").is_dir() else []
    bind = jload(p.bindings) or {}
    inv = jload(p.inventory) or {}
    out: list[dict] = []
    nomodels = not models
    none = lambda cid, name, how, fm: check(cid, name, "not-run", "Nothing to check yet.", how, fm)  # noqa: E731

    # S1 no Camunda 7 leftovers in the models
    if nomodels:
        out.append(none("S1", "No Camunda 7 leftovers in the models", "Looks for the camunda: namespace, camunda: attributes and ${ } expressions in resources/.", "The model cannot run on Camunda 8."))
    else:
        bad, traces = [], 0
        for f, t in _read(models):
            # A zeebe:header value is a plain string the worker may read, never evaluated: the converter keeps the old delegateExpression or class there on purpose, as a trace.
            executable = re.sub(r"<zeebe:header\b[^>]*/>", "<zeebe:header/>", t)
            traces += len(re.findall(r"<zeebe:header\b[^>]*(?:\$\{|#\{)[^>]*/>", t))
            if re.search(r"xmlns:camunda=|\bcamunda:[A-Za-z]+=|<camunda:|\$\{|#\{", executable):
                bad.append(f.name)
        if bad:
            status, detail = "fail", f"Camunda 7 text found in: {', '.join(bad)}"
        elif traces:
            status, detail = "warn", f"{traces} task header(s) keep an old Camunda 7 expression as a trace (never evaluated on Camunda 8). Harmless; remove them only if the trace is not wanted."
        else:
            status, detail = "pass", f"{len(models)} model files are clean."
        out.append(check("S1", "No Camunda 7 leftovers in the models", status, detail,
                         "Looks for the camunda: namespace, camunda: attributes and ${ } expressions in resources/. A kept trace in a task header is reported, not failed.", "The model cannot run on Camunda 8."))

    # S2 lint and the quality gate (read from what already ran)
    gate = jload(p.migration / f"{p.slug}-quality-gate.json")
    if gate is None:
        out.append(none("S2", "Model lint and quality gate", "Reads the result of migration_quality_gate.py (structure, Camunda 8 compatibility, lint).", "Structural or compatibility problems in the models."))
    else:
        out.append(check("S2", "Model lint and quality gate", "pass" if gate.get("passed") else "fail", f"{gate.get('errors', 0)} errors, {gate.get('warnings', 0)} warnings.",
                         "Reads the result of migration_quality_gate.py (structure, Camunda 8 compatibility, lint).", "Structural or compatibility problems in the models."))

    # S4 FEEL expressions start with =
    if nomodels:
        out.append(none("S4", "FEEL expressions are valid", "Every zeebe expression in the BPMN starts with =, and no JUEL remains.", "An expression is read as plain text and does nothing."))
    else:
        missing = []
        for f, t in _read([m for m in models if m.suffix == ".bpmn"]):
            for m in re.finditer(r'(?:source|inputCollection|outputCollection|completionCondition|correlationKey|inputElement)="([^"=][^"]*)"', t):
                if re.search(r"[A-Za-z_]\w*\s*[<>+*/-]|\w+\.\w+|\(", m.group(1)):
                    missing.append(f"{f.name}: {m.group(1)[:40]}")
        out.append(check("S4", "FEEL expressions are valid", "warn" if missing else "pass", f"{len(missing)} expressions may be missing the leading =: {missing[:3]}" if missing else "Every checked expression starts with =.",
                         "Every zeebe expression in the BPMN starts with =, and no JUEL remains.", "An expression is read as plain text and does nothing."))

    # S5 job type coverage (BPMN <-> workers)
    types = set()
    for f, t in _read([m for m in models if m.suffix == ".bpmn"]):
        types |= set(re.findall(r'<zeebe:(?:taskDefinition|executionListener|taskListener)[^>]*\btype="([^"]+)"', t))
    worker_types = set()
    for f, t in _read(java):
        worker_types |= set(re.findall(r'@JobWorker\s*\([^)]*type\s*=\s*"([^"]+)"', t))
    connector_types = {j.get("jobType") for j in bind.get("jobTypeBindings", []) if j.get("status") == "connector"}
    if not types or not java:
        out.append(none("S5", "Every job type has a worker", "Compares the job types in the BPMN with the @JobWorker types and the chosen connectors.", "Jobs are never picked up and the process hangs."))
    else:
        orphan = sorted(types - worker_types - connector_types - {t for t in types if t.startswith("io.camunda:")})
        extra = sorted(worker_types - types)
        status = "fail" if orphan or extra else "pass"
        detail = (f"No worker for: {', '.join(orphan)}. " if orphan else "") + (f"Worker without a model task: {', '.join(extra)}." if extra else "") or f"All {len(types)} job types have a worker or connector."
        out.append(check("S5", "Every job type has a worker", status, detail.strip(), "Compares the job types in the BPMN with the @JobWorker types and the chosen connectors.", "Jobs are never picked up and the process hangs."))

    # S6 C7 residue in code
    if not java:
        out.append(none("S6", "No Camunda 7 code left", "Searches the migrated code for org.camunda.bpm, JavaDelegate, ExternalTaskHandler and TypedValue.", "Code still depends on the Camunda 7 engine."))
    else:
        hits = [f.name for f, t in _read(java + [p.app / "pom.xml"]) if re.search(r"org\.camunda\.bpm|\bJavaDelegate\b|ExternalTaskHandler|\bTypedValue\b|\bSpinValues\b", t)]
        out.append(check("S6", "No Camunda 7 code left", "fail" if hits else "pass", f"Camunda 7 types still used in: {', '.join(sorted(set(hits)))}" if hits else f"{len(java)} Java files checked, none uses Camunda 7.",
                         "Searches the migrated code for org.camunda.bpm, JavaDelegate, ExternalTaskHandler and TypedValue.", "Code still depends on the Camunda 7 engine."))

    # S7 open markers
    if not java:
        out.append(none("S7", "No unfinished markers", "Counts TODO and FIXME in the migrated code; each must be in the report.", "A step looks migrated but still holds a placeholder."))
    else:
        marks = sum(len(re.findall(r"\b(?:TODO|FIXME)\b", t)) for _, t in _read(java))
        out.append(check("S7", "No unfinished markers", "warn" if marks else "pass", f"{marks} TODO or FIXME markers in the code." if marks else "No TODO or FIXME in the code.",
                         "Counts TODO and FIXME in the migrated code; each must be in the report.", "A step looks migrated but still holds a placeholder."))

    # S10 key and id semantics
    if not java:
        out.append(none("S10", "Process definition key and id are not swapped", "Lists every use of processDefinitionKey and processDefinitionId for a person to confirm.", "Silent wrong lookups: the two meanings are swapped on Camunda 8."))
    else:
        uses = [f"{f.name}" for f, t in _read(java) if re.search(r"processDefinition(Key|Id)", t)]
        out.append(check("S10", "Process definition key and id are not swapped", "warn" if uses else "pass", f"Review the use in: {', '.join(sorted(set(uses)))}" if uses else "No use of processDefinitionKey or processDefinitionId.",
                         "Lists every use of processDefinitionKey and processDefinitionId for a person to confirm.", "Silent wrong lookups: the two meanings are swapped on Camunda 8."))

    # S11 worker rules
    workers = [(f, t) for f, t in _read(java) if "@JobWorker" in t]
    if not workers:
        out.append(none("S11", "Worker rules", "Each worker names the variables it fetches and does not swallow errors.", "Slow, leaky or silently failing workers."))
    else:
        issues = []
        for f, t in workers:
            if not re.search(r"fetchVariables|@Variable|@VariablesAsType", t):
                issues.append(f"{f.name}: reads no named variables")
            for m in re.finditer(r"catch\s*\((?:final\s+)?(?:Exception|Throwable)\s+\w+\)\s*\{([^}]*)\}", t):
                if not re.search(r"\bthrow\b|\bfail\b|jobError|bpmnError", m.group(1)):
                    issues.append(f"{f.name}: an error is caught and not rethrown or failed")
        out.append(check("S11", "Worker rules", "warn" if issues else "pass", "; ".join(issues[:4]) if issues else f"{len(workers)} workers follow the rules.",
                         "Each worker names the variables it fetches and does not swallow errors.", "Slow, leaky or silently failing workers."))

    # S12 variable names
    names = set()
    for s in bind.get("testScenarios", []):
        names |= set((s.get("variables") or {}).keys())
        for st in s.get("steps", []):
            names |= set((st.get("variables") or {}).keys())
    for _, t in _read(java):
        names |= set(re.findall(r'@Variable\s*\(\s*(?:name\s*=\s*)?"([^"]+)"', t))
    badn = sorted(n for n in names if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", n))
    out.append(check("S12", "Variable names work in FEEL", "fail" if badn else ("pass" if names else "not-run"), f"Names FEEL cannot read: {', '.join(badn)}" if badn else (f"{len(names)} variable names checked." if names else "No variable names found yet."),
                     "Variable names are letters, digits and underscores, not starting with a digit.", "An expression fails at runtime."))

    # S15 secrets
    leaks = secrets_plan.scan(p, secrets_plan.SCAN_DIRS + secrets_plan.SCAN_FILES)
    out.append(check("S15", "No secret in the converted output", "fail" if leaks else "pass", f"{len(leaks)} secret-like text in: {', '.join(sorted({h['file'] for h in leaks})[:4])}" if leaks else "No secret-like text in the converted output (file and line only are ever shown).",
                     "Scans the app, the models, the docs and the reports for passwords, tokens and keys written as text.", "A credential can be committed or shown in a report."))

    # S18 configuration
    if not cfg:
        out.append(none("S18", "Camunda 8 client configuration", "application.* has camunda.client settings and no camunda.bpm engine settings.", "The app tries to start an engine or cannot connect."))
    else:
        text = "\n".join(t for _, t in _read(cfg))
        old = re.search(r"camunda\.bpm|camunda:\s*\n\s+bpm:", text)
        out.append(check("S18", "Camunda 8 client configuration", "fail" if old else ("pass" if "camunda" in text else "warn"), "Camunda 7 engine settings are still present." if old else ("camunda.client settings found." if "camunda" in text else "No camunda settings in the configuration."),
                         "application.* has camunda.client settings and no camunda.bpm engine settings.", "The app tries to start an engine or cannot connect."))

    # S19 data migration readiness of the models
    flagged = [f for f in (inv.get("findings") or []) if f.get("category") == "data-migration-start-event"]
    out.append(check("S19", "Models are ready for data migration", "warn" if flagged else "pass", f"{len(flagged)} process has no plain start event the Data Migrator can use." if flagged else "No data-migration blocker found in the models.",
                     "Every process needs a plain start event so running instances can be moved.", "Running instances of that process cannot be migrated."))

    # S20 the counts add up
    inv_elements = int((inv.get("summary") or {}).get("flowElementCount", 0))
    mapped = len(bind.get("elementMappings", []))
    if not inv_elements:
        out.append(none("S20", "The counts add up", "Every process step of the inventory has a recorded result.", "A step was lost or counted twice."))
    else:
        out.append(check("S20", "The counts add up", "pass" if mapped == inv_elements or mapped == 0 else "warn", (f"{mapped} results are recorded for {inv_elements} inventoried process steps." + ("" if mapped == inv_elements else " Check that no step is counted twice or missed.")) if mapped else "Models not converted yet.",
                         "Every process step of the inventory has a recorded result.", "A step was lost or counted twice."))
    return out


# ---------------------------------------------------------------- dynamic cases, per BPMN
def _name(el: ET.Element) -> str:
    return (el.get("name") or el.get("id") or "").strip()


def _scope_paths(scope: ET.Element) -> list[dict]:
    nodes = {e.get("id"): e for e in scope if e.get("id") and not e.tag.endswith("sequenceFlow")}
    flows = [e for e in scope if e.tag == _q("sequenceFlow")]
    out: dict[str, list[ET.Element]] = {}
    for f in flows:
        out.setdefault(f.get("sourceRef"), []).append(f)
    starts = [n for n in nodes.values() if n.tag == _q("startEvent")]
    paths: list[dict] = []

    def walk(node_id: str, flow_ids: list[str], labels: list[str], seen: tuple[str, ...], visited: tuple[str, ...] = ()) -> None:
        if len(paths) >= MAX_PATHS:
            return
        node = nodes.get(node_id)
        if node is None:
            return
        if node.tag == _q("endEvent") or not out.get(node_id):
            paths.append({"flows": flow_ids, "end": node_id, "endName": _name(node), "labels": labels, "nodes": [*visited, node_id]})
            return
        nxt = out[node_id]
        split = node.tag in (_q("exclusiveGateway"), _q("inclusiveGateway"), _q("eventBasedGateway")) and len(nxt) > 1
        for f in nxt:
            if f.get("targetRef") in seen or f.get("targetRef") == node_id:
                continue  # a loop is walked once: a path never repeats a step
            label = []
            if split:
                cond = f.find("b:conditionExpression", NS)
                branch = f.get("name") or (cond.text.strip() if cond is not None and cond.text else f.get("id"))
                label = [f"{_name(node)}: {branch}" if node.get("name") else branch]
            walk(f.get("targetRef"), flow_ids + [f.get("id")], labels + label, seen + (node_id,), (*visited, node_id))

    for s in starts:
        walk(s.get("id"), [], [], ())
    return paths


def bpmn_cases(file: Path) -> list[dict]:
    """The test cases a BPMN's own structure calls for. Pure: reads the file only."""
    root = ET.parse(file).getroot()
    result = []
    for proc in root.findall("b:process", NS):
        pid = proc.get("id")
        cases: list[dict] = []
        flows_total = {f.get("id") for f in proc.iter(_q("sequenceFlow"))}
        ends_total = {e.get("id") for e in proc.iter(_q("endEvent"))}
        scopes = [proc] + [s for s in proc.iter(_q("subProcess")) if s.get("triggeredByEvent") != "true"]
        for scope in scopes:
            where = "" if scope is proc else f" inside {_name(scope)}"
            for i, path in enumerate(_scope_paths(scope), 1):
                via = f" via {' then '.join(path['labels'])}" if path["labels"] else ""
                cases.append({"id": f"{pid}:path:{scope.get('id')}:{i}", "kind": "path", "title": f"Path{where} to {path['endName'] or path['end']}{via}", "flows": path["flows"], "elements": path["nodes"], "end": path["end"]})
        for b in proc.iter(_q("boundaryEvent")):
            kind = next((c.tag.replace(B, "").replace("EventDefinition", "") for c in b if c.tag.endswith("EventDefinition")), "event")
            out_flows = [f.get("id") for f in proc.iter(_q("sequenceFlow")) if f.get("sourceRef") == b.get("id")]
            host = next((e for e in proc.iter() if e.get("id") == b.get("attachedToRef")), None)
            cases.append({"id": f"{pid}:boundary:{b.get('id')}", "kind": "boundary", "title": f"{kind.capitalize()} boundary '{_name(b)}' on {_name(host) if host is not None else b.get('attachedToRef')}", "flows": out_flows, "elements": [b.get("id")]})
        for e in proc.iter(_q("intermediateCatchEvent")):
            kind = next((c.tag.replace(B, "").replace("EventDefinition", "") for c in e if c.tag.endswith("EventDefinition")), "")
            if kind in ("message", "timer", "signal"):
                cases.append({"id": f"{pid}:catch:{e.get('id')}", "kind": kind, "title": f"{kind.capitalize()} '{_name(e)}' arrives", "flows": [f.get("id") for f in proc.iter(_q("sequenceFlow")) if f.get("sourceRef") == e.get("id")], "elements": [e.get("id")]})
        types = sorted({c.get("type") for c in proc.iter(f"{Z}taskDefinition") if c.get("type")})
        for t in types:
            cases.append({"id": f"{pid}:worker:{t}", "kind": "worker-contract", "title": f"Worker '{t}': right outputs, and the right complete, fail or BPMN error", "flows": [], "elements": [], "jobType": t})
            cases.append({"id": f"{pid}:idempotent:{t}", "kind": "idempotency", "title": f"Worker '{t}': running the same job twice leaves a correct state", "flows": [], "elements": [], "jobType": t})
        for rule in proc.iter(f"{Z}calledDecision"):
            cases.append({"id": f"{pid}:decision:{rule.get('decisionId')}", "kind": "decision", "title": f"Decision '{rule.get('decisionId')}' is called with its rules", "flows": [], "elements": [], "decisionId": rule.get("decisionId")})
        result.append({"processId": pid, "name": proc.get("name") or pid, "file": file.name, "cases": cases, "flowsTotal": sorted(flows_total), "endsTotal": sorted(ends_total)})
    return result


def dmn_rule_cases(file: Path) -> list[dict]:
    """One case per rule of every decision table in a DMN file."""
    cases = []
    try:
        root = ET.parse(file).getroot()
    except ET.ParseError:
        return cases
    for dec in root.iter():
        if not dec.tag.endswith("}decision"):
            continue
        table = next((c for c in dec if c.tag.endswith("}decisionTable")), None)
        if table is None:
            continue
        rules = [r for r in table if r.tag.endswith("}rule")]
        hit = table.get("hitPolicy", "UNIQUE")
        for i, _ in enumerate(rules, 1):
            cases.append({"id": f"{dec.get('id')}:rule:{i}", "kind": "decision-rule", "title": f"Decision '{_name(dec)}' (hit policy {hit}): rule {i} of {len(rules)} fires for an input that matches only it", "decisionId": dec.get("id"), "flows": [], "elements": []})
    return cases


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


def test_results(p: Project) -> dict[str, dict]:
    """scenarioId -> {cpt: passed|failed|skipped|None, runtime: passed|failed|None}, from the files test runs left behind."""
    by: dict[str, dict] = {}
    scenarios = (jload(p.bindings) or {}).get("testScenarios", [])
    methods: dict[str, str] = {}
    for f in (p.app / "target" / "surefire-reports").glob("TEST-*.xml") if (p.app / "target" / "surefire-reports").is_dir() else []:
        try:
            for tc in ET.parse(f).getroot().iter("testcase"):
                state = "failed" if tc.find("failure") is not None or tc.find("error") is not None else "skipped" if tc.find("skipped") is not None else "passed"
                methods[_norm(tc.get("name", ""))] = state
        except ET.ParseError:
            continue
    runtime = {r.get("scenarioId"): r.get("status") for r in (jload(p.migration / f"{p.slug}-runtime-evidence.json") or {}).get("results", [])}
    for s in scenarios:
        sid = s.get("scenarioId", "")
        cpt = next((st for name, st in methods.items() if _norm(sid) and _norm(sid) in name), None)
        by[sid] = {"cpt": cpt, "runtime": runtime.get(sid)}
    return by


def dynamic(p: Project) -> dict:
    bind = jload(p.bindings) or {}
    scenarios = bind.get("testScenarios", [])
    results = test_results(p)
    test_src = "\n".join(t for _, t in _read(sorted((p.app / "src" / "test").rglob("*.java")) if (p.app / "src" / "test").is_dir() else []))
    processes = []
    files = sorted(p.resources.glob("*.bpmn")) if p.resources.is_dir() else []
    dmn_files = sorted(p.resources.glob("*.dmn")) if p.resources.is_dir() else []
    dmn_cases = {c["decisionId"]: [] for f in dmn_files for c in dmn_rule_cases(f)}
    for f in dmn_files:
        for c in dmn_rule_cases(f):
            dmn_cases[c["decisionId"]].append(c)
    for f in files:
        try:
            parsed = bpmn_cases(f)
        except ET.ParseError:
            continue
        for pr in parsed:
            mine = [s for s in scenarios if s.get("processId") == pr["processId"]]
            covered_flows = set().union(*[set(s.get("coveredSequenceFlowIds") or []) for s in mine]) if mine else set()
            covered_ends = set().union(*[set(s.get("expectedEndEventIds") or []) for s in mine]) if mine else set()
            cases = list(pr["cases"])
            for c in list(cases):
                if c["kind"] == "decision":
                    cases.extend(dmn_cases.get(c["decisionId"], []))
            out = []
            for c in cases:
                covering, precision = [], "exact"
                if c["kind"] in ("path", "boundary", "message", "timer", "signal"):
                    covering = [s for s in mine if (c["flows"] and set(c["flows"]) <= set(s.get("coveredSequenceFlowIds") or [])) or (c["elements"] and set(c["elements"]) <= set(s.get("coveredElementIds") or []))]
                    if not covering and c["kind"] == "path":
                        # Scenarios that record only their expected end event cover a path by its end: less exact when several paths reach the same end.
                        covering = [s for s in mine if c.get("end") in (s.get("expectedEndEventIds") or []) and not s.get("coveredSequenceFlowIds") and not s.get("coveredElementIds")]
                        precision = "end-event" if covering else "exact"
                states = [results.get(s["scenarioId"], {}) for s in covering]
                seen = [x for st in states for x in (st.get("runtime"), st.get("cpt")) if x]
                if c["kind"] in ("path", "boundary", "message", "timer", "signal"):
                    status = "gap" if not covering else "failed" if "failed" in seen else "passed" if "passed" in seen else "covered-not-run"
                    by = [s["scenarioId"] for s in covering]
                elif c["kind"] in ("worker-contract", "idempotency"):
                    key = c.get("jobType", "")
                    hit = bool(key) and (key in test_src or "".join(w.capitalize() for w in re.split(r"[^A-Za-z0-9]+", key)) in test_src)
                    status = "covered-not-run" if hit and (c["kind"] == "worker-contract" or re.search(r"(?i)idempot|twice|duplicate", test_src)) else "proposed"
                    by = []
                else:
                    status = "covered-not-run" if c.get("decisionId") and c["decisionId"] in test_src else "proposed"
                    by = []
                out.append({**c, "status": status, "coveredBy": by, "precision": precision})
            path_cases = [c for c in out if c["kind"] == "path"]
            pr_out = {
                "processId": pr["processId"], "name": pr["name"], "file": pr["file"], "cases": out,
                "coverage": {"flowsCovered": len(set(pr["flowsTotal"]) & (covered_flows | {f for c in out if c["status"] in ("passed", "failed", "covered-not-run") and c["kind"] == "path" for f in c["flows"]})), "flowsTotal": len(pr["flowsTotal"]), "endsCovered": len(set(pr["endsTotal"]) & covered_ends), "endsTotal": len(pr["endsTotal"])},
                "gaps": [c["title"] for c in out if c["status"] == "gap"],
                "summary": {"passed": sum(c["status"] == "passed" for c in out), "failed": sum(c["status"] == "failed" for c in out), "notRun": sum(c["status"] == "covered-not-run" for c in out),
                            "gaps": sum(c["status"] == "gap" for c in out), "proposed": sum(c["status"] == "proposed" for c in out), "pathCases": len(path_cases)},
            }
            processes.append(pr_out)
    return {"processes": processes, "scenarios": [{"scenarioId": s.get("scenarioId"), "processId": s.get("processId"), "description": s.get("description", ""), "cpt": results.get(s.get("scenarioId"), {}).get("cpt"), "runtime": results.get(s.get("scenarioId"), {}).get("runtime")} for s in scenarios]}


def tests_created(p: Project) -> list[dict]:
    root = p.app / "src" / "test"
    out = []
    for f in sorted(root.rglob("*.java")) if root.is_dir() else []:
        t = f.read_text(encoding="utf-8", errors="replace")
        n = len(re.findall(r"@Test\b", t))
        kind = "process scenario test (generated from the models)" if re.search(r"CamundaProcessTest|CamundaSpringProcessTest|@TestDeployment", t) and re.search(r"scenario", t, re.I) else "process test" if "CamundaProcessTest" in t or "CamundaSpringProcessTest" in t else "unit test"
        out.append({"file": f.relative_to(p.root).as_posix(), "tests": n, "kind": kind})
    return out


def build(p: Project) -> dict:
    st = static_checks(p)
    dyn = dynamic(p)
    counts = {k: sum(c["status"] == k for c in st) for k in ("pass", "warn", "fail", "not-run")}
    cases = [c for pr in dyn["processes"] for c in pr["cases"]]
    return {
        "schemaVersion": 1, "generatedAt": now_iso(), "slug": p.slug,
        "static": {"checks": st, "summary": counts},
        "dynamic": {**dyn, "summary": {"passed": sum(c["status"] == "passed" for c in cases), "failed": sum(c["status"] == "failed" for c in cases), "notRun": sum(c["status"] == "covered-not-run" for c in cases),
                                       "gaps": sum(c["status"] == "gap" for c in cases), "proposed": sum(c["status"] == "proposed" for c in cases), "total": len(cases)}},
        "testsCreated": tests_created(p),
    }


def next_version(p: Project) -> int:
    nums = [int(m.group(1)) for f in (p.root / pp.DOCS_DIR).glob(f"{p.slug}-verification-report-v*.md") if (m := re.search(r"-v(\d+)\.md$", f.name))] if (p.root / pp.DOCS_DIR).is_dir() else []
    return max(nums, default=0) + 1


ICON = {"pass": "PASS", "warn": "CHECK", "fail": "FAIL", "not-run": "not run"}
DYN = {"passed": "passed", "failed": "FAILED", "covered-not-run": "covered, not run yet", "gap": "GAP: no scenario", "proposed": "proposed: to write"}


def report_md(r: dict) -> str:
    s, d = r["static"]["summary"], r["dynamic"]["summary"]
    L = [f"# Verification report: {r['slug']}", "", f"Generated {r['generatedAt']}. Counted from the files the migration wrote; a passing check shows which checks ran, not that the migration is correct.", "",
         "## Summary", "", f"- Static checks: {s['pass']} passed, {s['warn']} to review, {s['fail']} failed, {s['not-run']} not run yet.",
         f"- Dynamic cases: {d['total']} worked out from the converted BPMNs: {d['passed']} passed, {d['failed']} failed, {d['notRun']} covered but not run yet, {d['gaps']} paths without a scenario, {d['proposed']} proposed.", "",
         "## Static testing (review of the converted files)", "", "| Check | Result | What was found | What it checks | If it fails |", "|---|---|---|---|---|"]
    for c in r["static"]["checks"]:
        L.append(f"| {c['id']} {c['name']} | {ICON[c['status']]} | {c['detail']} | {c['how']} | {c['failMeans']} |")
    L += ["", "## Dynamic testing (a different set of cases for each BPMN)", ""]
    if not r["dynamic"]["processes"]:
        L.append("No converted BPMN yet.")
    for pr in r["dynamic"]["processes"]:
        cov = pr["coverage"]
        L += [f"### {pr['name']} ({pr['file']})", "", f"Sequence flows covered: {cov['flowsCovered']} of {cov['flowsTotal']}. End events reached: {cov['endsCovered']} of {cov['endsTotal']}.", "", "| Case | Kind | Status | Covered by |", "|---|---|---|---|"]
        for c in pr["cases"]:
            by = ", ".join(c["coveredBy"]) or "-"
            if c.get("precision") == "end-event" and c["coveredBy"]:
                by += " (by its end event only: confirm the branch)"
            L.append(f"| {c['title']} | {c['kind']} | {DYN[c['status']]} | {by} |")
        L.append("")
    L += ["## Tests that exist", ""]
    if r["testsCreated"]:
        L += ["| File | Tests | Kind |", "|---|---|---|"] + [f"| {t['file']} | {t['tests']} | {t['kind']} |" for t in r["testsCreated"]]
    else:
        L.append("No test files in the migrated app yet.")
    L += ["", "Generated tests prove consistency with the models and the recorded behavior, not business correctness. The person who owns the process accepts the result."]
    return "\n".join(L) + "\n"


def cmd_gate(p: Project) -> int:
    r = jload(p.migration / f"{p.slug}-verification.json") or build(p)
    problems = [f"static {c['id']} {c['name']}: {c['detail']}" for c in r["static"]["checks"] if c["status"] == "fail"]
    for pr in r["dynamic"]["processes"]:
        problems += [f"{pr['name']}: FAILED {c['title']}" for c in pr["cases"] if c["status"] == "failed"]
        problems += [f"{pr['name']}: no scenario for {c['title']}" for c in pr["cases"] if c["status"] == "gap" and c["kind"] == "path"]
    for line in problems[:40]:
        print(f"GATE: {line}")
    print("Verification gate: PASSED" if not problems else f"Verification gate: FAILED ({len(problems)} problems)")
    return 1 if problems else 0


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1], epilog="Exit codes: 0 ok, 1 gate failed.")
    ap.add_argument("--project", required=True)
    ap.add_argument("command", choices=["run", "gate"])
    ap.add_argument("--report", action="store_true", help="also write docs/<slug>-verification-report-vN.md")
    ap.add_argument("--json", action="store_true", help="print the result as JSON")
    a = ap.parse_args()
    p = Project(Path(a.project).resolve())
    if a.command == "gate":
        return cmd_gate(p)
    r = build(p)
    write_json(p.migration / f"{p.slug}-verification.json", r)
    s, d = r["static"]["summary"], r["dynamic"]["summary"]
    if a.json:
        print(json.dumps(r, indent=2))
    else:
        print(f"Static: {s['pass']} passed, {s['warn']} to review, {s['fail']} failed, {s['not-run']} not run yet.")
        print(f"Dynamic: {d['total']} cases from {len(r['dynamic']['processes'])} BPMNs: {d['passed']} passed, {d['failed']} failed, {d['notRun']} covered not run, {d['gaps']} gaps, {d['proposed']} proposed.")
        for pr in r["dynamic"]["processes"]:
            print(f"  {pr['name']}: flows {pr['coverage']['flowsCovered']}/{pr['coverage']['flowsTotal']}, ends {pr['coverage']['endsCovered']}/{pr['coverage']['endsTotal']}, gaps {pr['summary']['gaps']}")
    if a.report:
        out = p.root / pp.DOCS_DIR / f"{p.slug}-verification-report-v{next_version(p)}.md"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(report_md(r), encoding="utf-8")
        print(f"Wrote {out.relative_to(p.root)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
