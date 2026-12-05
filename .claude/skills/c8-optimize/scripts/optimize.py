#!/usr/bin/env python3
"""
optimize.py -- Stage 9 (opt-in) optimization proposals for <ws>/resources/.

    python .claude/skills/c8-optimize/scripts/optimize.py --project projects/<slug> [--list | --apply <id> --approve]

--list (default) prints the suggestion table and never modifies anything. --apply needs --approve.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-test-to-cpt" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-api-to-camundaclient" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-forms-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-bpmn-conversion" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-deploy" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-intake" / "scripts"))
sys.path.insert(0, str(_SKILLS / "juel-to-feel" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-optimize" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-remediation" / "scripts"))

from c7c8 import optimize  # noqa: E402
from c7c8.common import Project  # noqa: E402


def main() -> int:
    from c7c8.common import configure_stdio
    configure_stdio()
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--list", action="store_true", help="print the suggestion table (the default action)")
    ap.add_argument("--apply", metavar="ID")
    ap.add_argument("--approve", action="store_true")
    args = ap.parse_args()
    if args.list and args.apply:
        ap.error("--list and --apply are mutually exclusive")
    project = Project(Path(args.project))
    if args.apply:
        try:
            optimize.apply(project, args.apply, args.approve)
        except (PermissionError, NotImplementedError, KeyError) as e:
            print(f"ERROR: {e}", file=sys.stderr)
            return 1
        return 0
    rows = optimize.analyze(project)
    if not rows:
        print("No optimization suggestions.")
    for s in rows:
        print(f"{s.id}\t{s.elementId}\t{s.kind}\t{s.equivalence}\t{s.docsUrl}\n    {s.rationale}\n    risk: {s.risk}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
