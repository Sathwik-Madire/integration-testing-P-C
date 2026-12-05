"""Headless entry point for Orkest AI Studio: build the graph for one Pega export.

    python worker.py --source <export folder or .zip> --out <output dir> [--force]

Prints one JSON line per progress step ({"stage","message"}) and a final
{"stage":"result", ...} line, so Studio can stream it. Nothing is written
outside --out (the export itself is read-only).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

os.environ["PEGA_NO_DOTENV"] = "1"
sys.path.insert(0, str(Path(__file__).resolve().parent))

from pipeline_runner import run_pipeline  # noqa: E402
from projects import ProjectEntry  # noqa: E402
from report import write_report  # noqa: E402


def _emit(stage: str, message: str, **extra: object) -> None:
    print(json.dumps({"stage": stage, "message": message, **extra}), flush=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--docs", help="folder of converted documents to compare with (default: context/docs beside --out)")
    args = ap.parse_args()

    src = Path(args.source).resolve()
    if not src.exists():
        _emit("error", f"Source not found: {src}")
        return 2
    is_zip = src.is_file() and src.suffix.lower() == ".zip"
    stem = src.stem if is_zip else src.name
    entry = ProjectEntry(stem.split("_", 1)[0], stem, src, is_zip, src.stat().st_mtime)
    out = Path(args.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    try:
        result = asyncio.run(run_pipeline(entry, out, force=args.force, progress=_emit))
    except Exception as exc:  # report, never a traceback with paths into the browser
        _emit("error", f"{type(exc).__name__}: {exc}")
        return 1
    # The coverage file was written by the pipeline's verify step above, so the report can read it.
    write_report(out, Path(args.docs).resolve() if args.docs else None)
    _emit("result", "ok", **result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
