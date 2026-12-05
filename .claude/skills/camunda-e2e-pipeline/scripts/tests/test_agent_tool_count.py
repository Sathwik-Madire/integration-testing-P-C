"""Check [9d]: an AI Agent sub-process needs at least two tools; with one tool or none the process uses the AI Agent task instead."""
import pytest

JOB = "io.camunda.agenticai:aiagent:subprocess:2"


def bpmn(tools: int, steps: int = 0) -> str:
    """An agent sub-process with `tools` activities nothing enters, and `steps` activities that the first tool's flow enters (steps of a tool, not tools)."""
    kids = "".join(f'<bpmn:serviceTask id="T{i}" />' for i in range(tools)) + "".join(f'<bpmn:serviceTask id="S{i}" />' for i in range(steps))
    flows = "".join(f'<bpmn:sequenceFlow id="F{i}" sourceRef="T0" targetRef="S{i}" />' for i in range(steps))
    return ('<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" '
            'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="D" targetNamespace="x"><bpmn:process id="p" isExecutable="true">'
            f'<bpmn:adHocSubProcess id="Agent_0"><bpmn:extensionElements><zeebe:taskDefinition type="{JOB}" /></bpmn:extensionElements>{kids}{flows}</bpmn:adHocSubProcess>'
            '</bpmn:process></bpmn:definitions>')


def run(gcheck, tmp_path, xml):
    f = tmp_path / "a.bpmn"
    f.write_text(xml, encoding="utf-8")
    report = gcheck.Report("demo")
    gcheck.check_9d_agent_tools([f], report)
    return [e["message"] for e in report.errors]


def test_two_tools_pass(gcheck, tmp_path):
    assert run(gcheck, tmp_path, bpmn(2)) == []


@pytest.mark.parametrize("tools", [0, 1])
def test_fewer_than_two_tools_is_an_agent_task(gcheck, tmp_path, tools):
    errors = run(gcheck, tmp_path, bpmn(tools))
    assert len(errors) == 1 and "use the AI Agent task" in errors[0]


def test_an_activity_a_flow_enters_is_a_step_not_a_tool(gcheck, tmp_path):
    assert run(gcheck, tmp_path, bpmn(2, steps=3)) == []
    assert len(run(gcheck, tmp_path, bpmn(1, steps=3))) == 1


def test_an_agent_task_and_a_plain_sub_process_are_not_checked(gcheck, tmp_path):
    xml = bpmn(0).replace(JOB, "io.camunda.agenticai:aiagent:task:2").replace("aiagent:task:2", "other")
    assert run(gcheck, tmp_path, xml) == []
