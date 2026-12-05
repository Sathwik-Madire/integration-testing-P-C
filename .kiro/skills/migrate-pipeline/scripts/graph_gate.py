#!/usr/bin/env python3
"""
graph_gate.py -- the evidence gate of the migration's `inventory-graph` stage (what `engine.js complete --stage inventory-graph` runs).

    python .claude/skills/migrate-pipeline/scripts/graph_gate.py --project projects/<slug>

The Camunda 7 inventory (`migration/<slug>-c7-inventory.json`, written by c7_inventory.py) is the project's graph: every process, step,
form, error and class is a node, every flow, form use and implementation link an edge. The gate checks that this graph can be trusted
before the assessment is written from it:

  parses        the inventory is JSON with a `nodes` list and an `edges` list
  has_process   at least one process node (without one there is nothing to migrate)
  ids_unique    no two nodes share an id
  edges_linked  every edge starts and ends at a node that exists
  steps_owned   every step of a process belongs to a process node that exists

Prints one `check:state  detail` row per check, the counts, and exits 0 only when every check passed. It reads, never writes.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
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
from c7c8.common import Project, configure_stdio, require_project  # noqa: E402

MAX_LISTED = 5


def _row(check: str, problems: list[str], ok_detail: str) -> dict:
    if not problems:
        return {"check": check, "state": "ok", "detail": ok_detail}
    shown = "; ".join(problems[:MAX_LISTED])
    more = f" (and {len(problems) - MAX_LISTED} more)" if len(problems) > MAX_LISTED else ""
    return {"check": check, "state": "failed", "detail": shown + more}


def evaluate(project: Project) -> dict:
    """The rows of the gate and the verdict, from the inventory file. Never raises for a bad file: that is a failed row."""
    try:
        raw = json.loads(project.inventory.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        return {"rows": [{"check": "parses", "state": "failed", "detail": f"{project.inventory.name} could not be read ({error})"}], "counts": {}, "status": "NOT READY"}
    if not isinstance(raw, dict) or not isinstance(raw.get("nodes"), list) or not isinstance(raw.get("edges"), list):
        return {"rows": [{"check": "parses", "state": "failed", "detail": "the inventory has no `nodes` list and `edges` list"}], "counts": {}, "status": "NOT READY"}

    nodes = [n for n in raw["nodes"] if isinstance(n, dict) and isinstance(n.get("id"), str)]
    edges = [e for e in raw["edges"] if isinstance(e, dict)]
    ids = [n["id"] for n in nodes]
    known = set(ids)
    counts = Counter(str(n.get("type")) for n in nodes)
    process_ids = {str(n.get("processId")) for n in nodes if n.get("type") == "process"}

    duplicates = sorted(i for i, c in Counter(ids).items() if c > 1)
    dangling = [f"{e.get('from')} -> {e.get('to')}" for e in edges if e.get("from") not in known or e.get("to") not in known]
    orphans = [str(n["id"]) for n in nodes if n.get("type") == "element" and str(n.get("processId")) not in process_ids]

    rows = [
        {"check": "parses", "state": "ok", "detail": f"{len(nodes)} nodes, {len(edges)} edges"},
        _row("has_process", [] if counts.get("process", 0) > 0 else ["no process node: nothing to migrate"], f"{counts.get('process', 0)} process(es)"),
        _row("ids_unique", [f"duplicate id {d}" for d in duplicates], "every node id is unique"),
        _row("edges_linked", [f"edge {d} has no node at one end" for d in dangling], "every edge joins two nodes"),
        _row("steps_owned", [f"{o} has no process" for o in orphans], "every step belongs to a process"),
    ]
    ok = all(r["state"] == "ok" for r in rows)
    return {"rows": rows, "counts": dict(counts), "status": "READY" if ok else "NOT READY"}


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--project", required=True)
    args = ap.parse_args(argv)
    report = evaluate(require_project(Project(Path(args.project))))
    for r in report["rows"]:
        print(f"{r['check']}:{r['state']}  {r['detail']}")
    if report["counts"]:
        print("Graph: " + ", ".join(f"{n} {t}" for t, n in sorted(report["counts"].items())))
    print(report["status"])
    return 0 if report["status"] == "READY" else 1


if __name__ == "__main__":
    sys.exit(main())
