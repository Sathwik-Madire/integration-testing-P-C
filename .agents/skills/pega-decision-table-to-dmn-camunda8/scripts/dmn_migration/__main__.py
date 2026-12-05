"""Command line.

    python -m dmn_migration table RULE.xml -o OUT.dmn [--camunda 7|8] [convert_decision_table options]
    python -m dmn_migration tree  RULE.xml -o OUT.dmn [--camunda 7|8] [convert_decision_tree options]
    python -m dmn_migration inspect RULE.xml | validate FILE.dmn [--target camunda7|camunda8] [--no-ttl-check]
    python -m dmn_migration run XML_DIR OUT_DIR [--camunda 7|8|both] [--no-allow-review]

``table`` and ``tree`` behave like the original convert_decision_table.py / convert_decision_tree.py (same options, report on
stdout, exit codes 0 ok, 1 error, 2 review, 3 nothing to convert); ``--camunda`` picks the copy of the original (default 7).
"""
from __future__ import annotations

if not __package__:  # started as `python .../scripts/dmn_migration ...` (the folder), not as `python -m dmn_migration`: make the folder's parent importable first
    import os as _os
    import runpy as _runpy
    import sys as _sys

    _here = _os.path.dirname(_os.path.abspath(__file__))
    _sys.path[:] = [p for p in _sys.path if _os.path.abspath(p or ".") != _here]  # the package folder itself must not shadow other modules
    _sys.path.insert(0, _os.path.dirname(_here))
    _runpy.run_module("dmn_migration", run_name="__main__", alter_sys=True)
    _sys.exit(0)

import json
import sys

from . import common, table, tree
from .runner import run


def _split_camunda(argv: list[str]) -> tuple[list[str], str]:
    argv, version = list(argv), "7"
    if "--camunda" in argv:
        i = argv.index("--camunda")
        version = argv[i + 1] if i + 1 < len(argv) else ""
        del argv[i:i + 2]
    return argv, version


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    command, rest = (argv[0], argv[1:]) if argv else ("", [])
    if command in ("table", "tree"):
        rest, version = _split_camunda(rest)
        if version not in ("7", "8"):
            print("--camunda must be 7 or 8", file=sys.stderr)
            return 1
        return (table if command == "table" else tree).main(rest, "camunda" + version)
    if command in ("inspect", "validate"):
        return common.main(["dmn_migration"] + argv)
    if command == "run" and len(rest) >= 2:
        flags = rest[2:]
        version = flags[flags.index("--camunda") + 1] if "--camunda" in flags else "both"
        result = run(rest[0], rest[1], camunda=version, allow_review="--no-allow-review" not in flags)
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        print(json.dumps({k: result[k] for k in ("status", "exit_code", "summary")}, indent=1, ensure_ascii=False))
        return result["exit_code"]
    print(__doc__.strip(), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
