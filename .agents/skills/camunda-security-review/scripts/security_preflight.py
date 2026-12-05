#!/usr/bin/env python3
"""security_preflight.py - a quick look at the security rules BEFORE a stage is approved, so Stage 7b does not send the project back.

Usage: python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>
Run it after writing the BPMN/DMN/forms (Stage 2), the backend plan's configuration (Stage 3) or the backend code (Stage 4), and fix what it prints.
Camunda, Camunda 7 and Kogito projects follow .claude/standards/security-preflight.md with the engine's reading (camunda7-implementation.md and kogito-implementation.md, section Security; the scanner is the same for all of them); Temporal projects follow .claude/standards/security-preflight-temporal.md (workflow specification, worker plan, implementation),
which says which of its rows this scanner checks and which are checked by reading.

It runs the same scanner as the security gate, on whatever the project holds so far, without the optional tools (no network, no semgrep or
gitleaks), and prints only the Critical and High findings, the ones that block Stage 7b. It reads the project and writes nothing in it: the scanner
output goes to the git-ignored `.security-work/<slug>-preflight/` and nothing is published, triaged or recorded. It is not the review: the full
gate at Stage 7b still decides. Authentication findings stay out of scope, as in the gate.
Exit code: 0 nothing blocking found, 1 at least one Critical or High finding, 2 the scanner could not run.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

HERE = _SKILLS / "orkest-core" / "scripts"
REPO_ROOT = Path(os.environ.get("STUDIO_REPO_ROOT") or Path(__file__).resolve().parents[4]).resolve()
RUN_ALL = REPO_ROOT / ".claude" / "skills" / "camunda-security-review" / "scripts" / "run_all.py"
WORK_ROOT = REPO_ROOT / ".security-work"
BLOCKING_SEVERITIES = ("Critical", "High")
SCAN_TIMEOUT_SECONDS = 600


def scan(project: Path, work: Path) -> Path | None:
    """Runs the scanner into `work`; returns the findings file, or None when the scanner did not write one."""
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True)
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONIOENCODING="utf-8")
    try:
        subprocess.run([sys.executable, str(RUN_ALL), str(project), str(work), "--no-optional"], capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=SCAN_TIMEOUT_SECONDS, env=env)
    except (subprocess.TimeoutExpired, OSError):
        return None
    findings = work / "findings.json"
    return findings if findings.is_file() else None


def blocking(findings_file: Path) -> list[dict]:
    try:
        doc = json.loads(findings_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    rows = doc.get("findings", []) if isinstance(doc, dict) else []
    return [f for f in rows if isinstance(f, dict) and f.get("severity") in BLOCKING_SEVERITIES]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--project", required=True)
    a = ap.parse_args()
    project = Path(a.project).resolve()
    if not project.is_dir():
        print(f"Security preflight: not a project folder: {project}", file=sys.stderr)
        return 2
    findings_file = scan(project, WORK_ROOT / f"{project.name}-preflight")
    if findings_file is None:
        print("Security preflight: the scanner did not finish, so nothing can be said yet.", file=sys.stderr)
        return 2
    found = blocking(findings_file)
    if not found:
        print("Security preflight: no Critical or High finding in what exists so far.")
        return 0
    print(f"Security preflight: {len(found)} Critical or High finding(s) that would block the security review. Fix them now:")
    for f in found:
        print(f"  {f.get('rule')} ({f.get('severity')}) {f.get('file')}:{f.get('line')}  {f.get('message', '')}".rstrip())
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
