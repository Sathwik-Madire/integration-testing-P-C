#!/usr/bin/env python3
"""security_gate.py - the evidence gate of the security stage (Stage 7b, state id `security`).

Usage: python .claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug> [--network-tools] [--no-optional]
Called by `engine.js complete --stage security` (which passes only --project) and by the agent while it triages.

What it does, in order:
  1. Runs the camunda-security-review scanner on the project with its output OUTSIDE the project, in `.security-work/<slug>/`
     under the repository root (git-ignored). The scanner reads the project and refuses an output folder inside it.
  2. Publishes the results into `projects/<slug>/security/` (findings.json, results.sarif, controls.json, inventory.json,
     tools.json, security-review.md/.html/.pdf), writes result.json (machine-readable verdict) and summary.json, and writes the
     plain-language report `projects/<slug>/docs/<slug>-security-review.md` (.claude/skills/camunda-security-review/scripts/security_summary.py).
  3. Exits 0 only when the run was triaged and nothing new blocks.

Inputs a person or the agent keeps in `projects/<slug>/security/` (the scanner never rereads that folder):
  triage.json        the agent's review of every finding (see the skill's references/triage.md). Without it the gate cannot pass.
  suppressions.json  approved exceptions: rule, file, line (or fingerprint), reason, approved_by, expires (at most 90 days ahead). One entry
                     silences the one finding it names. An unapproved or expired exception does not suppress anything: its finding counts as new again.
  studio-decisions.jsonl  Studio-signed person decisions (.claude/skills/orkest-core/scripts/signed_records.js). When Studio's key or the project's attestation exists, a
                     dismissal or downgrade of a Critical or High finding in triage.json, and a suppression of one, count only with a signed record.
  options.json       {"networkTools": true} switches on the online vulnerability lookups (osv-scanner, trivy), off by default.
The security review comes after the Code phase of Stage 8: the gate RUNS that phase itself (`.claude/skills/<engine>-e2e-pipeline/scripts/graph_check.py ... --phase code`, the
arguments of the Stage 8 runbook) and uses its exit code; a report file left in the project is never believed. It fails plainly when the requirements graph
or the design bindings are missing. Tests run after the security review.
A scan that could not read a source file (larger than 2 MB, unreadable) fails the gate and lists the files; only the optional scanners (semgrep, gitleaks,
osv-scanner, trivy) may be skipped, and they are listed as optional.
The gate also fails when the required-settings rules are broken (.claude/skills/orkest-core/scripts/required_env.py gate_check): a declared name is missing from an application
folder's .env.example, an .env.example holds a value, a real .env or .env.local sits inside the project, or the project's .gitignore does not ignore .env.
It only warns about environment variables the code reads that were not declared.
Exit code: 0 pass, 1 block or not triaged or scanner failure or the code phase has not passed or the settings rules fail.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import project_paths as pp  # noqa: E402

HERE = _SKILLS / "orkest-core" / "scripts"
REPO_ROOT = Path(os.environ.get("STUDIO_REPO_ROOT") or Path(__file__).resolve().parents[4]).resolve()
RUN_ALL = REPO_ROOT / ".claude" / "skills" / "camunda-security-review" / "scripts" / "run_all.py"
WORK_FOLDER = ".security-work"
WORK_ROOT = REPO_ROOT / WORK_FOLDER
SECURITY_FOLDER = "security"
PUBLISHED = ("findings.json", "results.sarif", "controls.json", "inventory.json", "tools.json",
             "security-review.md", "security-review.html", "security-review.pdf")
SCHEMA_VERSION = 1
SCAN_TIMEOUT_SECONDS = 1800
CODE_PHASE_TIMEOUT_SECONDS = 900

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import graph_common as gc  # noqa: E402
import required_env  # noqa: E402
import security_summary  # noqa: E402


def read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def project_name(project: Path) -> str:
    state = read_json(project / pp.STATE_DIR / "generation-state.json")
    return state.get("projectName", project.name) if isinstance(state, dict) else project.name


def run_graph_check(cmd: list[str]) -> tuple[int, str]:
    """Runs graph_check.py (list arguments, no shell). Returns (exit code, output); the one place a test can stand in for the subprocess."""
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONIOENCODING="utf-8")
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=CODE_PHASE_TIMEOUT_SECONDS, env=env, cwd=str(REPO_ROOT))
    except subprocess.TimeoutExpired:
        return 1, "it took too long and was stopped"
    except OSError as e:
        return 1, f"it could not be started ({e})"
    return proc.returncode, (proc.stdout or "") + (proc.stderr or "")


# the connector profile of an engine -> the pipeline skill that holds that engine's graph_check.py
GRAPH_CHECK_SKILL = {"camunda8": "camunda-e2e-pipeline", "camunda7": "camunda7-e2e-pipeline", "kogito": "kogito-e2e-pipeline", "temporal": "temporal-e2e-pipeline"}


def code_phase_problem(project: Path) -> str | None:
    """Why the code phase of Stage 8 does not allow a security review yet; None when the gate ran that phase itself and it exited 0.
    The report file the phase writes is not read: an agent can write any file, it cannot make graph_check exit 0 on a broken project."""
    state = read_json(project / pp.STATE_DIR / "generation-state.json")
    engine = state.get("engine") if isinstance(state, dict) and isinstance(state.get("engine"), str) else "camunda"
    profile = gc.CONNECTOR_PROFILES.get(engine, "camunda8")
    tool = REPO_ROOT / ".claude" / "skills" / GRAPH_CHECK_SKILL.get(profile, "camunda-e2e-pipeline") / "scripts" / "graph_check.py"
    requirements = project / pp.REQUIREMENTS_DIR
    graph, bindings = requirements / f"{project.name}-req-graph.json", requirements / f"{project.name}-design-bindings.json"
    missing = [p.name for p in (graph, bindings) if not p.is_file()]
    if missing or not tool.is_file():
        return (f"The code phase of Stage 8 cannot be run for this project ({', '.join(missing) or tool.name} not found): the security review runs "
                f"graph_check.py --phase code itself and needs the requirements graph and the design bindings of the project.")
    code, text = run_graph_check([sys.executable, str(tool), "--req-graph", str(graph), "--bindings", str(bindings), "--project", str(project), "--phase", "code"])
    if code != 0:
        tail = " ".join(text.strip().splitlines()[-3:])[:300]
        return f"The code phase of Stage 8 still fails (graph_check.py --phase code exited {code}): fix what it lists and run it again before the security review. {tail}".strip()
    return None


def has_triage(triage: object) -> bool:
    """A usable triage file is an object with a written summary: the reviewer's own words about this run."""
    return isinstance(triage, dict) and isinstance(triage.get("summary"), str) and triage["summary"].strip() != ""


