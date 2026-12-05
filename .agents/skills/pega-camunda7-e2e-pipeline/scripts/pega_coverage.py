"""
pega_coverage.py  --  completeness of a Pega-to-Camunda migration: every Pega workflow, step and edge has exactly one matrix row,
and every migrated row is in the BPMN and proven by an executed, passing test.

Inputs (all inside the repository's data folders, nothing is guessed):
  --pega-graph  BRD/<slug>/pega-graph.json                                     the Pega application graph (.claude/skills/orkest-core/scripts/pega_graph.py)
  --mapping     projects/<slug>/requirements/<slug>-pega-mapping.json          the matrix, schema pega_mapping_schema.json
  --bindings    projects/<slug>/requirements/<slug>-design-bindings.json       testScenarios[]
  BPMN          camunda7: projects/<slug>/backend/src/main/resources/ (processes/*.bpmn); camunda8: projects/<slug>/resources/**/*.bpmn
  results       camunda7: backend/target/surefire-reports (scenario testClass / testMethod)
                camunda8: projects/<slug>/<slug>-test-results.json, written by an executed Camunda Process Test run for the BPMN as it is now

pegaId: the workflow id for a workflow; '<workflow id>/<node id>' for a step; '<workflow id>/<edge id>' for an edge (node and edge ids repeat
across workflows). Rows are required for every workflow, every node and every edge that carries a condition (`--all-edges`: every edge).

Rules (.claude/skills/pega-camunda7-e2e-pipeline/references/stage-tests-pega-coverage.md):
  mapped       the BPMN element exists and names the pegaId in its documentation; testId names a testScenarios[] entry that covers the element;
               tests phase: that scenario executed and passed
  deviation    as mapped, plus a stated reason and a scenario that carries a purpose or assertions
  unsupported  a reason, no element, no test; reported as a warning, never dropped

Usage:
    python .claude/skills/pega-camunda7-e2e-pipeline/scripts/pega_coverage.py --project projects/<slug> [--target camunda7|camunda8] [--phase code|tests|all]
Writes <project>/<slug>-pega-coverage-report.json (counts: mapped, deviation, unsupported, failing, withoutTest).
Exit code: 1 on any ERROR, 0 on WARN-only or clean.
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

sys.path.insert(0, str(_SKILLS / "camunda7-e2e-pipeline" / "scripts"))
import graph_common as gc  # noqa: E402
import project_paths as pp  # noqa: E402
import c7_project as cp  # noqa: E402
import pega_graph as pg  # noqa: E402

SCHEMA = Path(__file__).resolve().parent / "pega_mapping_schema.json"
RESULTS_RUNNER = "camunda-process-test"
PASSED = ("passed", "pass", "ok", "success")


def report_name(slug):
    return f"{slug}-pega-coverage-report.json"


def expected_rows(graph: dict, all_edges: bool) -> dict[str, tuple[str, str]]:
    """pegaId -> (kind, label) for everything the graph says must have a row."""
    out = {}
    for w in graph["workflows"]:
        wid = w.get("id", "")
        out[wid] = ("workflow", w.get("display_name") or w.get("flow_name") or wid)
        for n in w["nodes"]:
            out[f"{wid}/{n.get('id')}"] = ("step", n.get("display_name") or n.get("id"))
        for e in w["edges"]:
            if all_edges or e.get("condition"):
                out[f"{wid}/{e.get('id')}"] = ("edge", f"{e.get('from')} -> {e.get('to')}")
    return out


class Findings:
    def __init__(self):
        self.errors: list[str] = []
        self.warnings: list[str] = []

    def error(self, msg):
        self.errors.append(msg)

    def warn(self, msg):
        self.warnings.append(msg)


def load_models(root: Path, target: str):
    """({element id: (Bpmn, element)}, [Bpmn]) of the project's deployable BPMN."""
    if target == "camunda7":
        be = cp.Backend(root)
        return be.element_index(), be.bpmn, be
    files = sorted((root / pp.RESOURCES_DIR).rglob("*.bpmn"))  # subfolders too, as graph_check and the quality gate read them
    models = [cp.Bpmn(p, p.name) for p in files]
    index = {}
    for b in models:
        if b.root is None:
            continue
        for p in b.processes:
            index.setdefault(p.get("id"), (b, p))
        for _, el in b.elements():
            index.setdefault(el.get("id"), (b, el))
    return index, models, None


