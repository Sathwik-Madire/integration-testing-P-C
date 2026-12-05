"""
graph_query.py  --  Stage-specific read-only query API for the Kogito Knowledge Graph (schema v1.0)

Cross-file queries need --bindings <path>.

Usage examples:
    G="--graph projects/<slug>/requirements/<slug>-req-graph.json"
    B="--bindings projects/<slug>/requirements/<slug>-design-bindings.json"

    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G summary
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G --check-staleness
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G open-questions --filter severity=blocking
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G $B phase1-pending                # Stage 2 Phase 1 gate (integration matrix)
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G $B effective-capability-flags    # Stage 2 Phase 2 skill resolution
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G $B unbound-steps                 # Stage 2 submission gate
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G $B integration-bindings --format table
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G $B test-coverage --format gaps --include-sequence-flows
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G actors | steps | decisions | integrations
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G integration-search --keyword rest
    python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py $G conflicts | capabilities
"""
import argparse
import json
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import graph_common as gc  # noqa: E402


# ------------------------------------------------------------------ staleness / questions
def cmd_check_staleness(graph):
    stale = gc.check_staleness(graph)
    if stale:
        print("STALE")
        for s in stale:
            print(f"  {s}")
        return 1
    print("FRESH")
    return 0


def cmd_open_questions(graph, severity=None):
    nodes = gc.nodes_of(graph, "open-question")
    if severity:
        nodes = [n for n in nodes if n.get("severity") == severity]
    if not nodes:
        print("No open questions matching filter.")
        return 0
    gc.print_table([{"id": n["id"], "severity": n["severity"], "status": n["resolutionStatus"], "text": n["text"][:80]} for n in nodes],
                    ["id", "severity", "status", "text"])
    return 0


# ------------------------------------------------------------------ Stage 2 gates
# What a binding must name, per mechanism, for the Java side and the model to be checked against each other.
REQUIRED_BY_MECHANISM = {
    "service-bean": ("javaClass", "operation"),
    "rest-client": ("javaClass", "operation"),
    "work-item-handler": ("handlerClass", "taskName"),
    "rest-work-item": ("taskName",),
    "messaging": (),
}


def cmd_phase1_pending(graph, bindings):
    """Exit 1 unless every integration node has a fully resolved binding: a recorded decisionReason, the BPMN
    element, and the Java class and operation (or handler class and task name) its mechanism needs."""
    by_node = {b["integrationNodeId"]: b for b in bindings.get("integrationBindings", [])}
    problems = []
    for n in gc.nodes_of(graph, "integration"):
        b = by_node.get(n["id"])
        if b is None:
            problems.append((n["id"], "no integrationBinding"))
            continue
        if not b.get("decisionReason"):
            problems.append((n["id"], "no decisionReason (why this mechanism)"))
        if not b.get("bpmnElementId"):
            problems.append((n["id"], "no bpmnElementId"))
        for field in REQUIRED_BY_MECHANISM.get(b["mechanism"], ()):
            if not b.get(field):
                problems.append((n["id"], f"{b['mechanism']} binding has no {field}"))
    if problems:
        print(f"PHASE1-INCOMPLETE: {len(problems)} issue(s):")
        for nid, why in problems:
            print(f"  - {nid}: {why}")
        return 1
    print(f"PHASE1-COMPLETE: all {len(gc.nodes_of(graph, 'integration'))} integration node(s) resolved.")
    return 0


def cmd_effective_capability_flags(graph, bindings):
    """Two-layer merge: req-graph.capabilityFlags -> bindings.capabilityOverrides."""
    base = dict(graph.get("capabilityFlags", {}))
    overrides = dict(bindings.get("capabilityOverrides", {}))
    print(json.dumps({"layer1_req_graph": base, "layer2_overrides": overrides, "effective": {**base, **overrides}}, indent=2))
    return 0


def cmd_unbound_steps(graph, bindings):
    """Stage 2 submission gate. Exit 1 if a step has no stepBinding, or a blocking open question is
    still unresolved (a bindings.openQuestionResolutions[] entry resolves it; the graph is immutable)."""
    bound = {b["stepNodeId"]: b for b in bindings.get("stepBindings", [])}
    missing = [n["id"] for n in gc.nodes_of(graph, "step") if n["id"] not in bound]
    if missing:
        print(f"UNBOUND: {len(missing)} step(s) have no stepBinding entry:")
        for s in missing:
            print(f"  - {s}")
        return 1
    resolved = {r["questionNodeId"] for r in bindings.get("openQuestionResolutions", [])}
    blocking = [n for n in gc.nodes_of(graph, "open-question")
                if n["severity"] == "blocking" and n["resolutionStatus"] == "unresolved" and n["id"] not in resolved]
    if blocking:
        print(f"BLOCKED: {len(blocking)} unresolved blocking open-question(s) — approval cannot proceed:")
        for n in blocking:
            print(f"  - {n['id']}: {n['text'][:100]}")
        return 1
    pending = [b for b in bound.values() if b.get("status") == "pending-user-input"]
    print(f"SUBMISSION-READY: {len(bound) - len(pending)} bound, {len(pending)} pending-user-input (warning, not error).")
    for b in pending:
        print(f"  PENDING: {b['stepNodeId']} — {b.get('notes', '')}")
    return 0


