"""doc_to_graph --connector-profile: a Camunda 7 graph carries no Camunda 8 connector vocabulary; a Camunda 8 graph keeps it."""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

TOOL = Path(__file__).resolve().parents[1] / "doc_to_graph.py"
BRD = "# Order Intake\n\nThe system shall call the customer REST API to fetch the account and send an email notice. The clerk reviews the order.\n"


def build(tmp_path, *extra):
    src = tmp_path / "brd.md"
    src.write_text(BRD, encoding="utf-8")
    env = {**os.environ, "PROJECTS_DIR": str(tmp_path / "projects")}
    res = subprocess.run([sys.executable, str(TOOL), "--sources", str(src), "--project-name", "Order Intake", "--dry-run", *extra], capture_output=True, text=True, env=env, cwd=tmp_path)
    assert res.returncode == 0, res.stdout + res.stderr
    return json.loads((tmp_path / "projects" / "order-intake" / "requirements" / "order-intake-req-graph.json").read_text(encoding="utf-8"))


def connectors(graph):
    return [n for n in graph["nodes"] if n["type"] == "connector"]


def test_camunda7_graph_has_no_camunda8_connector_vocabulary(tmp_path):
    graph = build(tmp_path, "--connector-profile", "camunda7")
    found = connectors(graph)
    assert found, "the dry run should find a connector step"
    for n in found:
        assert "ootbTemplateHint" not in n and "pathHint" not in n
        assert {"protocol", "direction", "targetSystem"} <= set(n)
    assert graph["capabilityFlags"]["has.ootbConnectors"] is False and graph["capabilityFlags"]["has.customConnectors"] is False
    assert graph["capabilityFlags"]["has.integrationCandidates"] is True


def test_camunda8_graph_keeps_the_hints(tmp_path):
    for n in connectors(build(tmp_path)):
        assert "ootbTemplateHint" in n and "pathHint" in n


def test_the_profile_is_read_from_the_project_state_when_not_given(tmp_path):
    state = tmp_path / "projects" / "order-intake" / ".agents"
    state.mkdir(parents=True)
    (state / "generation-state.json").write_text(json.dumps({"engine": "pega-camunda7"}), encoding="utf-8")
    for n in connectors(build(tmp_path)):
        assert "ootbTemplateHint" not in n and "pathHint" not in n


@pytest.mark.parametrize("profile", ["kogito", "temporal"])
def test_every_profile_name_is_accepted(tmp_path, profile):
    for n in connectors(build(tmp_path, "--connector-profile", profile)):
        assert "pathHint" not in n


def test_the_extraction_prompt_shows_the_camunda8_hints_only_for_camunda8(tmp_path):
    for profile, shown in (("camunda8", True), ("camunda7", False), ("kogito", False), ("temporal", False)):
        folder = tmp_path / profile
        folder.mkdir()
        src = folder / "brd.md"
        src.write_text(BRD, encoding="utf-8")
        env = {**os.environ, "PROJECTS_DIR": str(folder / "projects")}
        res = subprocess.run([sys.executable, str(TOOL), "--sources", str(src), "--project-name", "Order Intake", "--prepare-extraction", "--connector-profile", profile], capture_output=True, text=True, env=env, cwd=folder)
        assert res.returncode == 0, res.stdout + res.stderr
        bundle = json.loads((folder / "projects" / "order-intake" / "requirements" / "order-intake-extraction-input.json").read_text(encoding="utf-8"))
        assert ("ootbTemplateHint" in bundle["instructions"]) is shown
