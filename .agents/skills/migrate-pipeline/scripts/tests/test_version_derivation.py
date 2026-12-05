"""The migration targets exist once, in the `migration` block of .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json; every list of them is derived or checked against it."""
import json
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOLS = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_SKILLS / "c7-intake" / "scripts"))

from c7c8.common import DEFAULT_TARGET, SUPPORTED_TARGETS  # noqa: E402
import intake  # noqa: E402

TABLE = json.loads((_SKILLS / "camunda-e2e-pipeline" / "scripts" / "camunda-versions.json").read_text(encoding="utf-8"))
TARGETS = [r["id"] for r in TABLE["versions"] if r.get("migration")]


def test_supported_targets_are_the_rows_with_a_migration_block():
    assert list(SUPPORTED_TARGETS) == TARGETS
    assert DEFAULT_TARGET == TABLE["default"]


def test_inventory_schema_enum_is_the_migration_targets():
    schema = json.loads((_SKILLS / "c7-assessment" / "scripts" / "inventory_schema.json").read_text(encoding="utf-8"))

    def find(node):
        if isinstance(node, dict):
            if "target" in node.get("properties", {}):
                yield node["properties"]["target"]
            for v in node.values():
                yield from find(v)
        elif isinstance(node, list):
            for v in node:
                yield from find(v)

    enums = [t["enum"] for t in find(schema) if "enum" in t]
    assert enums, "the schema no longer has a target enum"
    for enum in enums:
        assert enum == TARGETS, "inventory_schema.json cannot import the table: edit its target enum to match camunda-versions.json"


def test_intake_offers_the_migration_targets_newest_first():
    target = next(q for group in intake.GROUPS.values() for q in group[1] if q[0] == "target")
    assert target[2] == list(reversed(TARGETS))
    assert intake.CPT_FROM in TARGETS
    assert (next(r for r in TABLE["versions"] if r["id"] == intake.CPT_FROM)["migration"] or {}).get("processTestVersion")
