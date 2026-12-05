#!/usr/bin/env python3
"""
readiness.py -- final READY verdict for a migration workspace (what `engine.js complete --stage readiness` runs).

    python .claude/skills/migrate-pipeline/scripts/readiness.py --project projects/<slug>

Prints one `check:state` row per check and exits 0 only for READY. Rows are the evidence gate
(`c7c8.evidence.gate`: quality_gate, bpmnlint, parity, code_gate, dead_code, cpt, runtime, open_items)
plus two bindings rows:
  stubs              failed when any jobTypeBindings[].status == "stub"
  docs_ci_reviewed   failed unless bindings readiness.docsCiReviewed is the boolean true
                     (set by the assessment stage once README/docs and CI files have been reviewed)
  class_dispositions failed when a bindings classBindings[] entry is `pending`, when classBindings is missing
                     while the inventory has Java classes no worker covers, or a `ported` target is missing
                     (`python .claude/skills/c7-api-to-camundaclient/scripts/class_bindings.py --project projects/<slug> --sync` creates the entries)
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-api-to-camundaclient" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import trust_client  # noqa: E402
from c7c8 import evidence  # noqa: E402
from c7c8.common import Project, require_project  # noqa: E402
import class_bindings  # noqa: E402


def _bindings(project: Project):
    try:
        data = json.loads(project.bindings.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def class_dispositions_row(project: Project, b: dict) -> dict:
    entries = [e for e in b.get("classBindings", []) if isinstance(e, dict)]
    problems = []
    if "classBindings" not in b:
        inv = class_bindings._load(project.inventory)
        if inv is not None:
            todo = sorted(set(class_bindings.java_classes(inv)) - class_bindings.worker_covered(inv, b))
            if todo:
                problems.append(f"classBindings missing, {len(todo)} uncovered Java class(es): run "
                                f"python .claude/skills/c7-api-to-camundaclient/scripts/class_bindings.py --project {project.slug} --sync")
    pending = [e.get("c7Class") for e in entries if e.get("disposition") == "pending"]
    if pending:
        problems.append(f"pending classes: {pending}")
    for e in entries:
        if e.get("disposition") == "ported" and not (e.get("target") and class_bindings._target_exists(project.root, e["target"])):
            problems.append(f"ported target missing for {e.get('c7Class')}: {e.get('target')}")
    return {"check": "class_dispositions", "state": "failed" if problems else "ok",
            "detail": "; ".join(problems) if problems else "all classes have a disposition"}


def extra_rows(project: Project) -> list[dict]:
    b = _bindings(project)
    if b is None:
        bad = {"state": "failed", "detail": "bindings file missing or unreadable"}
        return [{"check": "stubs", **bad}, {"check": "docs_ci_reviewed", **bad}, {"check": "class_dispositions", **bad}]
    stubs = [j.get("jobType") for j in b.get("jobTypeBindings", []) if isinstance(j, dict) and j.get("status") == "stub"]
    ready = b.get("readiness")
    reviewed = isinstance(ready, dict) and ready.get("docsCiReviewed") is True
    return [
        {"check": "stubs", "state": "failed" if stubs else "ok", "detail": f"stub job types: {stubs}" if stubs else "none"},
        {"check": "docs_ci_reviewed", "state": "ok" if reviewed else "failed",
         "detail": "recorded" if reviewed else "bindings readiness.docsCiReviewed is not true"},
        class_dispositions_row(project, b),
    ]


def report_row(project: Project) -> dict:
    """The outcome report exists and is current (outcome_report.py check). Only asked for by --require-report, so the engine's
    READY semantics are unchanged: the pipeline's Finish step runs `readiness.py --require-report` after generating the report."""
    import outcome_report
    target = project.root / "MIGRATION_OUTCOME_REPORT.md"
    meta = outcome_report.jload(project.migration / f"{project.slug}-outcome-report.json")
    if not target.is_file() or not meta:
        return {"check": "outcome_report", "state": "missing", "detail": "run outcome_report.py generate"}
    if meta.get("inputsSha256") != outcome_report.inputs_hash(project):
        return {"check": "outcome_report", "state": "stale", "detail": "pipeline files changed after the report was generated"}
    return {"check": "outcome_report", "state": "ok", "detail": meta.get("verdict", "")}


def studio_run_row(project: Project) -> dict | None:
    """Under Studio's signatures the evidence files are believed only when Studio ran the checks itself and signed the run
    (.claude/skills/orkest-core/scripts/trusted_results.js, kind `migration`, run `run-checks`): the agent can write any file under .camunda-migration/validation,
    it cannot sign. None where Studio is not in use for this project (the gate then behaves as it always did)."""
    trust = trust_client.result_trust(project.root, "migration", "run-checks", [".camunda-migration/validation"])
    if trust.state == "local":
        return None
    if trust.state == "ok":
        return {"check": "studio_run", "state": "ok", "detail": "Studio ran the checks and signed the result"}
    return {"check": "studio_run", "state": "failed",
            "detail": f"{trust.detail or 'Studio has not run the checks'}. Ask Studio to run them: "
                      f"node .claude/skills/orkest-core/scripts/studio_agent.js run migration run-checks --project {project.root}"}


def evaluate(project: Project, require_report: bool = False) -> dict:
    rep = evidence.gate(project)
    rows = rep["rows"] + extra_rows(project)
    studio = studio_run_row(project)
    if studio is not None:
        rows.append(studio)
    if require_report:
        rows.append(report_row(project))
    ready = all(r["state"] == "ok" for r in rows)
    return {"status": "READY" if ready else "NOT READY", "rows": rows}


def main(argv: list[str] | None = None) -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--project", required=True)
    ap.add_argument("--require-report", action="store_true", help="also require a current MIGRATION_OUTCOME_REPORT.md (Finish step)")
    args = ap.parse_args(argv)
    rep = evaluate(require_project(Project(Path(args.project)), need_inventory=False), args.require_report)
    for r in rep["rows"]:
        print(f"{r['check']}:{r['state']}  {r['detail']}")
    run = [r["check"] for r in rep["rows"] if r["state"] in ("ok", "failed")]
    not_run = [f"{r['check']} ({r['state']}: {r['detail']})" for r in rep["rows"] if r["state"] not in ("ok", "failed")]
    print("Checks that RAN: " + (", ".join(run) or "none"))
    print("Checks NOT run (each one makes the verdict NOT READY): " + ("; ".join(not_run) or "none"))
    print(rep["status"])
    return 0 if rep["status"] == "READY" else 1


if __name__ == "__main__":
    sys.exit(main())
