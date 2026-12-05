"""Evidence recorder and READY gate.

`record` is the only writer of validation evidence: it runs a command itself and stores the real
exit code, so a passing result can never be written by hand. `gate` reads the evidence back.
"""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
import time
from pathlib import Path

from .common import Project, now_iso, write_json

REQUIRED_CHECKS = ("quality_gate", "bpmnlint", "parity", "code_gate", "dead_code", "cpt", "runtime")

_KEY = r"[\w-]*(?:password|passwd|pwd|token|secret|api[-_]?key|apikey)[\w-]*"
_VALUE = r"\"[^\"]*\"|'[^']*'|[^\s'\"&,;}]+"
_REDACTIONS = (
    (re.compile(r"(?i)(\b[a-z][a-z0-9+.-]*://[^\s:/@'\"]+:)[^\s@/'\"]+(@)"), r"\1<redacted>\2"),
    (re.compile(r"(?i)(authorization[\"']?\s*[:=]\s*)(?:(?:Bearer|Basic|Digest|Negotiate|Token)\s+)?(?:" + _VALUE + ")"),
     r"\1<redacted>"),
    (re.compile(r"(?i)(set-cookie|cookie)([\"']?\s*[:=]\s*)[^'\"\r\n]+"), r"\1\2<redacted>"),
    (re.compile(r"(?i)\bBearer\s+[^\s'\"]+"), "Bearer <redacted>"),
    (re.compile(r"(?i)(--?(?:password|passwd|token|secret|api-?key)\s+)(?:" + _VALUE + ")"), r"\1<redacted>"),
    (re.compile(r"(?i)(" + _KEY + r")([\"']?\s*[:=]\s*)(?:" + _VALUE + ")"), r"\1\2<redacted>"),
)


def redact(text: str) -> str:
    """Mask bearer tokens, password/token/secret values and Authorization headers."""
    for pattern, repl in _REDACTIONS:
        text = pattern.sub(repl, text)
    return text


def _evidence_dir(project: Project) -> Path:
    return project.root / ".camunda-migration" / "validation"


def _git_head(cwd: Path) -> str | None:
    try:
        out = subprocess.run(["git", "rev-parse", "HEAD"], cwd=cwd, capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    head = out.stdout.strip()
    return head if out.returncode == 0 and head else None


def record(project: Project, check_id: str, argv: list[str], cwd: Path | None = None) -> dict:
    """Run argv, write projects/<slug>/.camunda-migration/validation/<check_id>.json and return the evidence."""
    run_dir = Path(cwd) if cwd else project.root
    started, started_ts = now_iso(), time.time()
    try:
        done = subprocess.run(argv, cwd=run_dir, capture_output=True)
        code, out, err = done.returncode, done.stdout, done.stderr
    except OSError as e:
        code, out, err = 127, b"", str(e).encode()
    finished_ts = time.time()
    evidence = {
        "checkId": check_id,
        "argv": [redact(a) for a in argv],
        "exitCode": code,
        "stdoutSha256": hashlib.sha256(out).hexdigest(),
        "stderrTail": redact(err.decode("utf-8", errors="replace"))[-2000:],
        "startedAt": started,
        "finishedAt": now_iso(),
        "startedEpoch": started_ts,
        "finishedEpoch": finished_ts,
        "gitHead": _git_head(project.root),
    }
    write_json(_evidence_dir(project) / f"{check_id}.json", evidence)
    return evidence


def _newest_mtime(project: Project) -> float:
    """Newest mtime of the models, app sources and app/pom.xml. Directories count too, so deleting a
    file (which bumps its parent directory's mtime) makes earlier evidence stale."""
    newest = 0.0
    for base in (project.resources, project.root / "app" / "src"):
        if base.is_dir():
            newest = max(newest, base.stat().st_mtime)
            for f in base.rglob("*"):
                newest = max(newest, f.stat().st_mtime)
    pom = project.root / "app" / "pom.xml"
    if pom.is_file():
        newest = max(newest, pom.stat().st_mtime)
    return newest


def _load(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8")), None
    except (OSError, ValueError) as e:
        return None, f"unreadable: {e}"


def _check_row(project: Project, cid: str, newest: float) -> dict:
    path = _evidence_dir(project) / f"{cid}.json"
    if not path.is_file():
        return {"check": cid, "state": "missing", "detail": "no evidence recorded"}
    ev, err = _load(path)
    if err or not isinstance(ev, dict):
        return {"check": cid, "state": "corrupt", "detail": err or "evidence is not a JSON object"}
    argv = ev.get("argv")
    if ev.get("checkId") != path.stem or not isinstance(argv, list) or not argv or not ev.get("stdoutSha256"):
        return {"check": cid, "state": "invalid", "detail": "checkId, argv or stdoutSha256 missing/mismatched"}
    finished = ev.get("finishedEpoch")
    if isinstance(finished, bool) or not isinstance(finished, (int, float)):
        return {"check": cid, "state": "corrupt", "detail": "finishedEpoch missing or not a number"}
    if ev.get("exitCode") != 0:
        return {"check": cid, "state": "failed", "detail": f"exitCode {ev.get('exitCode')}"}
    if finished < newest:
        return {"check": cid, "state": "stale", "detail": "resources/ or app/src changed after the run"}
    return {"check": cid, "state": "ok", "detail": str(ev.get("finishedAt", ""))}


def _open_items_row(project: Project) -> dict:
    items: list = []
    if project.bindings.is_file():
        b, err = _load(project.bindings)
        raw = b.get("openItems", []) if isinstance(b, dict) else None
        if err or not isinstance(raw, list) or not all(isinstance(o, dict) for o in raw):
            return {"check": "open_items", "state": "corrupt", "detail": err or "bindings openItems malformed"}
        items = [o.get("id") for o in raw if o.get("status") in ("open", "blocked")]
    return {"check": "open_items", "state": "failed" if items else "ok",
            "detail": f"open/blocked: {items}" if items else "none"}


def gate(project: Project, required=REQUIRED_CHECKS) -> dict:
    """READY only if every required check passed (exit 0), is newer than the last model/code edit,
    and bindings has no open/blocked openItems. Evidence is accident-proof, not tamper-proof."""
    newest = _newest_mtime(project)
    rows = [_check_row(project, cid, newest) for cid in required]
    rows.append(_open_items_row(project))
    ready = all(r["state"] == "ok" for r in rows)
    return {"status": "READY" if ready else "NOT READY", "rows": rows}
