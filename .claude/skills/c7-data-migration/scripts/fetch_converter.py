#!/usr/bin/env python3
"""
fetch_converter.py -- download the official Camunda Diagram Converter CLI once, before a migration run.

    python .claude/skills/c7-data-migration/scripts/fetch_converter.py --target 8.9 --confirm-download

A migration run never downloads anything (convert_models.py falls back to the builtin converter when the JAR is
missing). This is the one step that does: it fetches the release recorded for the target in
.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json (`diagramConverter`) from github.com/camunda/camunda-7-to-8-migration-tooling
into <tools home>/diagram-converter/<version>/ (Camunda License 1.0; it is never copied into this repository).
A person runs it, not the agent: it needs --confirm-download so it cannot happen by accident.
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
from c7c8 import official  # noqa: E402
from c7c8.common import DEFAULT_TARGET, SUPPORTED_TARGETS, configure_stdio  # noqa: E402


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--target", default=DEFAULT_TARGET, choices=SUPPORTED_TARGETS)
    ap.add_argument("--component", choices=sorted(official.COMPONENTS), default="converter",
                    help="converter (default), data-migrator (the official Data Migrator) or recipes (OpenRewrite)")
    ap.add_argument("--confirm-download", action="store_true", help="really download from github.com")
    args = ap.parse_args()
    version = official.converter_version(args.target)
    if not args.confirm_download:
        print(f"Nothing downloaded. This would fetch the official {args.component} {version} from github.com "
              f"({official.RELEASES}) into {official.component_dir(args.component, version)}. Run again with --confirm-download.", file=sys.stderr)
        return 2
    print(f"Downloaded {official.download_component(args.component, version)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
