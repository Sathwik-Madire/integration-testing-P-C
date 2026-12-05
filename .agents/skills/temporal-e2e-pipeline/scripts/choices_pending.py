"""choices_pending.py -- Temporal: what the person chose for each activity step (the counterpart of .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py phase1-pending, which is Camunda 8 only).

    python .claude/skills/temporal-e2e-pipeline/scripts/choices_pending.py --graph projects/<slug>/requirements/<slug>-req-graph.json

Reads Studio's signed <slug>-connector-choices.json beside the graph and prints USER <option>, AGENT or SKIP per activity node (option ids: configuration/connector-options.json).
Exit 1: AWAITING-CHOICE (Studio asked and a step has none: stop and tell the person to choose in Studio) or CHOICES-INVALID. Read-only.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import graph_common as gc  # noqa: E402


def run(graph_path, key_file=None) -> int:
    return gc.choices_pending(graph_path, "temporal", key_file)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--graph", required=True)
    ap.add_argument("--key-file")
    args = ap.parse_args()
    sys.exit(run(args.graph, Path(args.key_file) if args.key_file else None))


if __name__ == "__main__":
    main()
