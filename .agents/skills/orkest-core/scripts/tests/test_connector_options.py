"""configuration/connector-options.json is the one source of the Camunda 7, Kogito and Temporal options: every other copy is checked against it, and the
per-engine tables that used to repeat the ids are gone from the tools."""
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import connector_options as co  # noqa: E402

FILE = json.loads((REPO / "configuration" / "connector-options.json").read_text(encoding="utf-8"))["profiles"]
STUDIO_PROFILE = REPO / "apps" / "studio" / "server" / "src" / "connector-profile.ts"
REGISTRY = "const {ENGINES}=require('./.claude/skills/orkest-core/scripts/generation-state/engine.js');console.log(JSON.stringify([...new Set(Object.values(ENGINES).map(e=>e.connectorProfile))]))"


def test_the_profiles_are_exactly_the_non_camunda8_registry_profiles():
    out = subprocess.run(["node", "-e", REGISTRY], cwd=REPO, capture_output=True, text=True, check=True).stdout
    assert set(FILE) == set(json.loads(out)) - {"camunda8"}


@pytest.mark.parametrize("name", list(FILE))
def test_every_option_has_a_unique_id_a_mechanism_and_a_recommendation_that_exists(name):
    options = FILE[name]["options"]
    ids = [o["id"] for o in options]
    assert len(ids) == len(set(ids)) and all(o.get("mechanism") for o in options)
    assert set(FILE[name]["recommended"].values()) <= set(ids)
    assert co.option_ids(name) == tuple(ids) and co.node_type(name) == FILE[name]["nodeTypes"][0]


def test_every_template_option_id_of_the_camunda7_index_is_a_camunda7_option():
    index = json.loads((_SKILLS / "camunda7-bpmn" / "assets" / "element-templates" / "index.json").read_text(encoding="utf-8"))["templates"]
    assert {t["optionId"] for t in index} <= set(co.option_ids("camunda7"))
    assert FILE["camunda7"]["templateIndex"] == ".claude/skills/camunda7-bpmn/assets/element-templates/index.json"


def test_the_python_side_keeps_no_option_table_of_its_own():
    kinds = {m for name in FILE for m in co.binding_kinds(name)}  # a binding kind may share its word with an option id (delegate)
    ids = [i for name in FILE for i in co.option_ids(name) if i not in kinds]
    for path in [*_SKILLS.glob("*/scripts/graph_check.py"), *_SKILLS.glob("*/scripts/choices_pending.py"), _SKILLS / "orkest-core" / "scripts" / "graph_common.py"]:
        text = path.read_text(encoding="utf-8")
        found = [i for i in ids if re.search(rf"[\"']{re.escape(i)}[\"']", text)]
        assert not found, f"{path.relative_to(REPO)} writes option ids {found}; read them from configuration/connector-options.json"
        assert not re.search(r"\b(KOGITO_OPTIONS|TEMPORAL_OPTIONS|CAMUNDA7_OPTION_IDS|CAMUNDA7_MECHANISMS|OPTION_IDS)\b", text), path.name


def test_studio_reads_a_file_and_writes_no_option_id_in_its_profile_code():
    if not STUDIO_PROFILE.is_file():
        pytest.skip("Studio is not in this checkout")
    text = STUDIO_PROFILE.read_text(encoding="utf-8")
    assert "connector-options.json" in text
    stray = [i for name in FILE for i in co.option_ids(name) if re.search(rf"[\"']{re.escape(i)}[\"']", text)]
    assert not stray, f"connector-profile.ts writes option ids {stray}; they belong in configuration/connector-options.json"


def test_the_old_studio_copy_has_the_same_ids_while_it_exists():
    old = REPO / "apps" / "studio" / "server" / "src" / "connector-options.json"
    if not old.is_file():
        pytest.skip("Studio reads the configuration file now")
    data = json.loads(old.read_text(encoding="utf-8"))
    for key, name in {"c7": "camunda7", "integration": "kogito", "activity": "temporal"}.items():
        key = name if name in data else key
        assert [o["id"] for o in data[key]["options"]] == list(co.option_ids(name)), f"{key} differs from configuration/connector-options.json"
