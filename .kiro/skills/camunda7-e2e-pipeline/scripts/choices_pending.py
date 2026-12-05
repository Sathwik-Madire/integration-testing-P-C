"""choices_pending.py -- Camunda 7 and Pega to Camunda 7: what the person chose for each integration step (the Camunda 7 counterpart of
.claude/skills/camunda-e2e-pipeline/scripts/graph_query.py phase1-pending, which does not apply to this engine).

    python .claude/skills/camunda7-e2e-pipeline/scripts/choices_pending.py --graph projects/<slug>/requirements/<slug>-req-graph.json [--bindings ...] [--key-file ...]

Reads Studio's signed <slug>-connector-choices.json beside the graph. Prints one line per connector node with what must be bound:
  USER <option>   the person chose it: bind exactly that (option ids: configuration/connector-options.json)
  AGENT           the person left it to the agent: choose only among the Camunda 7 options and write the reason in decisionReason
  SKIP            another alternative was chosen: bind nothing
Exit 1 when Studio asked for a choice and a connector node has none yet (AWAITING-CHOICE: stop and tell the person to choose in Studio), or when the
file cannot be trusted (CHOICES-INVALID). Exit 0 otherwise, including when no choices file exists (every step then follows camunda7-development).
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import graph_common as gc  # noqa: E402


def run(graph_path, key_file=None) -> int:
    return gc.choices_pending(graph_path, "camunda7", key_file)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--graph", required=True)
    ap.add_argument("--key-file")
    args = ap.parse_args()
    sys.exit(run(args.graph, Path(args.key_file) if args.key_file else None))


if __name__ == "__main__":
    main()
