"""Shared paths and helpers of the migration tool tests (a plain module, not conftest.py: several conftest files exist under tools/)."""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

MIGRATE = Path(__file__).resolve().parent.parent  # tools/migrate
REPO_ROOT = Path(__file__).resolve().parents[5]
TOOLS = MIGRATE
SAMPLES = MIGRATE / "samples"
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


# The migration scripts live in the skills that own them (c7-*, c8-*, juel-to-feel, migrate-pipeline), not in one folder.
MIGRATION_SKILLS = sorted(d.name for d in _SKILLS.iterdir() if d.is_dir() and (d.name.startswith(("c7-", "c8-")) or d.name in ("migrate-pipeline", "juel-to-feel")))


def script(name: str) -> Path:
    """The path of a migration script by file name, wherever its skill keeps it."""
    hits = [_SKILLS / skill / "scripts" / name for skill in MIGRATION_SKILLS if (_SKILLS / skill / "scripts" / name).is_file()]
    if len(hits) != 1:
        raise FileNotFoundError(f"{name}: found in {len(hits)} migration skills")
    return hits[0]


def run_tool(script_name: str, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(script(script_name)), *args],
                          capture_output=True, text=True, cwd=REPO_ROOT)
