#!/usr/bin/env python3
"""
migration_check.py -- Stage 7: 11-direction C7 <-> C8 parity check (docs/migration-architecture.md §7).

    python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug> [--no-evidence] [--require-no-stubs]

--no-evidence skips direction 11 (used when recording the `parity` evidence itself).
--require-no-stubs (completion mode) makes direction 6 an ERROR for job types whose binding
status is "stub"; without it stubs stay a WARN so the pipeline can run before porting.

Writes migration/<slug>-parity-report.jsonl. Exit 1 on any ERROR.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))

from lxml import etree  # noqa: E402
from c7c8.common import parse_safe  # noqa: E402

from c7c8.analyze_c8 import juel_residue  # noqa: E402
from c7c8.common import NS, Project, iter_files, local_name, q, read_json, sha256_file  # noqa: E402
from c7c8.evidence import gate  # noqa: E402

CLOSED = {"superseded", "no-action", "fixed", "accepted-risk"}
Z = NS["zeebe"]
JOBWORKER = re.compile(r'@JobWorker\s*\(([^)]*)\)\s*(?:public\s+)?[\w<>,\s?]+\s+(\w+)\s*\(', re.S)


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    no_evidence = "--no-evidence" in sys.argv
    if no_evidence:
        sys.argv.remove("--no-evidence")
    require_no_stubs = "--require-no-stubs" in sys.argv
    if require_no_stubs:
        sys.argv.remove("--require-no-stubs")
    if len(sys.argv) < 3 or sys.argv[1] != "--project":
        print(__doc__)
        return 1
    project = Project(Path(sys.argv[2]).resolve())
    inv = read_json(project.inventory, "inventory")
    b = read_json(project.bindings, "bindings")
    report = []

    def emit(n, name, level, detail):
        report.append({"check": n, "name": name, "level": level, "detail": detail})
        print(f"[{n:>2}] {name:<22} {level:<5} {detail}")

    # resources
    trees = {}
    for f in sorted(project.resources.glob("*")):
        if f.suffix in (".bpmn", ".dmn"):
            trees[f.name] = parse_safe(f)
    ids = {el.get("id") for t in trees.values() for el in t.getroot().iter() if isinstance(el.tag, str) and el.get("id")}

    # 1 staleness
    stale = [s["file"] for s in inv["meta"]["sources"]
             if not (project.root / s["file"]).is_file() or sha256_file(project.root / s["file"]) != s["sha256"]]
    # the ORIGINAL C7 input is read-only: it must still hash exactly as when it was inventoried
    touched, origin = [], Path(inv["meta"].get("sourceRoot", ""))
    if origin.exists() and inv["meta"].get("inputHashes"):
        from c7_inventory import source_hashes
        now, then = source_hashes(origin), inv["meta"]["inputHashes"]
        touched = sorted({k for k in then if now.get(k) != then[k]} | (set(now) - set(then)))
    if touched:
        emit(1, "STALENESS", "ERROR", f"the C7 input is read-only but changed since inventory: {touched[:10]} "
             "(restore it; ask the user instead of editing C7, then write the fix on the C8 side)")
    else:
        emit(1, "STALENESS", "ERROR" if stale else "PASS",
             f"changed: {stale}" if stale else f"{len(inv['meta']['sources'])} snapshot files unchanged; C7 input untouched")

    # 2 element coverage
    maps = {m["c7NodeId"]: m for m in b.get("elementMappings", [])}
    elements = [n for n in inv["nodes"] if n["type"] == "element" and n["bpmnType"] != "sequenceFlow"]
    missing = [n["id"] for n in elements if n["id"] not in maps or maps[n["id"]]["status"] == "pending"]
    blocked = [k for k, m in maps.items() if m["status"] == "blocked"]
    emit(2, "ELEMENT COVERAGE", "ERROR" if missing or blocked else "PASS",
         f"unmapped: {missing[:10]} blocked: {blocked[:10]}" if missing or blocked else f"{len(elements)} C7 elements mapped")

    # 3 id preservation
    removed = {m["elementId"] for m in maps.values() if m["status"] == "removed"}
    lost = [n["elementId"] for n in elements if n["elementId"] not in ids and n["elementId"] not in removed]
    lost += [n["processId"] for n in inv["nodes"] if n["type"] == "process" and n["processId"] not in ids]
    lost += [n["decisionId"] for n in inv["nodes"] if n["type"] == "decision" and n["decisionId"] not in ids]
    msg_names = {m.get("name") for t in trees.values() for m in t.getroot().iter(q("bpmn", "message"))}
    lost += [f"message:{n['name']}" for n in inv["nodes"] if n["type"] == "message" and n.get("name") and n["name"] not in msg_names]
    codes = {e.get("errorCode") for t in trees.values() for e in t.getroot().iter(q("bpmn", "error"))}
    lost += [f"errorCode:{n['errorCode']}" for n in inv["nodes"] if n["type"] == "error" and n.get("errorCode") and n["errorCode"] not in codes]
    emit(3, "ID PRESERVATION", "ERROR" if lost else "PASS", f"missing: {lost[:15]}" if lost else "process, element, decision ids, message names and error codes preserved")

    # 4 residue
    residue = []
    for name, t in trees.items():
        text = etree.tostring(t).decode()
        if "camunda.org/schema/1.0/bpmn" in text or "camunda.org/schema/1.0/dmn\"" in text and "camunda:" in text:
            residue.append(f"{name}: camunda namespace")
        residue += [f"{name}: JUEL at {el.get('id') or local_name(el.tag)}: {why}" for el, why in juel_residue(t.getroot())]
        for el in t.getroot().iter():
            if not isinstance(el.tag, str) or local_name(el.tag) in ("header", "documentation"):
                continue
            lang = (el.get("expressionLanguage") or el.get("language") or "").lower()
            if lang and "feel" not in lang and "xpath" not in lang:
                residue.append(f"{name}: language '{lang}'")
    emit(4, "NO C7 RESIDUE", "ERROR" if residue else "PASS", f"{residue[:10]}" if residue else "no camunda:, JUEL or non-FEEL languages")

    # 5/6 job types vs workers
    used = {}
    for name, t in trees.items():
        for el in t.getroot().iter(f"{{{Z}}}taskDefinition", f"{{{Z}}}executionListener", f"{{{Z}}}taskListener"):
            if el.get("type"):
                used.setdefault(el.get("type"), name)
    workers = {}
    for f in iter_files(project.app) if project.app.is_dir() else []:
        if f.suffix == ".java" and "test" not in [p.lower() for p in f.parts]:
            src = f.read_text(encoding="utf-8", errors="replace")
            for m in JOBWORKER.finditer(src):
                tm = re.search(r'type\s*=\s*"([^"]+)"', m.group(1))
                workers[tm.group(1) if tm else m.group(2)] = f.relative_to(project.root).as_posix()
    jb = {j["jobType"]: j for j in b.get("jobTypeBindings", [])}
    no_worker = [jt for jt in used if not jt.startswith("io.camunda:") and jt not in workers
                 and jb.get(jt, {}).get("status") != "connector"]
    not_impl = [jt for jt in used if jb.get(jt, {}).get("status") not in ("implemented", "connector", "stub") and not jt.startswith("io.camunda:")]
    emit(5, "JOB TYPE COVERAGE", "ERROR" if no_worker or not_impl else "PASS",
         f"no @JobWorker: {no_worker} | binding not implemented: {not_impl}" if no_worker or not_impl else f"{len(used)} job types have workers")
    stubs = [jt for jt in used if jb.get(jt, {}).get("status") == "stub"]
    extra = [w for w in workers if w not in used]
    emit(6, "REVERSE WORKERS", "ERROR" if extra or (stubs and require_no_stubs) else ("WARN" if stubs else "PASS"),
         f"workers without a job type in resources: {extra}" if extra else (f"stub workers (TODO business logic): {stubs}" if stubs else "every worker is used"))

    # 7 decisions
    decisions = {el.get("id") for t in trees.values() for el in t.getroot().iter("{https://www.omg.org/spec/DMN/20191111/MODEL/}decision")}
    called = [cd.get("decisionId") for t in trees.values() for cd in t.getroot().iter(f"{{{Z}}}calledDecision")]
    bad = [d for d in called if d not in decisions]
    emit(7, "DECISIONS", "ERROR" if bad else "PASS", f"missing decisions: {bad}" if bad else f"{len(called)} business rule task(s) resolve")

    # 8 forms
    undecided = [fb["owner"] for fb in b.get("formBindings", []) if fb["decision"] == "pending" or (fb["decision"] != "no-form" and not fb.get("accepted"))]
    form_ids = {json.loads(p.read_text(encoding="utf-8")).get("id") for p in project.resources.glob("*.form")}
    linked = [fd.get("formId") for t in trees.values() for fd in t.getroot().iter(f"{{{Z}}}formDefinition") if fd.get("formId")]
    dangling = [f for f in linked if f not in form_ids]
    owners = {n["owner"] for n in inv["nodes"] if n["type"] == "form" and n["surface"] != "none"}
    no_binding = sorted(owners - {fb["owner"] for fb in b.get("formBindings", [])})
    emit(8, "FORMS", "ERROR" if undecided or dangling or no_binding else "PASS",
         f"undecided: {undecided} dangling: {dangling} no binding: {no_binding}" if undecided or dangling or no_binding else f"{len(linked)} form link(s) resolve")

    # 9 scenarios / tests
    scen = b.get("testScenarios", [])
    executable = [n["processId"] for n in inv["nodes"] if n["type"] == "process" and n.get("isExecutable")]
    without = [p for p in executable if not any(s["processId"] == p for s in scen)]
    ends = {el.get("id") for t in trees.values() for el in t.getroot().iter(q("bpmn", "endEvent"))
            if el.getparent().tag == q("bpmn", "process")}
    covered_end = {e for s in scen for e in s.get("expectedEndEventIds", []) + s.get("coveredElementIds", [])}
    waivers = b.get("scenarioWaivers", [])
    bad_waivers = sorted(str(w.get("elementId")) for w in waivers if not str(w.get("reason", "")).strip())
    waived = {w.get("elementId") for w in waivers if str(w.get("reason", "")).strip()}
    unreached = sorted(ends - covered_end - waived)
    evidence = project.migration / f"{project.slug}-runtime-evidence.json"
    failed = []
    if evidence.is_file():
        ev = json.loads(evidence.read_text(encoding="utf-8"))
        failed = [r["scenarioId"] for r in ev.get("results", []) if r.get("status") != "passed"]
    level = "ERROR" if without or failed or unreached or bad_waivers else ("WARN" if not evidence.is_file() else "PASS")
    emit(9, "SCENARIOS", level, f"processes without scenario: {without} | failed runs: {failed} | end events not covered: {unreached}"
         + (f" | waivers without reason: {bad_waivers}" if bad_waivers else "")
         + ("" if evidence.is_file() else " | no runtime evidence yet"))

    # 10 findings + open items
    findings = list(inv["findings"])
    conv = project.converter_dir / "findings.json"
    if conv.is_file():
        findings += json.loads(conv.read_text(encoding="utf-8"))["findings"]
    closed = {r["findingId"] for r in b.get("findingResolutions", []) if r["verdict"] in CLOSED}
    open_f = [f["id"] for f in findings if f["severity"] in ("TASK", "BLOCKER") and f["id"] not in closed]
    blocked_items = [o["id"] for o in b.get("openItems", []) if o["status"] == "blocked"]
    emit(10, "FINDINGS", "ERROR" if open_f or blocked_items else "PASS",
         f"unresolved TASK/BLOCKER: {open_f[:15]}{'…' if len(open_f) > 15 else ''} blocked items: {blocked_items}" if open_f or blocked_items
         else "all TASK/BLOCKER findings resolved")

    # 11 recorded validation evidence (skipped with --no-evidence)
    if not no_evidence:
        g = gate(project)
        bad = [f"{r['check']}:{r['state']}" for r in g["rows"] if r["state"] != "ok"]
        emit(11, "EVIDENCE", "PASS" if g["status"] == "READY" else "ERROR",
             "all required checks recorded, green and fresh" if g["status"] == "READY"
             else f"not READY (missing/failed/stale/corrupt): {bad}")

    out = project.migration / f"{project.slug}-parity-report.jsonl"
    out.write_text("".join(json.dumps(r) + "\n" for r in report), encoding="utf-8")
    errors = [r for r in report if r["level"] == "ERROR"]
    print(f"\nParity check: {'PASSED' if not errors else 'FAILED'} ({len(errors)} error(s)); report {out}")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
