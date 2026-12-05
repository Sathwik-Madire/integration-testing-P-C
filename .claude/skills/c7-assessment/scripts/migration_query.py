#!/usr/bin/env python3
"""
migration_query.py -- read-only queries over the inventory, bindings and converter findings.

    python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <inv.json> [--bindings <b.json>] <command> [options]

Commands: summary | findings [--severity S] [--category C] [--source X] | elements [--type T]
          | expressions [--classification C] | java [--role R] | forms | tests | job-types
          | capability-flags | effective-capability-flags | stage-skills --stage <name|stage-N> [--receipt] | unresolved | check-staleness

`stage-skills` resolves the skills of one stage from .claude/skill-manifest.json and the effective capability
flags, and prints the exact list to invoke (required, conditional ON; conditional OFF is shown with the reason).
Run it at the start of every stage so no skill depends on the model remembering the manifest.
With --receipt it also records the list under <project>/.agents/skill-receipts/, which the state engine
requires before it approves or completes that stage.

`unresolved` exits 1 when any TASK/BLOCKER (or WARNING with --strict) finding from the inventory or
the converter has no resolution in bindings.findingResolutions[] (verdict superseded/no-action/
fixed/accepted-risk), or when any openItems[] entry is `blocked`.
`check-staleness` exits 1 when a snapshot file no longer matches its recorded SHA-256.
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import project_paths as pp  # noqa: E402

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
from c7c8.common import read_json, sha256_file  # noqa: E402

MANIFEST = Path(__file__).resolve().parents[4] / ".claude" / "skill-manifest.json"


def stage_skills(stage: str, flags: dict, receipt_dir: Path | None = None) -> int:
    """Prints the skills a stage must use. Exit 2 for an unknown stage. With receipt_dir, records the list the engine's gate looks for."""
    stages = json.loads(MANIFEST.read_text(encoding="utf-8"))["engines"]["migration"]["stages"]
    key = next((k for k, v in stages.items() if stage in (k, v.get("name"))), None)
    if key is None:
        names = ", ".join(f"{k} ({v['name']})" if v.get("name") else k for k, v in stages.items())
        print(f"ERROR: unknown stage '{stage}'. Use one of: {names}", file=sys.stderr)
        return 2
    spec = stages[key]
    on = list(spec["required"]) + [c["skill"] for c in spec["conditional"] if flags.get(c["capability"])]
    print(f"Stage {key}" + (f" ({spec['name']})" if spec.get("name") else ""))
    print("INVOKE with the Skill tool, in this order, BEFORE any work in this stage (one call per skill):")
    for n, skill in enumerate(dict.fromkeys(on), 1):
        why = "required" if skill in spec["required"] else next(f"{c['capability']} = true" for c in spec["conditional"] if c["skill"] == skill and flags.get(c["capability"]))
        print(f"  {n}. {skill}  ({why})")
    off = list({c["skill"]: c for c in spec["conditional"] if not flags.get(c["capability"]) and c["skill"] not in on}.values())
    for c in off:
        print(f"  - not needed: {c['skill']}  ({c['capability']} = false)")
    print(f"Standards: {', '.join(spec['standards']) or 'none'}")
    if receipt_dir is not None and spec.get("name"):
        receipt_dir.mkdir(parents=True, exist_ok=True)
        (receipt_dir / f"{spec['name']}.json").write_text(json.dumps(
            {"stage": spec["name"], "skills": list(dict.fromkeys(on)), "flags": {c["capability"]: bool(flags.get(c["capability"])) for c in spec["conditional"]},
             "at": datetime.now(timezone.utc).isoformat()}, indent=2) + "\n", encoding="utf-8")
        print(f"Receipt written for '{spec['name']}': it records the list above. The engine needs it before this stage is approved or completed. "
              "It shows the list was worked out; it cannot show that each skill was actually invoked.")
    return 0


CLOSED = {"superseded", "no-action", "fixed", "accepted-risk"}


def table(rows, cols):
    if not rows:
        print("(no rows)")
        return
    w = {c: min(max(len(c), *(len(str(r.get(c, ""))) for r in rows)), 70) for c in cols}
    print(" | ".join(c.ljust(w[c]) for c in cols))
    print("-+-".join("-" * w[c] for c in cols))
    for r in rows:
        print(" | ".join(str(r.get(c, "") if r.get(c) is not None else "")[:70].ljust(w[c]) for c in cols))