# ------------------------------------------------------------------ listings
_NODE_COMMANDS = {"actors": "actor", "steps": "step", "decisions": "decision", "integrations": "integration"}
_TABLE_KEYS = {
    "actor": ["id", "label", "actorKind", "resolutionStatus"],
    "step": ["id", "seq", "summary", "structure", "waitsFor", "requiresHuman", "resolutionStatus"],
    "decision": ["id", "label", "classification", "resolutionStatus"],
    "integration": ["id", "protocol", "direction", "targetSystem", "pathHint"],
}


def cmd_nodes_by_type(graph, node_type, fmt="table", filters=None):
    nodes = gc.nodes_of(graph, node_type)
    for k, v in (filters or {}).items():
        nodes = [n for n in nodes if str(n.get(k, "")) == v]
    if fmt == "ids-only":
        for n in nodes:
            print(n["id"])
        return 0
    if fmt == "json":
        print(json.dumps(nodes, indent=2))
        return 0
    if not nodes:
        print(f"No {node_type} nodes found.")
        return 0
    keys = _TABLE_KEYS[node_type]
    gc.print_table([{k: (",".join(n[k]) if isinstance(n.get(k), list) else str(n.get(k, "")))[:80] for k in keys} for n in nodes], keys)
    return 0


def cmd_integration_bindings(graph, bindings, fmt="table"):
    rows = bindings.get("integrationBindings", [])
    if not rows:
        print("No integration bindings found.")
        return 0
    if fmt == "json":
        print(json.dumps(rows, indent=2))
        return 0
    targets = {n["id"]: n.get("targetSystem", "") for n in gc.nodes_of(graph, "integration")}
    keys = ["integrationNodeId", "mechanism", "javaClass", "operation", "handlerClass", "taskName", "bpmnElementId", "targetSystem"]
    gc.print_table([{**{k: r.get(k, "") for k in keys}, "targetSystem": targets.get(r["integrationNodeId"], "")} for r in rows], keys)
    return 0


def cmd_integration_search(graph, keyword, fmt="table"):
    kw = (keyword or "").lower()
    nodes = [n for n in gc.nodes_of(graph, "integration")
             if any(kw in str(n.get(f, "")).lower() for f in ("protocol", "targetSystem", "pathHint", "direction"))]
    if fmt == "ids-only":
        for n in nodes:
            print(n["id"])
        return 0
    if fmt == "json":
        print(json.dumps(nodes, indent=2))
        return 0
    if not nodes:
        print(f"No integrations matching keyword '{keyword}'.")
        return 0
    gc.print_table([{k: n.get(k, "") for k in ("id", "protocol", "targetSystem", "pathHint")} for n in nodes],
                    ["id", "protocol", "targetSystem", "pathHint"])
    return 0


def cmd_conflicts(graph, fmt="table"):
    nodes = [n for n in graph.get("nodes", []) if n.get("relationship") == "conflicting"]
    if fmt == "ids-only":
        for n in nodes:
            print(n["id"])
        return 0
    if fmt == "json":
        print(json.dumps(nodes, indent=2))
        return 0
    if not nodes:
        print("No conflicting nodes.")
        return 0
    gc.print_table([{"id": n["id"], "type": n["type"], "relatedNodes": ",".join(n.get("relatedNodes", []))} for n in nodes],
                    ["id", "type", "relatedNodes"])
    return 0


# ------------------------------------------------------------------ test coverage / summary
def cmd_test_coverage(graph, bindings, fmt="gaps", include_flows=False):
    """Step coverage from the graph. Sequence flows live in the BPMN, so the flows scenarios claim are listed
    here and checked against the model by graph_check.py."""
    scenarios = bindings.get("testScenarios", [])
    covered_steps = {i for s in scenarios for i in s.get("coveredStepNodeIds", [])}
    covered_flows = {i for s in scenarios for i in s.get("coveredSequenceFlowIds", [])}
    covered_elements = {i for s in scenarios for i in s.get("coveredBpmnElementIds", [])}
    uncovered = [n["id"] for n in gc.nodes_of(graph, "step") if n["id"] not in covered_steps]
    if fmt == "json":
        print(json.dumps({"coveredStepNodeIds": sorted(covered_steps), "uncoveredStepNodeIds": uncovered,
                          "coveredBpmnElementIds": sorted(covered_elements),
                          "coveredSequenceFlowIds": sorted(covered_flows) if include_flows else []}, indent=2))
        return 0
    if uncovered:
        print(f"UNCOVERED STEPS ({len(uncovered)}): {uncovered}")
    else:
        print("All step nodes covered by test scenarios.")
    if include_flows:
        print(f"Covered sequence flow IDs ({len(covered_flows)}): {sorted(covered_flows)}")
        print("(graph_check.py compares these with the sequence flows in the BPMN files)")
    return 1 if uncovered else 0


