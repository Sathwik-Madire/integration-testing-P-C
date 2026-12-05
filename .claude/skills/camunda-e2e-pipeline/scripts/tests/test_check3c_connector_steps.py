"""Check [3c]: a Camunda 8 connector step is drawn as that connector (job type, template icon); no bare service task holds a connector job type."""
import pytest

from camunda_check_support import messages

ICON = "data:image/svg+xml;base64,PHN2Zy8+"


def bpmn(tmp_path, task_attrs="", job_type="io.camunda:http-json:1"):
    type_xml = f'<zeebe:taskDefinition type="{job_type}"/>' if job_type else ""
    xml = ('<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" '
           'xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="D"><bpmn:process id="P" isExecutable="true">'
           f'<bpmn:serviceTask id="Task_Call" {task_attrs}><bpmn:extensionElements>{type_xml}</bpmn:extensionElements></bpmn:serviceTask>'
           '</bpmn:process></bpmn:definitions>')
    path = tmp_path / "p.bpmn"
    path.write_text(xml, encoding="utf-8")
    return [path]


def run(gcheck, files, bindings):
    report = gcheck.Report("demo")
    gcheck.check_3c_connector_steps({"connectorBindings": bindings}, files, report)
    return report


BOUND = [{"connectorNodeId": "C1", "templateId": "io.camunda.connectors.HttpJson.v2", "bpmnElementId": "Task_Call"}]
TEMPLATE = 'zeebe:modelerTemplate="io.camunda.connectors.HttpJson.v2" zeebe:modelerTemplateVersion="1"'


def test_a_connector_with_template_job_type_and_icon_is_clean(gcheck, tmp_path):
    report = run(gcheck, bpmn(tmp_path, f'{TEMPLATE} zeebe:modelerTemplateIcon="{ICON}"'), BOUND)
    assert report.errors == [] and report.warnings == []


def test_a_connector_without_its_icon_is_warned(gcheck, tmp_path):
    report = run(gcheck, bpmn(tmp_path, TEMPLATE), BOUND)
    assert report.errors == [] and any("modelerTemplateIcon" in w["message"] for w in report.warnings)


def test_a_bound_connector_without_a_job_type_is_an_error(gcheck, tmp_path):
    report = run(gcheck, bpmn(tmp_path, TEMPLATE, job_type=""), BOUND)
    assert any("taskDefinition type" in m for m in messages(report))


@pytest.mark.parametrize("job_type", ["io.camunda:http-json:1", "io.camunda.agenticai:aiagent-job-worker:1"])
def test_a_bare_service_task_with_a_connector_job_type_is_an_error(gcheck, tmp_path, job_type):
    report = run(gcheck, bpmn(tmp_path, "", job_type), [])
    assert any("no zeebe:modelerTemplate" in m for m in messages(report))


def test_a_plain_worker_task_is_not_a_connector(gcheck, tmp_path):
    assert run(gcheck, bpmn(tmp_path, "", "orders.reserve-stock"), []).errors == []
