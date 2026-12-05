""".claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json is the single source of the Camunda versions; its shape is a contract."""
import json
import re
import subprocess
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOLS = Path(__file__).resolve().parents[2]
TABLE = json.loads((_SKILLS / "camunda-e2e-pipeline" / "scripts" / "camunda-versions.json").read_text(encoding="utf-8"))
ENGINE = _SKILLS / "orkest-core" / "scripts" / "generation-state" / "engine.js"
STATUSES = {"current", "maintained", "unmaintained"}
ROW_FIELDS = {"id", "status", "starter", "java", "springBoot", "nodeJs", "c8ctl", "javaClient", "connectors", "restApi",
              "agentTemplate", "templateEngineVersion", "c8runDownload", "migration", "notes", "sources"}
MIGRATION_FIELDS = {"springBoot", "java", "starterVersion", "processTestVersion", "diagramConverter", "httpclient5", "httpcore5", "c8ctl",
                    "verified", "evidence"}


def test_lists_8_6_to_8_10_in_order():
    assert [v["id"] for v in TABLE["versions"]] == ["8.6", "8.7", "8.8", "8.9", "8.10"]


def test_default_is_one_of_the_versions():
    assert TABLE["default"] in {v["id"] for v in TABLE["versions"]}


def test_every_row_has_the_documented_fields_and_a_source():
    for row in TABLE["versions"]:
        assert set(row) == ROW_FIELDS, row["id"]
        assert row["status"] in STATUSES
        assert row["sources"], f"{row['id']} records no source"
        assert all(isinstance(s, str) and s for s in row["sources"])
        assert re.fullmatch(rf"{re.escape(row['id'])}\.\d+", row["templateEngineVersion"])


def test_confirmed_values_of_the_docs_fields_have_a_source_url():
    for row in TABLE["versions"]:
        values = [row["java"], row["springBoot"], row["nodeJs"], row["c8ctl"]]
        if row["agentTemplate"] is not None:
            assert "templateVersion" in row["agentTemplate"], row["id"]
            values.append(row["agentTemplate"]["templateVersion"])
        if any(v is not None for v in values):
            assert any(s.startswith("http") for s in row["sources"]), f"{row['id']} has values but no source URL"
        template_version = (row["agentTemplate"] or {}).get("templateVersion")
        assert template_version is None or (isinstance(template_version, int) and template_version >= 1), row["id"]


def test_starter_is_complete_and_follows_its_minor():
    for row in TABLE["versions"]:
        starter = row["starter"]
        assert set(starter) == {"groupId", "artifactId", "version"}
        assert all(isinstance(value, str) and value for value in starter.values())
        assert starter["version"].startswith(row["id"] + ".")


def test_unconfirmed_fields_are_null_never_empty():
    for row in TABLE["versions"]:
        for field in ("java", "springBoot", "nodeJs", "c8ctl", "javaClient", "connectors", "restApi", "c8runDownload"):
            assert row[field] is None or row[field] not in ("", {}, "unknown", "n/a"), (row["id"], field)


def test_engine_js_reads_this_table():
    out = subprocess.run(["node", "-e", f"const e=require({json.dumps(str(ENGINE))});console.log(JSON.stringify(e.ENGINES.camunda.versions))"],
                         capture_output=True, text=True, check=True).stdout
    assert json.loads(out) == [v["id"] for v in TABLE["versions"]]


def test_migration_rows_are_complete_and_marked_unverified_until_confirmed():
    with_migration = [v["id"] for v in TABLE["versions"] if v["migration"] is not None]
    assert with_migration == ["8.8", "8.9", "8.10"]
    for row in TABLE["versions"]:
        migration = row["migration"]
        if migration is None:
            continue
        assert set(migration) == MIGRATION_FIELDS, row["id"]
        assert migration["diagramConverter"], row["id"]
        assert migration["evidence"], row["id"]
        assert migration["verified"] is False, f"{row['id']}: verified may only become true with a docs.camunda.io source in 'sources'"


def test_engine_js_offers_the_migration_engine_the_rows_that_have_a_migration_stack():
    out = subprocess.run(["node", "-e", f"const e=require({json.dumps(str(ENGINE))});console.log(JSON.stringify(e.ENGINES.migration.versions))"],
                         capture_output=True, text=True, check=True).stdout
    assert json.loads(out) == [v["id"] for v in TABLE["versions"] if v["migration"] is not None]