def cmd_summary(graph, bindings=None):
    meta = graph.get("meta", {})
    by_type = {}
    for n in graph.get("nodes", []):
        by_type[n["type"]] = by_type.get(n["type"], 0) + 1
    print(f"Schema    : {meta.get('schemaVersion')} ({meta.get('engine')})")
    print(f"Slug      : {meta.get('slug')}\nVersion   : {meta.get('graphVersion')}\nModified  : {meta.get('lastModified')}")
    print(f"Sources   : {len(meta.get('sources', []))}\nNodes     : {by_type}\nEdges     : {len(graph.get('edges', []))}")
    print("\nCapability flags:")
    for k, v in graph.get("capabilityFlags", {}).items():
        print(f"  {k:<28} {v}")
    if bindings:
        print("\nBindings:")
        for k in ("stepBindings", "integrationBindings", "decisionBindings", "openQuestionResolutions", "testScenarios"):
            print(f"  {k:<24}: {len(bindings.get(k, []))}")
    return 0


# ------------------------------------------------------------------ CLI
BINDINGS_REQUIRED = {"phase1-pending", "effective-capability-flags", "integration-bindings", "test-coverage", "unbound-steps"}
COMMANDS = ["open-questions", "phase1-pending", "effective-capability-flags", "integration-bindings", "test-coverage",
            "unbound-steps", "summary", "conflicts", "capabilities", "integration-search", *_NODE_COMMANDS]


def main():
    ap = argparse.ArgumentParser(description="Read-only query API for the Kogito Knowledge Graph (v1.0).")
    ap.add_argument("--graph", required=True, help="Path to <slug>-req-graph.json")
    ap.add_argument("--bindings", help="Path to <slug>-design-bindings.json (required for cross-file queries)")
    ap.add_argument("--check-staleness", action="store_true", help="Re-hash graph sources")
    ap.add_argument("command", nargs="?", choices=COMMANDS)
    ap.add_argument("--filter", help="field=value, e.g. severity=blocking")
    ap.add_argument("--keyword", help="Keyword for integration-search")
    ap.add_argument("--format", default="table", choices=["table", "json", "gaps", "ids-only"])
    ap.add_argument("--include-sequence-flows", action="store_true", help="Include sequence flow coverage in test-coverage output")
    args = ap.parse_args()

    graph = gc.load_json(args.graph, "req-graph")
    if args.check_staleness:
        sys.exit(cmd_check_staleness(graph))
    bindings = gc.load_json(args.bindings, "design-bindings") if args.bindings else None
    cmd = args.command
    if cmd is None:
        ap.print_help()
        sys.exit(0)
    if cmd in BINDINGS_REQUIRED and bindings is None:
        print(f"ERROR: '{cmd}' requires --bindings <path>", file=sys.stderr)
        sys.exit(1)
    filters = {}
    if args.filter and "=" in args.filter:
        k, v = args.filter.split("=", 1)
        filters[k] = v

    if cmd == "open-questions":
        sys.exit(cmd_open_questions(graph, filters.get("severity")))
    if cmd == "phase1-pending":
        sys.exit(cmd_phase1_pending(graph, bindings))
    if cmd == "effective-capability-flags":
        sys.exit(cmd_effective_capability_flags(graph, bindings))
    if cmd == "unbound-steps":
        sys.exit(cmd_unbound_steps(graph, bindings))
    if cmd == "integration-bindings":
        sys.exit(cmd_integration_bindings(graph, bindings, args.format))
    if cmd == "test-coverage":
        sys.exit(cmd_test_coverage(graph, bindings, args.format, args.include_sequence_flows))
    if cmd == "summary":
        sys.exit(cmd_summary(graph, bindings))
    if cmd == "conflicts":
        sys.exit(cmd_conflicts(graph, args.format))
    if cmd == "capabilities":
        print(json.dumps(graph.get("capabilityFlags", {}), indent=2))
        sys.exit(0)
    if cmd == "integration-search":
        if not args.keyword:
            print("ERROR: integration-search requires --keyword", file=sys.stderr)
            sys.exit(1)
        sys.exit(cmd_integration_search(graph, args.keyword, args.format))
    sys.exit(cmd_nodes_by_type(graph, _NODE_COMMANDS[cmd], args.format, filters))


if __name__ == "__main__":
    main()
