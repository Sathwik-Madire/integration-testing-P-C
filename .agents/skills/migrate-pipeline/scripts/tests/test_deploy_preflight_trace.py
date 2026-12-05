"""deploy_preflight.py: an old expression kept in a task header is a trace, not a blocker; anything executable still blocks."""
from __future__ import annotations

from pathlib import Path

import deploy_preflight as dp
from c7c8.common import Project

NAMESPACES = 'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"'


def _project(tmp_path: Path, extra_definitions: str = "", flow_extra: str = "") -> Project:
    root = tmp_path / "loan"
    (root / "resources").mkdir(parents=True)
    (root / "resources" / "loan.bpmn").write_text(
        f'<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions {NAMESPACES} {extra_definitions} id="d">'
        '<bpmn:process id="loan" isExecutable="true"><bpmn:startEvent id="s"/>'
        '<bpmn:serviceTask id="t" name="Score"><bpmn:extensionElements><zeebe:taskHeaders>'
        '<zeebe:header key="delegateExpression" value="${creditScoreDelegate}"/></zeebe:taskHeaders>'
        '<zeebe:taskDefinition type="creditScoreDelegate" retries="2"/></bpmn:extensionElements></bpmn:serviceTask>'
        f'<bpmn:endEvent id="e"/><bpmn:sequenceFlow id="f1" sourceRef="s" targetRef="t"/><bpmn:sequenceFlow id="f2" sourceRef="t" targetRef="e" {flow_extra}/></bpmn:process></bpmn:definitions>',
        encoding="utf-8")
    return Project(root)


def test_a_trace_in_a_task_header_is_a_warning_and_does_not_block(tmp_path):
    rep = dp.run(_project(tmp_path))
    assert rep["status"] == "PASSED"
    rows = {r["check"]: r for r in rep["rows"]}
    assert rows["c7-trace"]["level"] == "WARNING" and "never evaluated" in rows["c7-trace"]["detail"]
    assert "c7-residue" not in rows


def test_an_old_expression_anywhere_executable_still_blocks(tmp_path):
    rep = dp.run(_project(tmp_path, flow_extra='name="${approved}"'))
    assert rep["status"] == "FAILED" and any(r["check"] == "c7-residue" for r in rep["rows"])


def test_the_camunda_7_namespace_still_blocks_even_beside_a_trace(tmp_path):
    rep = dp.run(_project(tmp_path, extra_definitions='xmlns:camunda="http://camunda.org/schema/1.0/bpmn"'))
    assert rep["status"] == "FAILED" and any(r["check"] == "c7-residue" for r in rep["rows"])
