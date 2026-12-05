"""Thin Python side of the BPMN lint: it runs the node runner (lint/run-lint.mjs) and turns its JSON into gate errors and the
governance report. The rules themselves exist once, as the bpmnlint plugin .claude/skills/camunda-bpmn/scripts/lint/bpmnlint-plugin-orkest (50 rules,
GOV-001 to GOV-050); nothing here decides a rule.

The runner needs node and `npm install` once in .claude/skills/camunda-bpmn/scripts/lint. When it cannot run, `LintUnavailable` is raised and every caller
fails (a missing toolchain is never a pass), like dmnlint in graph_check [6].
"""
from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOL_VERSION = "2.0.0"
GENERATED_BY = "governance_audit.py"
HERE = Path(__file__).resolve().parent
REPO_ROOT = Path(__file__).resolve().parents[4]
LINT_DIR = _SKILLS / "camunda-bpmn" / "scripts" / "lint"
RUNNER = LINT_DIR / "run-lint.mjs"
RULES_PATH = LINT_DIR / "bpmnlint-plugin-orkest" / "rules.json"
GOV_RE = re.compile(r"^(GOV-\d{3}) (.+?) - (.*)\. Fix: (.*)$", re.S)


class LintUnavailable(RuntimeError):
    """node, the npm packages or the plugin are missing, or the runner crashed."""


def rule_table() -> dict[str, dict]:
    return {r["id"]: r for r in json.loads(RULES_PATH.read_text(encoding="utf-8"))["rules"]}


def run_runner(files: list[Path], rc: str | Path | None = None) -> dict:
    """Run the linter over the files with the given rc (default: the repo .bpmnlintrc) and return its JSON."""
    node = shutil.which("node")
    if not node:
        raise LintUnavailable("node is not installed, so BPMN lint could not run; install Node.js")
    if not (LINT_DIR / "node_modules" / "bpmnlint").exists():
        raise LintUnavailable("the lint packages are not installed: run `npm install` in .claude/skills/camunda-bpmn/scripts/lint")
    command = [node, str(RUNNER)]
    if rc:
        command += ["--config", str(rc)]
    command += [str(f) for f in files]
    try:
        result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", cwd=REPO_ROOT, timeout=600)
    except (subprocess.TimeoutExpired, OSError) as exc:
        raise LintUnavailable(f"BPMN lint could not run to the end: {exc}") from exc
    if result.returncode != 0:
        raise LintUnavailable((result.stderr or result.stdout).strip()[-1500:] or "the lint runner failed")
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise LintUnavailable(f"the lint runner printed no JSON: {exc}") from exc


def split_governance(message: str) -> tuple[str, str, str, str] | None:
    """('GOV-016', 'Mandatory Boundary Error', 'plain message', 'plain fix') from a plugin message, or None for another rule."""
    match = GOV_RE.match(message)
    return match.groups() if match else None


def governance_violations(result: dict) -> list[dict]:
    """The governance findings of a runner result in the report form, sorted so the same input gives the same list."""
    table, out = rule_table(), []
    for entry in result["files"]:
        name = Path(entry["file"]).name
        for f in entry["findings"]:
            parts = split_governance(f["message"]) if f.get("govId") else None
            if not parts:
                continue
            rid, rule_name, message, fix = parts
            out.append({"ruleId": rid, "name": rule_name, "severity": table[rid]["severity"], "file": name,
                        "elementId": f["elementId"], "message": message, "fix": fix})
    return sorted(out, key=lambda v: (v["ruleId"], v["file"], v["elementId"], v["message"]))


def files_sha256(files: list[Path]) -> str:
    """One file: its own SHA-256. Several: the SHA-256 of 'name:sha' lines in name order."""
    hashes = {f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(files, key=lambda p: p.name)}
    if len(hashes) == 1:
        return next(iter(hashes.values()))
    return hashlib.sha256("\n".join(f"{n}:{h}" for n, h in hashes.items()).encode()).hexdigest()


def build_report(files: list[Path], result: dict | None = None, rc: str | Path | None = None) -> dict:
    """The deterministic governance report for the files: the same files and rc always give the same bytes."""
    result = result if result is not None else run_runner(files, rc)
    table = rule_table()
    violations = governance_violations(result)
    failed = {v["ruleId"] for v in violations}
    count = lambda severity: sum(1 for v in violations if v["severity"] == severity)
    return {
        "schemaVersion": "3.0",
        "generatedBy": GENERATED_BY,
        "toolVersion": TOOL_VERSION,
        "implementation": "bpmnlint-plugin-orkest",
        "auditedBpmnSha256": files_sha256(files) if files else "",
        "bpmnFiles": {f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(files, key=lambda p: p.name)},
        "auditRules": [{"ruleId": rid, "name": table[rid]["name"], "severity": table[rid]["severity"], "automation": "full",
                        "status": "violation" if rid in failed else "passed"} for rid in sorted(table)],
        "passedRules": [rid for rid in sorted(table) if rid not in failed],
        "violations": violations,
        "summary": {"criticalCount": count("Critical"), "highCount": count("High"), "mediumCount": count("Medium"),
                    "lowCount": count("Low"), "passedCount": len(table) - len(failed)},
    }


def canonical_violations(report: dict) -> list[tuple]:
    return sorted((v["ruleId"], v.get("file", ""), v["elementId"], v["message"]) for v in report.get("violations", []))
