"""graph_check [3c]: a connector the person chose is used exactly as chosen in the BPMN, an unchosen Mail or Connect connector is refused,
and the Modeler template and the mail settings are required. Needs no real project."""
import json
from pathlib import Path

import pytest

import test_c7_connectors as base
from c7fixtures import cp

import graph_common as gc  # noqa: E402

NS = ('xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" '
      'xmlns:modeler="http://camunda.org/schema/modeler/1.0"')
def connector(cid):
    return f'<bpmn:extensionElements><camunda:connector><camunda:connectorId>{cid}</camunda:connectorId></camunda:connector></bpmn:extensionElements>'


MAIL = connector(cp.MAIL_SEND_ID)
TEMPLATE = 'modeler:template="orkest.c7.mail-send" modeler:templateVersion="1"'
DELEGATE = 'camunda:delegateExpression="${sendDelegate}"'


def project(tmp_path, attrs, inner="", env=("MAIL_HOST",), tag="sendTask"):
    root = tmp_path / "demo"
    folder = root / "backend" / "src" / "main" / "resources" / "processes"
    folder.mkdir(parents=True)
    (folder / "p.bpmn").write_text(
        f'<?xml version="1.0"?><bpmn:definitions {NS} id="d"><bpmn:process id="p" isExecutable="true">'
        f'<bpmn:{tag} id="t" name="Send notice" {attrs}>{inner}</bpmn:{tag}></bpmn:process></bpmn:definitions>', encoding="utf-8")
    (root / "requirements").mkdir()
    (root / "requirements" / "demo-required-env.json").write_text(
        json.dumps({"variables": [{"name": n, "purpose": "mail server", "neededFor": "mail", "optional": False} for n in env]}), encoding="utf-8")
    return root


def run3c(tmp_path, root, option, decision):
    path, key, graph = base.signed(tmp_path, {"C1": base.pick(option)})
    report = gc.Report("demo")
    bindings = {"workerBindings": [base.worker(decision, bpmnElementId="t")]}
    base.gcheck.check_3c(bindings, graph, path, cp.Backend(root), root, report, key_file=key)
    return base.errors_of(report)


def test_the_chosen_mail_connector_in_the_model_passes(tmp_path):
    assert run3c(tmp_path, project(tmp_path, TEMPLATE, MAIL), "c7-mail", "mail") == []


def test_mail_send_on_a_service_task_is_refused_in_plain_words(tmp_path):
    errs = run3c(tmp_path, project(tmp_path, TEMPLATE, MAIL, tag="serviceTask"), "c7-mail", "mail")
    assert any("sends mail as a service task" in e and "must be a send task (bpmn:sendTask)" in e for e in errs)


def test_mail_send_on_a_send_task_passes_check_2_and_3c(tmp_path):
    root = project(tmp_path, TEMPLATE, MAIL)
    assert run3c(tmp_path, root, "c7-mail", "mail") == []
    found = cp.Backend(root).element_index()["t"][1]
    assert cp.element_kind(found) == "sendTask" and cp.implementation(found) == ("mail", cp.MAIL_SEND_ID)


def test_mail_poll_on_a_service_task_passes(tmp_path):
    poll = next(i for i in cp.MAIL_IDS if i != cp.MAIL_SEND_ID)
    tpl = f'modeler:template="orkest.c7.{poll}" modeler:templateVersion="1"'
    assert run3c(tmp_path, project(tmp_path, tpl, connector(poll), tag="serviceTask"), "c7-mail", "mail") == []


@pytest.mark.parametrize("option", ["c7-http-connect", "c7-soap-connect"])
def test_a_connect_connector_on_a_service_task_passes(tmp_path, option):
    cid = {"c7-http-connect": cp.CONNECT_IDS[0], "c7-soap-connect": cp.CONNECT_IDS[1]}[option]
    tpl = next(f'modeler:template="{t["id"]}" modeler:templateVersion="1"' for t in base.gcheck._templates_by_option()[option] if t["connectorId"] == cid)
    assert run3c(tmp_path, project(tmp_path, tpl, connector(cid), tag="serviceTask"), option, "connect") == []


def test_a_delegate_where_mail_was_chosen_is_refused_in_plain_words(tmp_path):
    errs = run3c(tmp_path, project(tmp_path, DELEGATE), "c7-mail", "mail")
    assert any("must use the Mail connector (community extension) you chose (C1), but it uses a delegate" in e for e in errs)


def test_a_mail_task_without_its_modeler_template_is_refused(tmp_path):
    errs = run3c(tmp_path, project(tmp_path, "", MAIL), "c7-mail", "mail")
    assert any("does not carry its Camunda Modeler template orkest.c7.mail-send" in e for e in errs)


def test_mail_nobody_chose_is_refused(tmp_path):
    errs = run3c(tmp_path, project(tmp_path, TEMPLATE, MAIL), "delegate", "delegate")
    assert any("uses the Mail connector" in e and "nobody chose it" in e for e in errs)


def test_a_delegate_chosen_and_used_passes(tmp_path):
    assert run3c(tmp_path, project(tmp_path, DELEGATE), "delegate", "delegate") == []


def test_mail_needs_its_settings_declared_by_name(tmp_path):
    errs = run3c(tmp_path, project(tmp_path, TEMPLATE, MAIL, env=("DB_URL",)), "c7-mail", "mail")
    assert any("declares no mail setting" in e and "MAIL_" in e for e in errs)


@pytest.mark.parametrize("option", ["c7-http-connect", "c7-soap-connect"])
def test_each_connect_option_needs_its_own_connector_id(tmp_path, option):
    errs = run3c(tmp_path, project(tmp_path, "", MAIL), option, "connect")
    assert errs and any("must use" in e for e in errs)


def test_a_project_without_connectors_says_so_and_has_no_error(tmp_path, capsys):
    root = project(tmp_path, DELEGATE, tag="serviceTask")
    report = gc.Report("demo")
    graph = tmp_path / "none-graph.json"
    base.gcheck.check_3b({"workerBindings": []}, graph, None, None, report)
    base.gcheck.check_3c({"workerBindings": []}, graph, None, cp.Backend(root), root, report)
    out = capsys.readouterr().out
    assert base.errors_of(report) == []
    assert "no connector step that needed a choice, so there is nothing to check" in out
    assert "The model has no connector steps, so there is nothing to check" in out
    assert "no choice was recorded" not in out
