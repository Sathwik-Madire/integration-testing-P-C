"""One id rule for groups and roles (identity.slug) across integration_migration and ui_migration.

(a) the rule itself; (b) on real exports (``PEGA_TEST_EXPORTS``, default ``S:\\projects``, up to ``PEGA_TEST_EXPORTS_MAX_MB``,
default 3; skipped when absent) every access group has the same id in integration_migration's access output and as the portal
role (``app_role``) in ui_migration's portalConfig, and ids written by both never mean different things.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from identity import slug


@pytest.mark.parametrize("name,expected", [
    ("Maker@hsbc", "maker-hsbc"), ("HSBCPaym:Users", "hsbcpaym-users"), ("", "unnamed"), (None, "unnamed"),
    ("  --A  b__C--  ", "a-b-c"), ("Already-fine", "already-fine"), ("@@@", "unnamed"),
])
def test_slug_cases(name, expected):
    assert slug(name) == expected


def test_slug_separator_and_idempotence():
    assert slug("Pay Ment:App", sep="_") == "pay_ment_app"
    for n in ("Maker@hsbc", "HSBCPaym:Users", "x y"):
        assert slug(slug(n)) == slug(n)


def test_the_access_converter_uses_the_shared_rule():
    import integration_migration
    acc = integration_migration._skill_module("pega-access-to-camunda8", "access_to_authorizations")
    assert acc.slug is slug
    out = acc.build({"accessGroups": [{"name": "HSBCPaym:Users", "roles": ["HSBCPaym:User4"]}], "roles": [{"name": "HSBCPaym:User4"}]})
    assert [g["id"] for g in out["groups"]] == ["hsbcpaym-users"] and [r["id"] for r in out["roles"]] == ["hsbcpaym-user4"]


EXPORTS = Path(os.environ.get("PEGA_TEST_EXPORTS", r"S:\projects"))
MAX_BYTES = float(os.environ.get("PEGA_TEST_EXPORTS_MAX_MB", "3")) * 1024 * 1024
ZIPS = sorted(z for z in EXPORTS.glob("*.zip") if z.stat().st_size <= MAX_BYTES) if EXPORTS.is_dir() else []


@pytest.mark.skipif(not ZIPS, reason="no Pega export zips found (set PEGA_TEST_EXPORTS / PEGA_TEST_EXPORTS_MAX_MB)")
@pytest.mark.parametrize("zip_path", ZIPS, ids=[z.stem for z in ZIPS])
def test_group_and_role_ids_agree_on_real_exports(zip_path, tmp_path):
    import integration_migration
    import ui_migration
    from parsers.rule_xml_export import export_rule_xml
    from projects import ProjectEntry, prepare_source

    entry = ProjectEntry(name=zip_path.name, stem=zip_path.stem, path=zip_path, is_zip=True, mtime=zip_path.stat().st_mtime)
    export_rule_xml(prepare_source(entry, tmp_path), tmp_path / "xml")
    ints = integration_migration.run(tmp_path / "xml", tmp_path / "int")
    assert ints["status"] in ("ok", "review"), ints["issues"][:3]
    ui = ui_migration.run(tmp_path / "xml", tmp_path / "ui", features=["portals"], allow_review=True)
    cfg_path = tmp_path / "ui" / "portals" / "portalConfig.json"
    assert cfg_path.is_file(), ui.get("status")
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))

    for target in ("c8", "c7"):
        access = json.loads((tmp_path / "int" / "converted" / f"access-{target}.json").read_text(encoding="utf-8"))
        mine = {g["pega"].lower(): g["id"] for g in access["groups"]}
        # (1) every access group the UI knows has the id the integration output gives it
        for pega_group, d in cfg["access_groups"].items():
            assert mine.get(pega_group.lower(), d["app_role"]) == d["app_role"], (target, pega_group)
        # (2) the ids both write never mean different things
        ui_access = {d["app_role"]: pega_group.lower() for pega_group, d in cfg["access_groups"].items()}
        ui_queues = {w["camunda_group"] for w in cfg["work_queues"].values()}
        for pega_name, gid in mine.items():
            assert gid not in ui_queues, (target, "an access group id is also a work-queue id", gid)
            if gid in ui_access:
                assert ui_access[gid] == pega_name, (target, gid)
        # (3) role ids built from Pega role names follow the same rule in both outputs
        ui_roles = {n.lower(): d["app_role"] for n, d in cfg["pega_roles"].items()}
        for r in access["roles"]:
            if r["pega"].lower() in ui_roles:
                assert r["id"] == ui_roles[r["pega"].lower()], (target, r["pega"])