def executed(target, root, slug, be, models, scenarios, f: Findings):
    """scenarioId -> 'passed'|'failed'|'skipped'|'missing', reporting a results source that cannot count as proof."""
    status: dict[str, str] = {}
    if target == "camunda7":
        results = be.surefire_results()
        if results is None:
            f.error("No surefire reports under backend/target/surefire-reports: run `mvn test` in backend; a declared test is not proof")
            return {s["scenarioId"]: "missing" for s in scenarios}
        for s in scenarios:
            cls = s.get("testClass")
            found = cp.scenario_statuses(results, cls, s.get("testMethod")) if cls else []
            status[s["scenarioId"]] = ("missing" if not found else "failed" if "failed" in found else "skipped" if "skipped" in found else "passed")
        return status
    path = root / f"{slug}-test-results.json"
    if not path.is_file():
        f.error(f"{path.name} not found: run the Camunda Process Test suite (`mvn test`); a declared test is not proof")
        return {s["scenarioId"]: "missing" for s in scenarios}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as exc:
        f.error(f"{path.name} is not valid JSON: {exc}")
        return {s["scenarioId"]: "missing" for s in scenarios}
    run = data.get("run") if isinstance(data, dict) else None
    if not isinstance(run, dict) or run.get("runner") != RESULTS_RUNNER or not run.get("executedAt") or not run.get("resources"):
        f.error(f"{path.name} was not produced by an executed run (need run.runner={RESULTS_RUNNER}, run.executedAt and run.resources with the SHA-256 of each process file)")
        return {s["scenarioId"]: "missing" for s in scenarios}
    for b in models:
        if run["resources"].get(b.path.name) != gc.sha256_file(b.path):
            f.error(f"{path.name} is stale: {b.path.name} changed since the recorded run; re-run `mvn test`")
            return {s["scenarioId"]: "missing" for s in scenarios}
    entries = data.get("results") or {}
    for s in scenarios:
        entry = entries.get(s["scenarioId"])
        raw = entry.get("status") if isinstance(entry, dict) else entry
        status[s["scenarioId"]] = "missing" if entry is None else "passed" if str(raw).lower() in PASSED else "failed"
    return status


def element_scope(el) -> set[str]:
    """The element's id and the ids of everything inside it (a process or subprocess is proven by any path through it)."""
    return {e.get("id") for e in el.iter() if e.get("id")}


def check_rows(rows, expected, index, scenarios, results, phase, f: Findings):
    """Per-row findings; returns (counts, unsupported list, failing ids, rows without a test)."""
    by_id: dict[str, dict] = {}
    for row in rows:
        if row["pegaId"] in by_id:
            f.error(f"{row['pegaId']}: more than one row")
        by_id.setdefault(row["pegaId"], row)
    for pid, (kind, label) in sorted(expected.items()):
        if pid not in by_id:
            f.error(f"{pid}: the Pega {kind} '{label}' has no row in the matrix")
    for pid, row in by_id.items():
        if pid not in expected:
            f.error(f"{pid}: row names no Pega workflow, step or edge of the graph (an invented row)")
        elif expected[pid][0] != row["kind"]:
            f.error(f"{pid}: the graph says this is a {expected[pid][0]}, the row says {row['kind']}")
    scenario_by_id = {s["scenarioId"]: s for s in scenarios}
    unsupported, failing, without_test = [], [], []
    for pid, row in sorted(by_id.items()):
        if row["status"] == "unsupported":
            f.warn(f"{pid}: unsupported ({row['reason']})")
            unsupported.append({"pegaId": pid, "reason": row["reason"]})
            continue
        found = index.get(row["bpmnElementId"])
        if found is None:
            f.error(f"{pid}: BPMN element '{row['bpmnElementId']}' does not exist in any model")
            continue
        el = found[1]
        if pid not in cp.documentation(el):
            f.error(f"{pid}: element '{row['bpmnElementId']}' does not name the pegaId in its bpmn:documentation")
        test_id = row.get("testId")
        if not test_id:
            without_test.append(pid)
            (f.warn if phase == gc.PHASE_CODE else f.error)(f"{pid}: no testId; a mapped row needs an executed scenario that passes through '{row['bpmnElementId']}'")
            continue
        scenario = scenario_by_id.get(test_id)
        if scenario is None:
            f.error(f"{pid}: testId '{test_id}' names no testScenarios[] entry in the design bindings")
            failing.append(pid)
            continue
        covered = set(scenario["coveredBpmnElementIds"]) | set(scenario["coveredSequenceFlowIds"])
        if not covered & element_scope(el):
            f.error(f"{pid}: scenario '{test_id}' does not cover '{row['bpmnElementId']}'")
            failing.append(pid)
        if row["status"] == "deviation" and not (scenario.get("purpose") or scenario.get("assertions")):
            f.error(f"{pid}: a deviation needs a scenario that states the difference in its purpose or assertions; '{test_id}' has neither")
        if scenario.get("pegaIds") is not None and pid not in scenario["pegaIds"]:
            f.warn(f"{pid}: scenario '{test_id}' does not list it in pegaIds")
        if results is not None and (outcome := results.get(test_id, "missing")) != "passed":
            f.error(f"{pid}: scenario '{test_id}' {'did not run' if outcome == 'missing' else outcome} in the executed results")
            failing.append(pid)
    counts = {
        "workflows": sum(1 for k, _ in expected.values() if k == "workflow"),
        "steps": sum(1 for k, _ in expected.values() if k == "step"),
        "edges": sum(1 for k, _ in expected.values() if k == "edge"),
        "rows": len(rows),
        "mapped": sum(1 for r in by_id.values() if r["status"] == "mapped"),
        "deviation": sum(1 for r in by_id.values() if r["status"] == "deviation"),
        "unsupported": len(unsupported),
        "failing": len(set(failing)),
        "withoutTest": len(without_test),
    }
    return counts, unsupported, sorted(set(failing)), without_test


