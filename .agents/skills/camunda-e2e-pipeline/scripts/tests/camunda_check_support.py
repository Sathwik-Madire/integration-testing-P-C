"""Plain helpers shared by the Camunda check tests (constants and builders, no fixtures). They live in their own
module so tests import them by a name no other tests folder has; `from conftest import` resolves to whichever
conftest.py pytest imported first and fails when several tests folders run in one session."""

SLUG = "demo"
BPMN = """<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="Defs">
  <bpmn:process id="demo" isExecutable="true">
    <bpmn:startEvent id="Start"><bpmn:outgoing>F1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:exclusiveGateway id="Gw" default="F3"><bpmn:incoming>F1</bpmn:incoming><bpmn:outgoing>F2</bpmn:outgoing><bpmn:outgoing>F3</bpmn:outgoing></bpmn:exclusiveGateway>
    <bpmn:endEvent id="EndYes"><bpmn:incoming>F2</bpmn:incoming></bpmn:endEvent>
    <bpmn:endEvent id="EndNo"><bpmn:incoming>F3</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="F1" sourceRef="Start" targetRef="Gw" />
    <bpmn:sequenceFlow id="F2" sourceRef="Gw" targetRef="EndYes" />
    <bpmn:sequenceFlow id="F3" sourceRef="Gw" targetRef="EndNo" />
  </bpmn:process>
</bpmn:definitions>
"""
HASH_ME = {"demo.bpmn": "AUTO"}


def scenario(sid, elements, flows, steps, **extra):
    return {"scenarioId": sid, "description": sid, "coveredStepNodeIds": steps, "coveredBpmnElementIds": elements,
            "coveredSequenceFlowIds": flows, "inputVariables": {}, "expectedOutcome": "done", **extra}


def two_scenarios():
    """Together they cover every end event, flow and gateway branch of the demo process and both steps."""
    return [scenario("yes-path", ["Start", "Gw", "EndYes"], ["F1", "F2"], ["R1"]),
            scenario("no-path", ["Start", "Gw", "EndNo"], ["F1", "F3"], ["R2"])]


def graph(*step_ids):
    return {"meta": {"slug": SLUG}, "nodes": [{"id": s, "type": "step"} for s in step_ids]}


def results_file(statuses, resources=None, runner="camunda-process-test", executed_at="2026-10-23T10:00:00Z"):
    """The results file an executed run leaves behind. `statuses` maps scenario id to a status string or an object.
    `resources` maps process file names to their SHA-256; HASH_ME is replaced by the real hash when written."""
    run = {"runner": runner, "executedAt": executed_at, "resources": resources}
    return {"run": {k: v for k, v in run.items() if v is not None}, "results": statuses}


def messages(report, level="errors"):
    return [e["message"] for e in getattr(report, level)]
