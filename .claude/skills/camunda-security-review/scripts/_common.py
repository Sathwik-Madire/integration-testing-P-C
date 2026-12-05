"""Shared helpers for the camunda-security-review scanners (stdlib only)."""
import html
import json
import os
import re
from pathlib import Path

# Vendored or generated folders, never entered at any depth.
SKIP_DIRS = {".git", ".agents", "node_modules", ".venv", "venv", "__pycache__"}
# Build output folders: skipped, except below a `src` or `main` folder, where they are source (a Java package called `build` or `dist`).
BUILD_OUTPUT_DIRS = {"target", "build", "dist", "coverage", ".gradle", ".mvn", ".next", ".idea"}
SOURCE_ROOTS = {"src", "main"}
MAX_BYTES = 2_000_000
SKIPPED = []  # (path, reason) for files that were not scanned

# Earlier reports are never scanned again: a report quotes code lines, so it would raise the same finding twice. These are
# a top-level `security/` folder (where a published report is kept) and report files named like the ones build_report writes.
REPORT_FOLDER = "security"
# `versions/<stage>/vN/` at the top of a project holds copies of the model files of earlier versions (.claude/skills/orkest-core/scripts/generation-state/engine.js).
# The live files are scanned once; the copies would raise every finding again.
SNAPSHOT_FOLDER = "versions"
REPORT_FILE = re.compile(r"(^|[-_.])security-review([-_.]v?\d+)?\.(md|html|pdf|json)$|^results\.sarif$")

SEVERITIES = ("Critical", "High", "Medium", "Low")

_SECRET_VALUE = re.compile(
    r"(?i)((?:pass(?:word|wd)?|secret|token|api[-_]?key|client[-_]?secret|authorization|private[-_]?key)"
    r"[\w.\-]*\s*[:=]\s*[\"']?)([^\s\"',;]{4,})")
_TOKEN_SHAPES = re.compile(
    r"AKIA[0-9A-Z]{16}|sk_live_[0-9A-Za-z]+|gh[pousr]_[0-9A-Za-z]{20,}|xox[abprs]-[0-9A-Za-z-]+"
    r"|eyJ[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]*|Bearer\s+[0-9A-Za-z._~+/=-]{10,}")


_EMAIL = re.compile(r"\b([A-Za-z0-9._%+-]+)@((?!example\.(?:com|org|net)\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b")


_SECRET_WORD = re.compile(r"(?i)pass(word|wd)|secret|token|api[-_]?key|credential|private[-_]?key")