def scan(project: Path, work: Path, security: Path, network_tools: bool, no_optional: bool) -> tuple[bool, str]:
    """Runs the scanner into `work`. Returns (finished, text): finished is False when no findings file was written."""
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True)
    cmd = [sys.executable, str(RUN_ALL), str(project), str(work)]
    for flag, name in (("--triage", "triage.json"), ("--suppress", "suppressions.json")):
        if (security / name).is_file():
            cmd += [flag, str(security / name)]
    if no_optional:
        cmd.append("--no-optional")
    if network_tools:
        cmd.append("--network-tools")
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONIOENCODING="utf-8")
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=SCAN_TIMEOUT_SECONDS, env=env)
    except subprocess.TimeoutExpired:
        return False, "The scanner took too long and was stopped."
    except OSError as e:
        return False, f"The scanner could not be started ({e})."
    text = (proc.stdout or "") + (proc.stderr or "")
    return (work / "findings.json").is_file(), text


def publish(work: Path, security: Path) -> None:
    security.mkdir(parents=True, exist_ok=True)
    for name in PUBLISHED:
        if (work / name).is_file():
            shutil.copyfile(work / name, security / name)


def decide(security: Path, scanner_finished: bool, code_problem: str | None = None, env_problems: list[str] | None = None, env_warnings: list[str] | None = None) -> dict:
    """The gate's verdict from the published findings and the triage file; the review also needs the code phase to have passed."""
    reasons: list[str] = []
    if code_problem:
        reasons.append(code_problem)
    reasons += [f"Settings: {p}" for p in env_problems or []]
    reasons += [f"Note: {w}" for w in env_warnings or []]
    triage = read_json(security / "triage.json")
    triaged = has_triage(triage)
    doc = read_json(security / "findings.json") if scanner_finished else None
    findings = doc.get("findings", []) if isinstance(doc, dict) else []
    blockers = [f for f in findings if f.get("gate") and not f.get("suppressed")]
    inventory = read_json(security / "inventory.json") if scanner_finished else None
    skipped_files: list[dict] = []
    if isinstance(inventory, dict):
        skipped_files = [x for x in inventory.get("skipped_detail", []) if isinstance(x, dict)] or [
            {"file": p, "reason": "not scanned"} for p in inventory.get("skipped_files", [])]
    if not scanner_finished:
        reasons.append("The scanner did not finish, so nothing can be said about the project.")
    if scanner_finished and not triaged:
        reasons.append("Nobody has reviewed the findings: write security/triage.json (a summary and a status for every finding), then run the gate again.")
    for f in blockers:
        reasons.append(f"Blocking: {f.get('rule')} ({f.get('severity')}) at {f.get('file')}:{f.get('line')}, status {f.get('status')}.")
    if skipped_files:
        reasons.append("These files were NOT scanned, so the review cannot be trusted (split or shrink them, or move what is not source out of the project): " + ", ".join(
            f"{x.get('file')} ({x.get('reason')})" for x in skipped_files))
    tools = read_json(security / "tools.json")
    crashed = tools.get("failed", []) if isinstance(tools, dict) else []
    if crashed:
        reasons.append("These scanners stopped with an error, so the review is incomplete: " + ", ".join(
            f"{c.get('tool')} ({c.get('error')})" for c in crashed))
    notes = doc.get("notes", []) if isinstance(doc, dict) else []
    reasons += [f"Note: {n}" for n in notes if "suppression" in n]
    # What this verdict covers: the scanners that ran and the ones that were skipped (with the reason), plus the gate's own checks.
    ran = ["code phase of Stage 8 has passed", "findings triaged", "required settings: .env.example complete with empty values, no real .env in the project, .gitignore ignores .env", *(["scanner: " + t for t in tools.get("ran", [])] if isinstance(tools, dict) else [])]
    # The scanners in tools.json "skipped" are the OPTIONAL ones (semgrep, gitleaks, osv-scanner, trivy): a skip never fails the gate and is listed as optional.
    # A required scanner that did not finish is in "failed" and a source file that was not read is in the inventory: both fail the gate.
    skipped = [{"check": "scanner: " + str(t.get("tool")), "reason": t.get("reason"), "optional": True} for t in tools.get("skipped", [])] if isinstance(tools, dict) else []
    skipped += [{"check": "file: " + str(x.get("file")), "reason": x.get("reason"), "optional": False} for x in skipped_files]
    if not isinstance(tools, dict):
        skipped.append({"check": "scanners", "reason": "tools.json was not written, so what ran is unknown"})
        reasons.append("The scanner did not record which tools ran (tools.json is missing), so the review cannot be trusted.")
    return {
        "schemaVersion": SCHEMA_VERSION,
        "checksRan": ran,
        "checksSkipped": skipped,
        "passed": bool(isinstance(tools, dict) and scanner_finished and triaged and not blockers and not crashed and not skipped_files and not code_problem and not env_problems),
        "triaged": triaged,
        "blockers": len(blockers),
        "reasons": reasons,
        "checkedAt": datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--project", required=True)
    ap.add_argument("--network-tools", action="store_true", help="also run the online vulnerability lookups (same as options.json)")
    ap.add_argument("--no-optional", action="store_true", help="do not run semgrep or gitleaks even when installed")
    a = ap.parse_args()
    project = Path(a.project).resolve()
    if not project.is_dir():
        print(f"Security gate: not a project folder: {project}", file=sys.stderr)
        return 1
    security = project / SECURITY_FOLDER
    work = WORK_ROOT / project.name
    options = read_json(security / "options.json")
    network = a.network_tools or (isinstance(options, dict) and options.get("networkTools") is True)
    finished, text = scan(project, work, security, network, a.no_optional)
    if finished:
        publish(work, security)
    env_problems, env_warnings = required_env.gate_check(project)
    result = decide(security, finished, code_phase_problem(project), env_problems, env_warnings)
    security.mkdir(parents=True, exist_ok=True)
    (security / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    summary = security_summary.build_summary(security, project_name(project))
    (security / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    docs = project / pp.DOCS_DIR
    docs.mkdir(parents=True, exist_ok=True)
    (docs / f"{project.name}-security-review.md").write_text(security_summary.to_markdown(summary), encoding="utf-8")
    print(f"Security gate: {'PASS' if result['passed'] else 'BLOCK'}. {summary['verdict']} {summary['countsText']}".strip())
    for reason in result["reasons"]:
        print(f"  {reason}")
    print("  Checks that RAN: " + "; ".join(result["checksRan"]))
    print("  Checks SKIPPED : " + ("; ".join(f"{x['check']} ({x['reason']}){' [optional]' if x.get('optional') else ''}" for x in result["checksSkipped"]) or "none"))
    if not finished and text.strip():
        print(text.strip()[-800:], file=sys.stderr)
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
