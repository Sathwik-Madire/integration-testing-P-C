"""Camunda 7 connector rules: Camunda Connect and the community mail connector are recognised, the person's signed choices win,
'let the agent decide' stays inside the Camunda 7 options, and nothing from Camunda 8 is accepted. Needs no real project."""
import hashlib
import hmac
import importlib.util
import json
import xml.etree.ElementTree as ET

import pytest

from c7fixtures import C7, cp

import connector_options as co

import graph_common as gc  # noqa: E402

spec = importlib.util.spec_from_file_location("c7_graph_check_under_test", C7 / "graph_check.py")
gcheck = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gcheck)

KEY = "cd" * 32
NS = 'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn"'


def task(inner):
    return ET.fromstring(f'<bpmn:serviceTask {NS} id="t">{inner}</bpmn:serviceTask>')


def connector(cid):
    return task(f"<bpmn:extensionElements><camunda:connector><camunda:connectorId>{cid}</camunda:connectorId></camunda:connector></bpmn:extensionElements>")


@pytest.mark.parametrize("cid,kind", [("http-connector", "connect"), ("soap-http-connector", "connect"), ("mail-send", "mail"), ("mail-poll", "mail"), ("mail-delete", "mail")])
def test_connector_steps_are_recognised(cid, kind):
    assert cp.implementation(connector(cid)) == (kind, cid)


def test_delegate_and_external_task_are_unchanged():
    assert cp.implementation(ET.fromstring(f'<bpmn:serviceTask {NS} id="t" camunda:delegateExpression="${{sendMail}}"/>')) == ("delegate", "sendMail")
    assert cp.implementation(ET.fromstring(f'<bpmn:serviceTask {NS} id="t" camunda:type="external" camunda:topic="x"/>')) == ("external-task", "x")


def test_unknown_connector_ids_do_not_resolve():
    assert gcheck._resolve("connect", "http-connector", None, set(), set()) == ""
    assert "not a Camunda Connect connector id" in gcheck._resolve("connect", "io.camunda:http-json:1", None, set(), set())
    assert gcheck._resolve("mail", "mail-send", None, set(), set()) == ""
    assert "not a mail connector id" in gcheck._resolve("mail", "mail-fax", None, set(), set())


class Be:
    def __init__(self, root):
        self.root = root


def test_pom_must_carry_the_connect_dependencies_when_there_is_a_pom(tmp_path):
    assert gcheck._pom_gap("connect", Be(tmp_path)) == ""  # no pom: nothing to read
    (tmp_path / "pom.xml").write_text("<project><artifactId>camunda-connect-connectors-all</artifactId></project>", encoding="utf-8")
    assert gcheck._pom_gap("connect", Be(tmp_path)) == "camunda-engine-plugin-connect"
    (tmp_path / "pom.xml").write_text("camunda-connect-connectors-all camunda-engine-plugin-connect", encoding="utf-8")
    assert gcheck._pom_gap("connect", Be(tmp_path)) == ""
    assert gcheck._pom_gap("mail", Be(tmp_path)) == "camunda-bpm-mail-core"
    (tmp_path / "pom.xml").write_text("<artifactId>camunda-bpm-mail-core</artifactId>", encoding="utf-8")
    assert gcheck._pom_gap("mail", Be(tmp_path)) == ""
    assert gcheck._pom_gap("delegate", Be(tmp_path)) == ""


def signed(tmp_path, choices, **extra):
    body = {"schemaVersion": 1, "required": True, "choices": choices, **extra}
    sig = hmac.new(bytes.fromhex(KEY), gc.canonical(body).encode("ascii"), hashlib.sha256).hexdigest()
    path = tmp_path / "demo-connector-choices.json"
    path.write_text(json.dumps({**body, "signature": sig}), encoding="utf-8")
    key = tmp_path / "choice-key"
    key.write_text(KEY, encoding="utf-8")
    graph = tmp_path / "demo-req-graph.json"
    graph.write_text(json.dumps({"nodes": [{"id": n, "type": "connector"} for n in ("C1",)]}), encoding="utf-8")
    return path, key, graph


def worker(decision, node="C1", **extra):
    return {"stepNodeId": "R1", "connectorNodeId": node, "decision": decision, "decisionReason": "because", "workerType": "x", "bpmnElementId": "t", **extra}


def errors_of(report):
    return [i["message"] for c in report.checks for i in c["issues"] if i["level"] == "ERROR"]


def run3b(tmp_path, choices, *workers, **extra):
    path, key, graph = signed(tmp_path, choices, **extra)
    report = gc.Report("demo")
    gcheck.check_3b({"workerBindings": list(workers)}, graph, path, key, report)
    return errors_of(report)


def pick(option):
    return {"decision": "user", "source": "engine", "templateId": option, "chosenAt": "2026-11-09T10:00:00.000Z"}


AGENT = {"decision": "agent", "chosenAt": "2026-11-09T10:00:00.000Z"}
MECHANISMS = co.mechanisms("camunda7")


def test_no_choices_file_means_nothing_to_enforce(tmp_path):
    report = gc.Report("demo")
    gcheck.check_3b({"workerBindings": [worker("delegate")]}, tmp_path / "g.json", tmp_path / "missing.json", None, report)
    assert errors_of(report) == []


@pytest.mark.parametrize("option", list(MECHANISMS))
def test_the_persons_pick_is_bound_as_its_mechanism(tmp_path, option):
    kind = MECHANISMS[option]
    assert run3b(tmp_path, {"C1": pick(option)}, worker(kind, chosenBy="user")) == []
    other = "delegate" if kind != "delegate" else "external-task"
    assert any("in Studio, but the binding is" in m for m in run3b(tmp_path, {"C1": pick(option)}, worker(other)))