def _cut(value):
    return value[:min(4, len(value) // 2)] + "****"


def redact(text):
    """Cut secret-looking values to at most their first 4 characters (never more than half the value)."""
    text = _TOKEN_SHAPES.sub(lambda m: _cut(m.group(0)), text)
    text = _EMAIL.sub(lambda m: m.group(1)[0] + "***@" + m.group(2), text)
    if _SECRET_WORD.search(text):  # e.g. {"key": "apiToken", "defaultValue": "tok_live_1234"}
        text = re.sub(r"([\"'])((?=[^\"'\s]*\d)(?=[^\"'\s]*[A-Za-z])[^\"'\s$={}]{8,})\1",
                      lambda m: m.group(1) + _cut(m.group(2)) + m.group(1), text)
    return _SECRET_VALUE.sub(
        lambda m: m.group(1) + (m.group(2) if m.group(2).startswith(("$", "{", "=", "<")) else _cut(m.group(2))),
        text)


def walk(repo, suffixes=(), names=(), prefixes=()):
    """Yield files under repo (sorted), skipping vendored dirs, symlinks and oversized files."""
    repo = Path(repo)
    found = []
    for folder, dirs, files in os.walk(repo):
        here = Path(folder)
        top = here == repo
        # Vendored folders are never entered (a node_modules tree can hold hundreds of thousands of files).
        in_source = bool(SOURCE_ROOTS & set(here.relative_to(repo).parts))
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not (d in BUILD_OUTPUT_DIRS and not in_source)
                         and not (top and d in (REPORT_FOLDER, SNAPSHOT_FOLDER)) and not (here / d).is_symlink())
        for name in files:
            p = here / name
            if p.is_symlink() or REPORT_FILE.search(name):
                continue
            if not ((suffixes and p.suffix.lower() in suffixes) or (names and name in names)
                    or (prefixes and name.startswith(prefixes))):
                continue
            found.append(p)
    for p in sorted(found):
        try:
            size = p.stat().st_size
        except OSError:  # for example a path longer than Windows allows: say so instead of stopping the scan
            SKIPPED.append((p.relative_to(repo).as_posix(), "could not be read"))
            continue
        if size > MAX_BYTES:
            SKIPPED.append((p.relative_to(repo).as_posix(), "larger than 2 MB"))
            continue
        yield p


def is_test(p, repo):
    """True for test sources (src/test, __tests__, *Test.java, *.test.ts ...), judged inside repo."""
    parts = set(Path(p).relative_to(repo).parts)
    name = Path(p).name
    return bool(parts & {"test", "tests", "__tests__", "testFixtures"}) or bool(
        re.search(r"(Test|Tests|IT|Spec)\.(java|kt)$|\.(test|spec)\.[jt]sx?$", name))


SERVER_SUFFIXES = {".py", ".go", ".ts", ".js", ".mjs", ".cjs"}
_CLIENT_FOLDERS = {"frontend", "web", "ui", "client", "public", "static", "assets"}
_CLIENT_IMPORT = re.compile(r"""from\s+['"](react|vue|svelte|solid-js|preact)|require\(['"](react|vue)['"]\)|\bdocument\.|\bwindow\.""")


def is_server_script(p, repo, text=None):
    """True for a Python, Go, TypeScript or JavaScript file that runs on a server (a worker, an activity, an API): not a browser app,
    not a build configuration file."""
    p = Path(p)
    if p.suffix.lower() not in SERVER_SUFFIXES:
        return False
    if _CLIENT_FOLDERS & set(Path(p).relative_to(repo).parts[:-1]):
        return False
    if re.search(r"\.config\.[cm]?[jt]s$|\.d\.ts$", p.name):
        return False
    return not (p.suffix.lower() in (".ts", ".js", ".mjs", ".cjs") and _CLIENT_IMPORT.search(read(p) if text is None else text))


def read(p):
    try:
        return Path(p).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def line_of(text, needle, start=0):
    """1-based line of the first occurrence of needle at or after char offset start (1 if absent)."""
    i = text.find(needle, start)
    return text.count("\n", 0, i) + 1 if i >= 0 else 1


_LINES = {}


def finding(rule, severity, repo, path, line, summary, message, confidence="medium", detector=""):
    """Build one normalised finding.

    evidence is always the real source line at file:line (quoted, whitespace-collapsed, redacted);
    summary is what the scanner saw there and is kept as 'detail' when it is not that line itself.
    """
    from rules import RULES
    meta = RULES.get(rule, {})
    try:
        rel = Path(path).relative_to(repo).as_posix()
    except ValueError:
        rel = str(path)
    if path not in _LINES:
        _LINES[path] = read(path).splitlines()
    lines = _LINES[path]
    src = " ".join(lines[line - 1].split()) if 0 < line <= len(lines) else ""
    if Path(path).suffix.lower() in (".bpmn", ".dmn", ".xml"):
        src = html.unescape(src)  # &#34; -> " for readability; the quoted text is otherwise unchanged
    summary = " ".join(str(summary).split())
    out = {"rule": rule, "severity": severity or meta.get("severity", "Medium"), "file": rel, "line": int(line),
           "evidence": redact(src or summary)[:200], "message": message, "confidence": confidence,
           "detector": detector, "source": meta.get("source", "report")}
    if summary and summary[:40] not in src:
        out["detail"] = redact(summary)[:200]
    return out


def write_findings(findings, out):
    seen, uniq = set(), []
    for f in findings:
        k = (f["rule"], f["file"], f["line"], f["evidence"])
        if k not in seen:
            seen.add(k)
            uniq.append(f)
    Path(out).write_text(json.dumps(uniq, indent=2), encoding="utf-8")
    return uniq


def cli(argv, default_out):
    if len(argv) < 2:
        raise SystemExit("usage: %s <repo_dir> [out.json]" % Path(argv[0]).name)
    repo = Path(argv[1])
    if not repo.is_dir():
        raise SystemExit("not a directory: %s" % repo)
    return repo, (argv[2] if len(argv) > 2 else default_out)


# Test names that show a security control is exercised (not merely "rejects bad input" functional tests).
SECURITY_TEST = re.compile(r"(?i)unauthori[sz]ed|unauthenticated|forbidden|\b40[13]\b|access_?denied|"
                           r"cannot(Read|Access|See|Modify)|other_?users?|not_?owner|injection|xss|csrf|tamper|"
                           r"malicious|security|abuse|without_?(auth|token)")

# Catastrophic-backtracking shapes: (x+)+  (x*)*  (x+)*  and (.*)* style groups.
NESTED_QUANTIFIER = re.compile(r"\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]")