def main():
    ap = argparse.ArgumentParser(description="Pega-to-Camunda mapping coverage.")
    ap.add_argument("--project", required=True, help="Project directory (projects/<slug>)")
    ap.add_argument("--target", choices=("camunda7", "camunda8"), default="camunda7")
    ap.add_argument("--phase", choices=gc.PHASES, default="all",
                    help="code: rows, BPMN and declared scenarios; tests: also the executed results; all (default) = tests")
    ap.add_argument("--pega-graph", help="default: BRD/<slug>/pega-graph.json")
    ap.add_argument("--mapping", help="default: <project>/requirements/<slug>-pega-mapping.json")
    ap.add_argument("--bindings", help="default: <project>/requirements/<slug>-design-bindings.json")
    ap.add_argument("--all-edges", action="store_true", help="require a row for every edge, not only for edges with a condition")
    args = ap.parse_args()

    root = Path(args.project).resolve()
    slug = root.name
    if not gc.SCHEMA_VALIDATION:
        print("ERROR: the jsonschema package is missing, so the matrix cannot be validated: install .claude/skills/orkest-core/scripts/requirements.txt", file=sys.stderr)
        return 1
    graph_path = Path(args.pega_graph) if args.pega_graph else gc.BRD_DIR / slug / "pega-graph.json"
    mapping_path = Path(args.mapping) if args.mapping else root / pp.REQUIREMENTS_DIR / f"{slug}-pega-mapping.json"
    bindings_path = Path(args.bindings) if args.bindings else root / pp.REQUIREMENTS_DIR / f"{slug}-design-bindings.json"
    if not pg.is_pega_graph(graph_path):
        print(f"ERROR: {graph_path} is not a readable Pega application graph", file=sys.stderr)
        return 1
    graph = json.loads(graph_path.read_text(encoding="utf-8"))
    mapping = gc.load_json(mapping_path, "pega mapping")
    bindings = gc.load_json(bindings_path, "design-bindings")
    problems = gc.validate_schema(mapping, SCHEMA)
    if problems:
        print(f"ERROR: {mapping_path.name} does not match pega_mapping_schema.json:", file=sys.stderr)
        for p in problems[:10]:
            print(f"  - {p}", file=sys.stderr)
        return 1

    f = Findings()
    if mapping["meta"]["slug"] != slug:
        f.error(f"The matrix is for '{mapping['meta']['slug']}', the project is '{slug}'")
    if mapping["meta"]["pegaGraphSha256"] != gc.sha256_file(graph_path):
        f.error("The Pega graph changed since the matrix was written (pegaGraphSha256 differs); re-review the matrix against the graph")
    index, models, be = load_models(root, args.target)
    for b in models:
        if b.error:
            f.error(f"{b.path.name} is not well-formed XML: {b.error}")
    if not index:
        f.error(f"No BPMN model found for target {args.target}")
    scenarios = bindings.get("testScenarios", [])
    phase = gc.PHASE_CODE if args.phase == gc.PHASE_CODE else gc.PHASE_TESTS
    results = executed(args.target, root, slug, be, models, scenarios, f) if phase == gc.PHASE_TESTS else None

    expected = expected_rows(graph, args.all_edges)
    counts, unsupported, failing, without_test = check_rows(mapping["rows"], expected, index, scenarios, results, phase, f)

    ran = ["matrix against pega_mapping_schema.json", "matrix slug and Pega graph hash", "models well-formed", "a row for every workflow, step and condition edge",
           "BPMN element exists and names the pegaId", "declared scenarios cover each row"]
    skipped = []
    if phase == gc.PHASE_TESTS:
        ran.append("executed scenario results")
    else:
        skipped.append({"check": "executed scenario results", "reason": "runs in --phase tests, after the security review"})
    if not args.all_edges:
        skipped.append({"check": "rows for edges without a condition", "reason": "--all-edges was not given"})
    print(f"Project : {args.project} ({args.target}, phase {args.phase})")
    print("Checks that RAN: " + "; ".join(ran))
    print("Checks SKIPPED : " + ("; ".join(f"{x['check']} ({x['reason']})" for x in skipped) or "none"))
    print("Counts  : " + ", ".join(f"{k} {v}" for k, v in counts.items()))
    for w in f.warnings:
        print(f"  WARN  {w}")
    for e in f.errors:
        print(f"  ERROR {e}")
    out = root / report_name(slug)
    out.write_text(json.dumps({
        "slug": slug, "target": args.target, "phase": args.phase, "checkedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "pegaGraphSha256": gc.sha256_file(graph_path), "counts": counts, "unsupported": unsupported, "failing": failing,
        "withoutTest": without_test, "errors": f.errors, "warnings": f.warnings,
        "checksRan": ran, "checksSkipped": skipped,
    }, indent=2) + "\n", encoding="utf-8")
    print(f"\nReport: {out}")
    print(f"RESULT: {'FAILED' if f.errors else 'PASSED'} ({len(f.errors)} error(s), {len(f.warnings)} warning(s))")
    return 1 if f.errors else 0


if __name__ == "__main__":
    sys.exit(main())