def test_a_choice_without_a_binding_is_caught(tmp_path):
    assert any("binding is missing" in m for m in run3b(tmp_path, {"C1": pick("delegate")}))


def test_a_step_studio_asked_about_must_have_a_choice(tmp_path):
    assert any("has not chosen" in m for m in run3b(tmp_path, {}, worker("delegate")))


@pytest.mark.parametrize("foreign", ["kogito-bean", "temporal-activity", "orkest.c7.http-connector", "io.camunda.connectors.HttpJson.v2"])
def test_an_id_of_another_engine_is_refused(tmp_path, foreign):
    assert any(f"{foreign!r} is not one of the camunda7 options (delegate, " in m for m in run3b(tmp_path, {"C1": pick(foreign)}, worker("delegate")))


def test_agent_decision_needs_a_reason_and_may_not_claim_the_persons_choice(tmp_path):
    assert run3b(tmp_path, {"C1": AGENT}, worker("delegate", chosenBy="agent")) == []
    assert any("decisionReason must say why" in m for m in run3b(tmp_path, {"C1": AGENT}, worker("delegate", decisionReason=" ")))
    assert any("no such choice by the person" in m for m in run3b(tmp_path, {"C1": AGENT}, worker("delegate", chosenBy="user")))


def test_the_agent_may_not_pick_the_community_mail_connector(tmp_path):
    assert any("agent may not pick the community mail connector" in m for m in run3b(tmp_path, {"C1": AGENT}, worker("mail")))
    assert run3b(tmp_path, {"C1": pick("c7-mail")}, worker("mail", chosenBy="user")) == []


def test_skip_alternative_may_not_be_bound(tmp_path):
    assert any("nothing may be bound" in m for m in run3b(tmp_path, {"C1": {"decision": "skip"}}, worker("delegate")))


def test_a_forged_record_cannot_be_trusted(tmp_path):
    path, key, graph = signed(tmp_path, {"C1": AGENT})
    data = json.loads(path.read_text(encoding="utf-8"))
    data["choices"]["C1"] = pick("delegate")
    path.write_text(json.dumps(data), encoding="utf-8")
    report = gc.Report("demo")
    gcheck.check_3b({"workerBindings": []}, graph, path, key, report)
    assert any("forged" in m for m in errors_of(report))


def test_a_custom_connector_needs_its_provider_registered(tmp_path):
    assert "ConnectorProvider" in gcheck._resolve("connect", "my-erp", Be(tmp_path), set(), set())
    services = tmp_path / "src" / "main" / "resources" / "META-INF" / "services"
    services.mkdir(parents=True)
    (services / "org.camunda.connect.spi.ConnectorProvider").write_text("com.acme.ErpProvider", encoding="utf-8")
    assert gcheck._resolve("connect", "my-erp", Be(tmp_path), set(), set()) == ""


# ------------------------------------------------------------------ choices_pending.py: the Camunda 7 read of the signed record
def load_pending():
    spec2 = importlib.util.spec_from_file_location("c7_choices_pending", C7 / "choices_pending.py")
    mod = importlib.util.module_from_spec(spec2)
    spec2.loader.exec_module(mod)
    return mod


def pending(tmp_path, choices, nodes=("C1", "C2"), tamper=False):
    path, key, graph = signed(tmp_path, choices)
    graph.write_text(json.dumps({"nodes": [{"id": n, "type": "connector"} for n in nodes]}), encoding="utf-8")
    if tamper:
        data = json.loads(path.read_text(encoding="utf-8"))
        data["choices"]["C1"] = pick("delegate")
        path.write_text(json.dumps(data), encoding="utf-8")
    return load_pending().run(graph, key)


def test_choices_pending_waits_for_the_person(tmp_path, capsys):
    assert pending(tmp_path, {"C1": AGENT}) == 1
    assert "AWAITING-CHOICE" in capsys.readouterr().out


def test_choices_pending_reports_what_to_bind(tmp_path, capsys):
    assert pending(tmp_path, {"C1": pick("c7-http-connect"), "C2": AGENT}) == 0
    out = capsys.readouterr().out
    assert "USER C1 c7-http-connect" in out and "AGENT C2" in out


def test_choices_pending_refuses_a_forged_file(tmp_path, capsys):
    assert pending(tmp_path, {"C1": AGENT, "C2": AGENT}, tamper=True) == 1
    assert "CHOICES-INVALID" in capsys.readouterr().out


def test_choices_pending_without_a_file_is_not_a_block(tmp_path, capsys):
    graph = tmp_path / "demo-req-graph.json"
    graph.write_text(json.dumps({"nodes": [{"id": "C1", "type": "connector"}]}), encoding="utf-8")
    assert load_pending().run(graph, None) == 0
    assert "NO-CHOICES" in capsys.readouterr().out


def test_a_malformed_entry_is_an_error_not_skipped(tmp_path):
    assert any("unreadable entry" in m for m in run3b(tmp_path, {"C1": "delegate"}, worker("delegate")))


def test_choices_pending_stops_on_a_foreign_id_and_on_a_malformed_entry(tmp_path, capsys):
    assert pending(tmp_path, {"C1": pick("kogito-bean"), "C2": AGENT}) == 1
    out = capsys.readouterr().out
    assert "CHOICES-INVALID" in out and "kogito-bean" in out and "CHOICES-READ" not in out
    assert pending(tmp_path, {"C1": 5, "C2": AGENT}) == 1
    assert "CHOICES-INVALID" in capsys.readouterr().out
