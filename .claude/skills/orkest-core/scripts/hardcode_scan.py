#!/usr/bin/env python3
"""Counts hard-coded ports, Camunda versions and project folder names in the code under tools/ (comments and docstrings are ignored).

    python .claude/skills/orkest-core/scripts/hardcode_scan.py                    print the counts per file and rule
    python .claude/skills/orkest-core/scripts/hardcode_scan.py --update-baseline  rewrite .claude/skills/orkest-core/scripts/tests/hardcode-baseline.json (run it by hand, only after a count went DOWN)

.claude/skills/orkest-core/scripts/tests/test_no_hardcoded_literals.py fails when a count goes up or a new file has any, so the numbers can only fall. Where each value belongs:
ports in configuration/ports.json (.claude/skills/orkest-core/scripts/ports.py), folder names in configuration/paths.json (.claude/skills/orkest-core/scripts/project_paths.py and graph_common),
Camunda, Spring Boot and Kogito versions in .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json.
"""
from __future__ import annotations

import argparse
import io
import json
import re
import sys
import tokenize
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[2]  # .claude/skills: every skill, not only orkest-core
BASELINE = Path(__file__).resolve().parent / "tests" / "hardcode-baseline.json"
EXCLUDED_DIRS = {"tests", "test", "samples", "sample", "node_modules", ".venv", "venv", "assets", "templates", "__pycache__", "fixtures", "dist", "build"}
HOST = r"(?:localhost|127\.0\.0\.1|0\.0\.0\.0)"
RULES = {
    # name: (pattern, applies to a line that also matches `context`, or None)
    "port": (re.compile(rf"{HOST}:\d{{2,5}}"), None),
    "port-number": (re.compile(r"\b80\d\d\b"), re.compile(rf"{HOST}|[Pp][Oo][Rr][Tt]|https?://")),
    "camunda-version": (re.compile(r"(?<![\w.])(?:8\.(?:6|7|8|9|10)|7\.2\d(?:\.\d+)?)(?![\w.]*\d)"), None),
    "spring-boot-version": (re.compile(r"(?<![\w.])3\.\d+\.\d+(?![\w.]*\d)"), None),
    "folder-literal": (re.compile(r"""(['"])(?:BRD|projects|backups|requirements|docs|\.agents|resources)\1|backend/src/main/resources"""), None),
}


# Every rule needs a digit, a quote or the resources path in the text it looks at, so any other piece is skipped before the five patterns run on it.
QUICK = re.compile(r"""[\d'"]|backend/src/main/resources""")


def scannable(path: Path) -> bool:
    rel = path.relative_to(TOOLS)
    if any(part in EXCLUDED_DIRS for part in rel.parts[:-1]):
        return False
    name = path.name
    return not (name.startswith("test_") or name.endswith((".test.js", ".test.mjs", ".spec.js")) or name == "conftest.py")


def python_code(source: str) -> list[str]:
    """The lines of code tokens (no comments, no triple-quoted strings), one entry per token, each with its physical line for context."""
    out = []
    try:
        for tok in tokenize.generate_tokens(io.StringIO(source).readline):
            if tok.type == tokenize.COMMENT:
                continue
            if tok.type == tokenize.STRING and re.match(r"""(?i)[rbuf]*("{3}|'{3})""", tok.string):
                continue
            if tok.type in (tokenize.NEWLINE, tokenize.NL, tokenize.INDENT, tokenize.DEDENT, tokenize.ENDMARKER):
                continue
            out.append((tok.string, tok.line))
    except (tokenize.TokenError, IndentationError, SyntaxError):
        out = [(line, line) for line in source.splitlines()]
    return out


def js_code(source: str) -> list[str]:
    source = re.sub(r"/\*[\s\S]*?\*/", "", source)
    source = re.sub(r"(?<![:\w])//[^\n]*", "", source)
    return [(line, line) for line in source.splitlines()]


def count_file(path: Path) -> dict[str, int]:
    source = path.read_text(encoding="utf-8", errors="replace")
    pieces = python_code(source) if path.suffix == ".py" else js_code(source)
    counts: dict[str, int] = {}
    for text, line in pieces:
        if not QUICK.search(text):
            continue
        for name, (pattern, context) in RULES.items():
            if context is not None and not context.search(line):
                continue
            n = len(pattern.findall(text))
            if n:
                counts[name] = counts.get(name, 0) + n
    return counts


def scan() -> dict[str, dict[str, int]]:
    result = {}
    for path in sorted(TOOLS.rglob("*")):
        if path.suffix not in (".py", ".js", ".mjs") or not path.is_file() or not scannable(path):
            continue
        counts = count_file(path)
        if counts:
            result[path.relative_to(Path(__file__).resolve().parents[4]).as_posix()] = counts
    return result


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--update-baseline", action="store_true", help="rewrite the baseline with today's counts (by hand, after a count went down)")
    args = ap.parse_args()
    found = scan()
    if args.update_baseline:
        BASELINE.write_text(json.dumps(found, indent=1, sort_keys=True) + "\n", encoding="utf-8")
        print(f"wrote {BASELINE} ({len(found)} files, {sum(sum(c.values()) for c in found.values())} literals)")
        return 0
    for rel, counts in found.items():
        print(rel, counts)
    return 0


if __name__ == "__main__":
    sys.exit(main())
