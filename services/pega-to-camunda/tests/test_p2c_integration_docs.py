"""The data files and the skill documentation of the Pega integration skills are intact.

The integration converters live in the ``-camunda7`` / ``-camunda8`` skills (``.claude/skills``), not in this service.
"""
import json
import re
from pathlib import Path

SKILLS = Path(__file__).resolve().parents[3] / ".claude" / "skills"
SPLIT = [f"pega-{kind}-camunda{v}" for kind in ("connector-to", "job-scheduler-to", "service-to", "access-to") for v in ("7", "8")]
SPLIT += [f"pega-integration-migration-camunda{v}" for v in ("7", "8")]


def _json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))  # utf-8, not utf-8-sig: a byte-order mark must fail here


def test_catalogs_and_mapping_table_load():
    c8 = _json(SKILLS / "pega-connector-to-camunda8" / "scripts" / "c8-connector-catalog.json")
    assert {"8.9", "8.10"} <= set(c8["tags"])
    c7 = _json(SKILLS / "pega-connector-to-camunda7" / "scripts" / "c7-connector-catalog.json")
    assert c7["connectors"]["http"]["inputs"]
    for v in ("7", "8"):
        mapping = _json(SKILLS / f"pega-integration-migration-camunda{v}" / "assets" / "mapping.json")
        assert mapping["entries"] and all({"match", "category", f"c{v}"} <= set(e) for e in mapping["entries"])


def test_split_skill_docs_have_valid_frontmatter():
    for name in SPLIT:
        text = (SKILLS / name / "SKILL.md").read_text(encoding="utf-8")
        m = re.match(r"---\r?\n(.*?)\r?\n---\r?\n", text, re.S)
        assert m, name
        found = re.search(r"^name:\s*(\S+)", m.group(1), re.M).group(1)
        desc = re.search(r"^description:\s*(.+)", m.group(1), re.M).group(1)
        assert found == name and 1 <= len(desc) <= 1024, name


def test_a_split_skill_mentions_only_its_own_engine_script_folders():
    """A -camunda7 skill must not call a script folder of a -camunda8 skill, and the other way round."""
    for name in SPLIT:
        other = "camunda8" if name.endswith("camunda7") else "camunda7"
        text = (SKILLS / name / "SKILL.md").read_text(encoding="utf-8")
        assert not re.search(r"skills/pega-[a-z-]+-%s/scripts" % other, text), name