def all_findings(inv_path: Path, inv: dict) -> list[dict]:
    out = list(inv["findings"])
    conv = inv_path.parent / "converter" / "findings.json"
    if conv.is_file():
        out += json.loads(conv.read_text(encoding="utf-8"))["findings"]
    gate = inv_path.parent / f"{inv['meta']['slug']}-quality-gate.json"
    return out


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser()
    ap.add_argument("--inventory", required=True)
    ap.add_argument("--bindings")
    ap.add_argument("command")
    ap.add_argument("--severity")
    ap.add_argument("--category")
    ap.add_argument("--source")
    ap.add_argument("--type")
    ap.add_argument("--classification")
    ap.add_argument("--role")
    ap.add_argument("--stage")
    ap.add_argument("--receipt", action="store_true")
    ap.add_argument("--strict", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    inv_path = Path(a.inventory)
    inv = read_json(inv_path, "inventory")
    b = read_json(Path(a.bindings), "bindings") if a.bindings else None
    nodes = inv["nodes"]
    cmd = a.command

    if cmd == "summary":
        s = inv["summary"]
        print(f"{inv['meta']['projectName']} ({inv['meta']['slug']}) target {inv['meta']['target']} inventory v{inv['meta']['inventoryVersion']}")
        print(f"source: {inv['meta']['sourceRoot']}")
        for k in ("processes", "executableProcesses", "flowElementCount", "jobTypes", "nodeCounts", "findingsBySeverity", "findingsByCategory"):
            print(f"  {k}: {s[k]}")
        print(f"  capabilities: {[k for k, v in inv['capabilityFlags'].items() if v]}")
        return 0
    if cmd == "findings":
        rows = [f for f in all_findings(inv_path, inv)
                if (not a.severity or f["severity"] == a.severity) and (not a.category or f["category"] == a.category)
                and (not a.source or f["source"] == a.source)]
        res = {r["findingId"]: r["verdict"] for r in (b or {}).get("findingResolutions", [])}
        for r in rows:
            r["verdict"] = res.get(r["id"], "")
        return print(json.dumps(rows, indent=2)) or 0 if a.json else table(rows, ["id", "severity", "category", "processId", "elementId", "verdict", "message"]) or 0
    if cmd == "elements":
        rows = [n for n in nodes if n["type"] == "element" and (not a.type or n["bpmnType"] == a.type)]
        table(rows, ["processId", "elementId", "bpmnType", "name", "implementation", "jobType"])
        return 0
    if cmd == "expressions":
        rows = [dict(n, el=n["location"]["elementId"], attr=n["location"]["attribute"]) for n in nodes
                if n["type"] == "expression" and (not a.classification or n["classification"] == a.classification)]
        table(rows, ["id", "el", "attr", "language", "classification", "text", "feelCandidate"])
        return 0
    if cmd == "java":
        rows = [dict(n, roles=",".join(n["roles"])) for n in nodes if n["type"] == "javaClass" and (not a.role or a.role in n["roles"])]
        table(rows, ["fqcn", "roles", "beanName", "file"])
        return 0
    if cmd == "forms":
        rows = [n for n in nodes if n["type"] == "form"]
        table(rows, ["id", "surface", "formKey", "formRef", "fieldCount", "resolvedFile"])
        return 0
    if cmd == "tests":
        table([n for n in nodes if n["type"] == "test"], ["fqcn", "method", "kind", "deploys"])
        return 0
    if cmd == "job-types":
        if not b:
            print("ERROR: --bindings required", file=sys.stderr)
            return 1
        table([dict(j, elements=",".join(j.get("elements", []))) for j in b["jobTypeBindings"]],
              ["jobType", "c7Implementation", "c7Reference", "workerClass", "status", "elements"])
        return 0
    if cmd == "capability-flags":
        print(json.dumps(inv["capabilityFlags"], indent=2))
        return 0
    if cmd == "effective-capability-flags":
        flags = dict(inv["capabilityFlags"])
        flags.update((b or {}).get("capabilityOverrides", {}))
        print(json.dumps(flags, indent=2))
        return 0
    if cmd == "stage-skills":
        if not a.stage:
            print("ERROR: --stage required", file=sys.stderr)
            return 2
        flags = dict(inv["capabilityFlags"])
        flags.update((b or {}).get("capabilityOverrides", {}))
        # The inventory sits in <project>/migration/, so the receipt goes to <project>/.agents/skill-receipts/.
        return stage_skills(a.stage, flags, inv_path.resolve().parent.parent / pp.STATE_DIR / "skill-receipts" if a.receipt else None)
    if cmd == "unresolved":
        if not b:
            print("ERROR: --bindings required", file=sys.stderr)
            return 1
        closed = {r["findingId"] for r in b.get("findingResolutions", []) if r["verdict"] in CLOSED}
        levels = {"TASK", "BLOCKER"} | ({"WARNING"} if a.strict else set())
        open_f = [f for f in all_findings(inv_path, inv) if f["severity"] in levels and f["id"] not in closed]
        blocked = [o for o in b.get("openItems", []) if o["status"] == "blocked"]
        if open_f:
            print(f"UNRESOLVED: {len(open_f)} finding(s)")
            table(open_f, ["id", "severity", "category", "processId", "elementId", "message"])
        if blocked:
            print(f"BLOCKED open items: {len(blocked)}")
            table(blocked, ["id", "callSite", "question"])
        if open_f or blocked:
            return 1
        print("GATE PASSED: every TASK/BLOCKER finding has a resolution and no open item is blocked.")
        return 0
    if cmd == "check-staleness":
        root = inv_path.parent.parent
        stale = [s["file"] for s in inv["meta"]["sources"]
                 if not (root / s["file"]).is_file() or sha256_file(root / s["file"]) != s["sha256"]]
        if stale:
            print("STALE: " + ", ".join(stale))
            return 1
        print(f"FRESH: {len(inv['meta']['sources'])} source(s) match")
        return 0
    print(f"ERROR: unknown command {cmd}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
