"""The repository holds source only: no build output, local databases, env files, credentials or generated projects are tracked.

Allow-list: .claude/skills/orkest-core/scripts/tests/hygiene-allowlist.json (every entry needs a reason). Run `git ls-files` rules below; a finding is
fixed by untracking the file (`git rm --cached`) and ignoring it, or, for a known fixture, by an allow-list entry with a reason.
"""
import fnmatch
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[5]
ALLOWLIST = Path(__file__).with_name("hygiene-allowlist.json")
MAX_TEXT_BYTES = 2_000_000

BUILD_DIRS = {"target", "node_modules", "dist", "build", ".venv", "venv", "__pycache__"}
DB_PATTERNS = ("*.mv.db", "*.trace.db", "*.db", "*.sqlite", "*.sqlite3")
BINARY_PATTERNS = ("*.class", "*.jar", "*.war", "*.ear", "*.pyc")
ENV_OK = {".env.example"}

SECRET_PATTERNS = {
    "private key block": re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----"),
    "AWS access key id": re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    "GitHub token": re.compile(r"\bgh[pousr]_[A-Za-z0-9]{36,}\b"),
    "Anthropic or OpenAI style key": re.compile(r"\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}\b"),
    "Google API key": re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"),
    "Slack token": re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"),
    "credential assigned a literal": re.compile(
        r"""(?i)\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*["'][^"'\s${}<>]{16,}["']"""),
}


def _git(*args: str) -> bytes:
    return subprocess.run(["git", *args], cwd=REPO, capture_output=True, check=True).stdout


pytestmark = pytest.mark.skipif(shutil.which("git") is None or not (REPO / ".git").exists(), reason="needs a git checkout")


def tracked() -> list[str]:
    return [p for p in _git("ls-files", "-z").decode("utf-8").split("\0") if p]


def _allow() -> dict:
    data = json.loads(ALLOWLIST.read_text(encoding="utf-8")) if ALLOWLIST.exists() else {}
    for section in (v for k, v in data.items() if not k.startswith("$")):
        for entry in section:
            assert entry.get("reason", "").strip(), f"allow-list entry without a reason: {entry}"
    return data


def _source_of(path: str) -> str:
    """A generated agent copy (.agents/skills, .kiro/skills) is judged like the .claude/skills file it was copied from: one real copy, one allow-list entry."""
    for copy in (".agents/skills/", ".kiro/skills/"):
        if path.startswith(copy):
            return ".claude/skills/" + path[len(copy):]
    return path


def _allowed(path: str, section: str, allow: dict) -> bool:
    path = _source_of(path)
    return any(fnmatch.fnmatch(path, e["path"]) for e in allow.get(section, []))


def test_no_build_output_is_tracked():
    allow = _allow()
    bad = [p for p in tracked() if BUILD_DIRS & set(p.split("/")[:-1]) and not _allowed(p, "build-output", allow)]
    bad += [p for p in tracked() if any(fnmatch.fnmatch(p.rsplit("/", 1)[-1], pat) for pat in BINARY_PATTERNS) and not _allowed(p, "build-output", allow)]
    assert not bad, "build output is tracked (git rm --cached it, and ignore it):\n" + "\n".join(sorted(set(bad))[:40])


def test_no_local_database_is_tracked():
    allow = _allow()
    bad = [p for p in tracked() if any(fnmatch.fnmatch(p.rsplit("/", 1)[-1], pat) for pat in DB_PATTERNS) and not _allowed(p, "databases", allow)]
    assert not bad, "local database files are tracked:\n" + "\n".join(bad)


def test_no_env_file_other_than_the_example_is_tracked():
    bad = [p for p in tracked() if re.match(r"^\.env(\..*)?$", p.rsplit("/", 1)[-1]) and p.rsplit("/", 1)[-1] not in ENV_OK]
    assert not bad, "env files hold machine-local values and secrets; only .env.example may be tracked:\n" + "\n".join(bad)


def test_no_generated_project_is_tracked():
    bad = [p for p in tracked() if p.startswith("projects/") or p.startswith("backups/")]
    assert not bad, "generated projects live under projects/ in their own repository, never in this one:\n" + "\n".join(bad[:40])


def test_no_credentials_in_tracked_text_files():
    allow = _allow()
    findings = []
    for rel in tracked():
        path = REPO / rel
        try:
            if not path.is_file() or path.stat().st_size > MAX_TEXT_BYTES:
                continue
            raw = path.read_bytes()
        except OSError:
            continue
        if b"\0" in raw[:4096]:
            continue
        text = raw.decode("utf-8", errors="replace")
        for label, pattern in SECRET_PATTERNS.items():
            for m in pattern.finditer(text):
                line = text.count("\n", 0, m.start()) + 1
                if _allowed(rel, "credentials", allow) or _allowed(f"{rel}:{label}", "credentials", allow):
                    continue
                findings.append(f"{rel}:{line}: {label}")
    assert not findings, "possible credentials in tracked files (remove them and rotate the secret, or add a reasoned allow-list entry for a fixture):\n" + "\n".join(findings[:40])


def test_gitignore_covers_what_must_never_be_committed():
    probes = ["tools/camunda7/node_modules/x.js", "any/module/target/classes/A.class", "data/app.mv.db", "data/app.sqlite", ".env", "projects/p/x.md"]
    for probe in probes:
        r = subprocess.run(["git", "check-ignore", "-q", probe], cwd=REPO)
        assert r.returncode == 0, f".gitignore does not cover {probe}"
    r = subprocess.run(["git", "check-ignore", "-q", ".env.example"], cwd=REPO)
    assert r.returncode == 1, ".env.example must stay tracked"


def test_allowlist_entries_all_carry_a_reason():
    _allow()
