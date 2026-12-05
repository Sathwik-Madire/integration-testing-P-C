#!/usr/bin/env python3
"""Write <slug>-governance-report.json from the BPMN files of a project: the 50 governance rules (bpmnlint plugin orkest) run by script, not by hand.

    python .claude/skills/camunda-agentic-ai-governance/scripts/governance_audit.py --project projects/<slug>

The report is deterministic (the same files and config give the same bytes) and carries the SHA-256 of the audited BPMN, the tool
name and version. graph_check.py [9] recomputes the same findings and refuses a report that differs, is stale or was not written
by this script. Exit 1 when a Critical or High rule fails (the report is still written so the findings can be read).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import project_paths as pp  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent))
import governance_lint as gov  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the 50 governance rules and write the governance report")
    parser.add_argument("--project", required=True, help="Project directory (projects/<slug>) with resources/*.bpmn")
    parser.add_argument("--config", help="lint rules file (default: the repo .bpmnlintrc)")
    parser.add_argument("--out", help="report path (default <project>/<slug>-governance-report.json)")
    args = parser.parse_args()

    project = Path(args.project).resolve()
    files = sorted((project / pp.RESOURCES_DIR).rglob("*.bpmn"))
    if not files:
        print(f"ERROR: no .bpmn files under {project / pp.RESOURCES_DIR}", file=sys.stderr)
        sys.exit(2)
    try:
        report = gov.build_report(files, rc=args.config)
    except gov.LintUnavailable as exc:
        print(f"ERROR: the governance rules could not run: {exc}", file=sys.stderr)
        sys.exit(2)
    out = Path(args.out) if args.out else project / f"{project.name}-governance-report.json"
    out.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    summary = report["summary"]
    for v in report["violations"]:
        print(f"{v['severity'].upper():8} {v['ruleId']} [{v['file']}] {v['name']} - {v['elementId']}: {v['message']}. Fix: {v['fix']}")
    print(f"Governance audit: {summary['passedCount']} of 50 rules passed; {summary['criticalCount']} Critical, {summary['highCount']} High, "
          f"{summary['mediumCount']} Medium, {summary['lowCount']} Low. Report: {out}")
    sys.exit(1 if summary["criticalCount"] or summary["highCount"] else 0)


if __name__ == "__main__":
    main()
