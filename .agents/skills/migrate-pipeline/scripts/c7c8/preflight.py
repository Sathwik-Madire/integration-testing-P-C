"""Preflight probes: the git baseline of the Camunda 7 input."""
from __future__ import annotations

import subprocess
from pathlib import Path


def _run(argv: list[str], cwd: Path | None = None, timeout: int = 60) -> subprocess.CompletedProcess | None:
    try:
        return subprocess.run(argv, cwd=cwd, capture_output=True, text=True, timeout=timeout, errors="replace")
    except (OSError, subprocess.SubprocessError):
        return None


def git_state(path: Path) -> dict:
    """Git baseline of `path`. `dirty`/`porcelain` cover changes under `path` only."""
    path = Path(path)
    cwd = path if path.is_dir() else path.parent
    head = _run(["git", "rev-parse", "HEAD"], cwd)
    if head is None or head.returncode != 0:
        stderr = head.stderr.strip() if head is not None else "git not found or not responding"
        state = {"isRepo": False, "head": None, "dirty": False, "porcelain": "", "stderr": stderr}
        if "dubious ownership" in stderr:  # git refuses the repo: not "no repo", so the caller must stop
            state["error"] = stderr
        return state
    target = "." if path.is_dir() else path.name
    st = _run(["git", "status", "--porcelain", "--", target], cwd)
    porcelain = st.stdout.rstrip() if st is not None and st.returncode == 0 else ""
    return {"isRepo": True, "head": head.stdout.strip(), "dirty": bool(porcelain), "porcelain": porcelain}
