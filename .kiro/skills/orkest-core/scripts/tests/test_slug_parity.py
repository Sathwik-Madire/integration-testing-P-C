"""The Python tools and the state engine must derive the same project slug, or the pipeline rejects the project."""
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import graph_common as gc  # noqa: E402
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

ENGINE = Path(__file__).resolve().parents[1] / "generation-state" / "engine.js"

TITLES = [
    "Loan Approval Workflow Automation",
    "Café Orders & Returns!",
    "  Spaced   out   title  ",
    "Naïve Résumé Screening — Phase 2",
    "A" * 90,
    "word " * 30,                       # cut lands on a word boundary
    "Customer Onboarding for the Truviq Group's Retail Banking Division",   # cut lands mid-title
    "ÀÉÎÕÜ Ñandú",
]


@pytest.mark.parametrize("title", TITLES)
def test_engine_accepts_the_python_slug(title, tmp_path):
    slug = gc.slugify_project_name(title)
    assert len(slug) <= gc.SLUG_MAX_LENGTH and not slug.endswith("-") and slug == slug.lower()
    project = tmp_path / slug
    project.mkdir()
    res = subprocess.run(["node", str(ENGINE), "init", "--project", str(project), "--engine", "camunda", "--name", title, "--engine-version", "8.9"],
                         capture_output=True, text=True)
    assert res.returncode == 0, f"engine derived a different slug for {title!r}: {res.stdout}{res.stderr}"


def test_length_limit_is_the_engines():
    assert gc.SLUG_MAX_LENGTH == 48


@pytest.mark.parametrize("title", TITLES)
def test_migration_inventory_derives_the_same_slug(title):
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
    from c7c8.common import SLUG_MAX_LENGTH, slugify
    assert SLUG_MAX_LENGTH == gc.SLUG_MAX_LENGTH
    assert slugify(title) == gc.slugify_project_name(title)
