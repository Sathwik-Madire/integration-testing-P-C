"""integration_migration on real Pega exports (optional: skipped when none are available).

Looks for ``*.zip`` in ``PEGA_TEST_EXPORTS`` (default ``S:\\projects``), up to ``PEGA_TEST_EXPORTS_MAX_MB``
(default 3: decoding a large export takes minutes; set 100 to cover all four known exports). Each export goes through the pipeline's own stages
(extract the zip, write the rule XML) and then ``integration_migration.run``. The per-category counts of the four known
exports are what the original zip-based ``pega_zip_parser.py`` selected from the same exports (the parity baseline).
"""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest

import integration_migration as im
from parsers.rule_xml_export import export_rule_xml
from projects import ProjectEntry, prepare_source

EXPORTS = Path(os.environ.get("PEGA_TEST_EXPORTS", r"S:\projects"))
MAX_BYTES = float(os.environ.get("PEGA_TEST_EXPORTS_MAX_MB", "3")) * 1024 * 1024
ZIPS = sorted(z for z in EXPORTS.glob("*.zip") if z.stat().st_size <= MAX_BYTES) if EXPORTS.is_dir() else []

# parity baseline: what the original pega_zip_parser.py selected from each export
BASELINE = {
    "HSBCPaym": {"access_groups": 2, "access_roles": 5, "connectors": 2, "correspondence": 9, "data_pages": 1, "email_accounts": 2,
                 "integration_activities": 3, "job_schedulers": 1, "listeners": 1, "notifications": 1, "oauth_clients": 2,
                 "operators": 3, "queue_processors": 1, "service_packages": 3, "services": 2, "slas": 4, "work_groups": 3,
                 "workbaskets": 2},
    "BankProc": {"access_groups": 4, "access_roles": 6, "access_rules": 6, "connectors": 1, "correspondence": 1,
                 "correspondence_fragments": 2, "data_pages": 1, "integration_activities": 2, "oauth_clients": 2, "operators": 2,
                 "service_packages": 1, "services": 1, "work_groups": 1},
    "USBank": {"access_groups": 2, "access_roles": 5, "connectors": 2, "data_pages": 3, "oauth_clients": 2, "work_groups": 1},
    "Loan_Managament_Application": {"access_groups": 2, "access_roles": 5, "oauth_clients": 2, "work_groups": 1},
}
_cache: dict[str, tuple[Path, Path]] = {}


@pytest.fixture(scope="module")
def tmp_exports(tmp_path_factory):
    return tmp_path_factory.mktemp("integration-real")


def _decoded(zip_path: Path, base: Path) -> Path:
    """The pipeline's xml stage for one export (cached per module: decoding is the slow part)."""
    if zip_path.name not in _cache:
        root = base / zip_path.stem
        entry = ProjectEntry(name=zip_path.name, stem=zip_path.stem, path=zip_path, is_zip=True, mtime=zip_path.stat().st_mtime)
        source = prepare_source(entry, root)
        export_rule_xml(source, root / "xml")
        _cache[zip_path.name] = (root / "xml", root)
    return _cache[zip_path.name][0]


@pytest.mark.skipif(not ZIPS, reason="no Pega export zips found (set PEGA_TEST_EXPORTS / PEGA_TEST_EXPORTS_MAX_MB)")
@pytest.mark.parametrize("zip_path", ZIPS, ids=[z.stem for z in ZIPS])
def test_real_export(zip_path, tmp_exports):
    xml = _decoded(zip_path, tmp_exports)
    out = tmp_exports / ("out-" + zip_path.stem)
    started = time.time()
    r = im.run(xml, out)
    assert r["status"] in ("ok", "review"), r["issues"][:5]
    assert not [i for i in r["issues"] if i["severity"] == "error"]
    assert time.time() - started < 300
    assert r["summary"]["records_failed"] == 0
    for rel in ("parsed/integration-extract.json", "inventory.json", "run-summary.json", "mapped/c8-8.10/connector-mapping.json",
                "mapped/c8-8.9/connector-mapping.json", "mapped/c7/c7-connector-mapping.json", "plan/c8/MIGRATION_PLAN.md"):
        assert (out / rel).is_file(), rel
    inv = json.loads((out / "inventory.json").read_text(encoding="utf-8"))
    declared = inv["source"]["declared_instance_count"]
    assert declared is None or len(inv["instances"]) + sum(inv["skipped"].values()) == int(declared)
    for prefix, want in BASELINE.items():
        if zip_path.name.startswith(prefix):
            assert r["summary"]["per_category"] == want
    text = "".join(p.read_text(encoding="utf-8", errors="replace") for p in out.rglob("*.json"))
    assert "$2a$" not in text and "{pr}" not in text  # no bcrypt hashes or Pega-encrypted values leak into the outputs
