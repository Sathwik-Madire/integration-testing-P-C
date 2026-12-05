"""graph_schema.json: the optional testScenarios[] fields that explain why a test exists."""
import json
from pathlib import Path

import jsonschema
import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

SCHEMA = json.loads((Path(__file__).resolve().parents[1] / "graph_schema.json").read_text(encoding="utf-8"))
ITEM = SCHEMA["definitions"]["designBindings"]["properties"]["testScenarios"]["items"]
REQUIRED = ["scenarioId", "description", "coveredStepNodeIds", "coveredBpmnElementIds", "coveredSequenceFlowIds",
            "inputVariables", "expectedOutcome"]
BASE = {"scenarioId": "s", "description": "d", "coveredStepNodeIds": ["R1"], "coveredBpmnElementIds": ["A"],
        "coveredSequenceFlowIds": ["F"], "inputVariables": {}, "expectedOutcome": "o"}
RICH = {"purpose": "Why", "requirementIds": ["R1"], "kind": "happy-path", "assertions": ["it ends"], "decisionIds": ["D1"]}


def valid(item):
    return not list(jsonschema.Draft7Validator(ITEM).iter_errors(item))


def test_the_required_fields_did_not_change():
    assert ITEM["required"] == REQUIRED


def test_a_scenario_without_the_new_fields_is_still_valid():
    assert valid(BASE)


def test_a_scenario_with_all_new_fields_is_valid():
    assert valid({**BASE, **RICH})


@pytest.mark.parametrize("kind", ["happy-path", "gateway-branch", "dmn-rule", "error-boundary", "negative"])
def test_every_documented_kind_is_valid(kind):
    assert valid({**BASE, "kind": kind})


def test_an_unknown_kind_is_rejected():
    assert not valid({**BASE, "kind": "smoke"})


def test_unknown_fields_are_still_rejected():
    assert not valid({**BASE, "colour": "red"})


@pytest.mark.parametrize("field,bad", [("purpose", 3), ("requirementIds", "R1"), ("assertions", "x"), ("decisionIds", {})])
def test_new_fields_have_the_documented_types(field, bad):
    assert not valid({**BASE, field: bad})


C7_ITEM = json.loads((_SKILLS / "camunda7-e2e-pipeline" / "scripts" / "graph_schema.json").read_text(encoding="utf-8"))[
    "definitions"]["designBindings"]["properties"]["testScenarios"]["items"]


def test_a_pega_coverage_scenario_with_its_pega_rows_is_valid():
    """The Pega to Camunda 8 tests phase declares these (pega-camunda8-e2e-pipeline, stage-tests-pega-coverage.md)."""
    assert valid({**BASE, "kind": "pega-coverage", "pegaIds": ["WF-1", "EDGE-2"]})


@pytest.mark.parametrize("bad", ["WF-1", [3]])
def test_pega_ids_is_a_list_of_strings(bad):
    assert not valid({**BASE, "pegaIds": bad})


def test_kind_and_pega_ids_are_the_same_as_in_the_camunda7_schema():
    for field in ("kind", "pegaIds"):
        assert ITEM["properties"][field] == C7_ITEM["properties"][field]
