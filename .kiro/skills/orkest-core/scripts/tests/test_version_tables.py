"""Every engine that builds for a version reads it from .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json: the rows must be complete and engine.js must agree."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOLS = Path(__file__).resolve().parents[2]
TABLE = json.loads((_SKILLS / "camunda-e2e-pipeline" / "scripts" / "camunda-versions.json").read_text(encoding="utf-8"))
ENGINE = _SKILLS / "orkest-core" / "scripts" / "generation-state" / "engine.js"

# Camunda 8 rows are held to the stricter contract in test_camunda_versions.py; this file checks the keys every build engine needs.
REQUIRED = {"camunda8": ("id", "starter", "java", "springBoot"), "camunda7": ("id", "starter", "springBoot", "java")}
STARTER_KEYS = ("groupId", "artifactId", "version")


def blocks():
    return {"camunda8": TABLE, "camunda7": TABLE["camunda7"]}


@pytest.mark.parametrize("name", ["camunda8", "camunda7"])
def test_every_row_has_the_keys_a_build_needs(name):
    table = blocks()[name]
    assert table["versions"], f"{name} lists no version"
    for row in table["versions"]:
        for key in REQUIRED[name]:
            assert row.get(key) not in (None, "", {}), f"{name} {row.get('id')}: '{key}' is missing"
        starter = row["starter"]
        assert isinstance(starter, dict) and all(starter.get(k) for k in STARTER_KEYS), f"{name} {row['id']}: starter needs {STARTER_KEYS}"
        assert starter["version"], row["id"]


@pytest.mark.parametrize("name", ["camunda8", "camunda7"])
def test_ids_are_unique_and_the_default_is_listed(name):
    table = blocks()[name]
    ids = [r["id"] for r in table["versions"]]
    assert len(ids) == len(set(ids)), f"{name} repeats an id"
    assert table["default"] in ids


def test_a_camunda7_row_pins_its_starter_to_its_id():
    for row in TABLE["camunda7"]["versions"]:
        assert row["starter"]["version"] == row["id"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is needed to load engine.js")
def test_engine_js_versions_are_the_table_versions():
    code = ("const {ENGINES}=require(process.argv[1]);"
            "console.log(JSON.stringify(Object.fromEntries(Object.entries(ENGINES).filter(([,e])=>e.versions).map(([k,e])=>[k,{v:e.versions,d:e.defaultVersion}]))))")
    out = subprocess.run(["node", "-e", code, str(ENGINE)], capture_output=True, text=True, encoding="utf-8", check=True).stdout
    seen = json.loads(out)
    c8 = [r["id"] for r in TABLE["versions"]]
    c7 = [r["id"] for r in TABLE["camunda7"]["versions"]]
    assert seen["camunda"] == {"v": c8, "d": TABLE["default"]}
    # a Pega migration targets only the versions the table lists in pegaTargetVersions, each one a Camunda 8 row
    assert set(TABLE["pegaTargetVersions"]) <= set(c8)
    assert seen["pega-camunda8"] == {"v": TABLE["pegaTargetVersions"], "d": TABLE["pegaTargetVersions"][0]}
    assert seen["camunda7"] == {"v": c7, "d": TABLE["camunda7"]["default"]}
    assert seen["pega-camunda7"] == seen["camunda7"]
    # migration may target only the Camunda 8 rows that record a migration stack
    assert seen["migration"]["v"] == [r["id"] for r in TABLE["versions"] if r.get("migration")]
