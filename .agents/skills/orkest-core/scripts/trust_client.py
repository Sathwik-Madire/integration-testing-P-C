"""
trust_client.py -- the Python gates' way to ask whether a result or a production approval is vouched for by Studio.

The checks themselves (Ed25519, the source hash, the vault's public key) exist once, in Node: .claude/skills/orkest-core/scripts/trusted_results.js and .claude/skills/orkest-core/scripts/vault_trust.js. Python only
runs them, so there is no second implementation to drift. Every answer fails closed: Node missing, a crash, a timeout or an unknown exit code is "not trusted".

    result_trust(project, kind, label, outputs) -> Trust(state, detail)
        state "local"    Studio is not in use for this project: the gate behaves as it always did
        state "ok"       a Studio-signed run of kind/label fits the sources and the result files as they are now
        state "failed"   anything else (detail says why, in plain words)
    operation_trust(project, op, binding, by=None, max_age_s=86400) -> Trust
        state "local"    no central vault in use; "ok" a vault-signed approval of exactly this operation; "failed" otherwise
"""
from __future__ import annotations

import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

TOOLS_COMMON = Path(__file__).resolve().parent
TIMEOUT_S = 120


@dataclass(frozen=True)
class Trust:
    state: str  # "local" | "ok" | "failed"
    detail: str = ""

    @property
    def ok(self) -> bool:
        return self.state in ("ok", "local")


def _node() -> str | None:
    return shutil.which("node")


def _run(args: list[str]) -> Trust:
    node = _node()
    if not node:
        return Trust("failed", "Node.js was not found, so Studio's signature cannot be checked")
    try:
        done = subprocess.run([node, *args], capture_output=True, text=True, timeout=TIMEOUT_S)
    except (OSError, subprocess.SubprocessError) as e:
        return Trust("failed", f"the signature check could not run ({type(e).__name__})")
    reason = (done.stderr or "").strip().splitlines()
    detail = reason[-1] if reason else ""
    if done.returncode == 0:
        return Trust("ok")
    if done.returncode == 3:
        return Trust("local", detail)
    return Trust("failed", detail or "refused")


def result_trust(project: str | Path, kind: str, label: str, outputs: list[str] | None = None) -> Trust:
    args = [str(TOOLS_COMMON / "trusted_results.js"), "verify", "--project", str(project), "--kind", kind, "--label", label]
    for rel in outputs or []:
        args += ["--output", rel]
    return _run(args)


def operation_trust(project: str | Path, op: str, binding: str, by: str | None = None, max_age_s: int = 86400) -> Trust:
    args = [str(TOOLS_COMMON / "vault_trust.js"), "verify-operation", "--project", str(project), "--op", op, "--binding", binding, "--max-age", str(max_age_s)]
    if by:
        args += ["--by", by]
    return _run(args)
