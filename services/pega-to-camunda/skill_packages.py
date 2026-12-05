"""Where the conversion packages live: inside their skills, not in this service.

``dmn_migration`` (Pega decision tables and trees to DMN) and ``ui_migration`` (questionnaires, e-mails, reports and portals to React) are the scripts of the
skills that own them, so the service finds them there. ``ensure_on_path("dmn_migration")`` makes ``import dmn_migration`` work from this service.
"""
from __future__ import annotations

import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
# package -> the skill scripts folder that holds it
HOME = {
    "dmn_migration": REPO / ".claude" / "skills" / "pega-decision-table-to-dmn-camunda8" / "scripts",
    "integration_migration": REPO / ".claude" / "skills" / "orkest-core" / "scripts",
    "ui_migration": REPO / ".claude" / "skills" / "pega-ui-foundation" / "scripts",
}


# flat script folders the service tests import modules from by name (the connector, scheduler and decode scripts of the Pega skills)
FLAT = [REPO / ".claude" / "skills" / name / "scripts" for name in (
    "pega-connector-to-camunda8",
    "pega-connector-to-camunda7",
    "pega-job-scheduler-to-camunda8",
    "pega-job-scheduler-to-camunda7",
    "pega-integration-migration-camunda8",
    "pega-integration-migration-camunda7",
    "pega-camunda8-e2e-pipeline",
    "orkest-core",
)]


def ensure_flat_on_path() -> None:
    for home in FLAT:
        if str(home) not in sys.path:
            sys.path.insert(0, str(home))


def ensure_on_path(package: str) -> None:
    """Puts the skill folder holding `package` on sys.path (once). A package with no home here is left to the normal import."""
    home = HOME.get(package)
    if home is not None and str(home) not in sys.path:
        sys.path.insert(0, str(home))
