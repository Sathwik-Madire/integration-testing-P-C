"""delegate_options.py: classify delegates, ask once per delegate, accept only answers Studio signed."""
from __future__ import annotations

import hashlib
import hmac
import json
from pathlib import Path

import pytest

from mfixtures import run_tool
import delegate_options as d


# ---------------------------------------------------------------- classification
def test_plain_delegate_is_clean():
    klass, why = d.classify("class A { void execute(DelegateExecution e){ e.setVariable(\"x\", e.getVariable(\"y\")); } }")
    assert klass == "clean" and why


@pytest.mark.parametrize("source,expected", [
    ("class A { HistoryService h; }", "needs-redesign"),
    ("class A { ThreadLocal<String> t; }", "needs-redesign"),
    ("class A { @Transactional void run(){} }", "needs-redesign"),
    ("class A { private Expression field; }", "needs-refactor"),
    ("class A { void x(){ ObjectValue v = null; } }", "needs-refactor"),
])
def test_engine_dependence_is_flagged(source, expected):
    assert d.classify(source)[0] == expected


def test_a_word_in_a_comment_is_not_evidence():
    assert d.classify("// uses HistoryService in the old version\nclass A {}")[0] == "clean"


def test_redesign_wins_over_refactor():
    assert d.classify("class A { Expression f; HistoryService h; }")[0] == "needs-redesign"


# ---------------------------------------------------------------- what it talks to
def test_a_real_client_class_is_code_evidence():
    found = d.systems_of("import org.springframework.web.client.RestTemplate;\nclass A { RestTemplate r; }")
    assert found[0]["system"] == "REST API call" and found[0]["evidence"] == "code"


def test_a_variable_called_email_is_not_a_mail_integration():
    found = d.systems_of('class A { void x(ExternalTask t){ String email = t.getVariable("applicantEmail"); } }')
    assert [s["evidence"] for s in found] == ["comment or name only"]


def test_recommendation_follows_the_evidence():
    clean_http = [{"system": "REST API call", "evidence": "code"}]
    assert d.recommend("clean", clean_http, ["java-delegate"])[0] == "connector"
    assert d.recommend("needs-refactor", clean_http, ["java-delegate"])[0] == "worker"
    assert d.recommend("needs-redesign", clean_http, ["java-delegate"])[0] == "worker"
    weak = [{"system": "email notification", "evidence": "comment or name only"}]
    assert d.recommend("clean", weak, ["java-delegate"])[0] == "worker"
    assert d.recommend("clean", [], ["execution-listener"])[0] == "worker"


# ---------------------------------------------------------------- the whole flow on the real sample
def _signed(slug_dir: Path, key: bytes, choices: dict) -> None:
    body = {"schemaVersion": 1, "required": True, "choices": choices}
    sig = hmac.new(key, d.gc.canonical(body).encode("ascii"), hashlib.sha256).hexdigest()
    path = slug_dir / "requirements" / f"{slug_dir.name}-connector-choices.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({**body, "signature": sig}), encoding="utf-8")


@pytest.fixture
def studio(tmp_path, monkeypatch):
    folder = tmp_path / "studio"
    folder.mkdir()
    key = b"k" * 32
    (folder / "choice-key").write_text(key.hex(), encoding="utf-8")
    monkeypatch.setenv("STUDIO_SETTINGS_FILE", str(folder / "settings.json"))
    return key


def test_analyze_asks_only_about_delegates_and_handlers(workspace, studio):
    done = run_tool("delegate_options.py", "--project", str(workspace), "analyze")
    assert done.returncode == 0, done.stdout + done.stderr
    out = json.loads((workspace / "migration" / f"{workspace.name}-delegate-analysis.json").read_text(encoding="utf-8"))
    asked = {x["simpleName"] for x in out["delegates"] if x["choiceRequired"]}
    assert asked == {"CreditScoreDelegate", "NotifyApplicantDelegate", "FraudCheckHandler"}
    listeners = [x for x in out["delegates"] if not x["choiceRequired"]]
    assert len(listeners) == 2 and all(x["recommended"] == "worker" for x in listeners)


def test_the_gate_waits_for_the_person_then_opens(workspace, studio):
    run_tool("delegate_options.py", "--project", str(workspace), "analyze")
    waiting = run_tool("delegate_options.py", "--project", str(workspace), "pending")
    assert waiting.returncode == 3 and "AWAITING-CHOICE" in waiting.stdout

    ids = [f"java:com.acme.loan.delegate.CreditScoreDelegate", "java:com.acme.loan.delegate.NotifyApplicantDelegate", "java:com.acme.loan.external.FraudCheckHandler"]
    only_two = {i: {"decision": "worker", "chosenAt": "now"} for i in ids[:2]}
    _signed(workspace, studio, only_two)
    assert run_tool("delegate_options.py", "--project", str(workspace), "pending").returncode == 3

    all_three = {**only_two, ids[2]: {"decision": "user", "source": "builtin", "templateId": "io.camunda.connectors.HttpJson.v2", "templateVersion": 12, "chosenAt": "now"}}
    _signed(workspace, studio, all_three)
    assert run_tool("delegate_options.py", "--project", str(workspace), "pending").returncode == 0

    applied = run_tool("delegate_options.py", "--project", str(workspace), "apply")
    assert applied.returncode == 0, applied.stdout + applied.stderr
    bindings = json.loads((workspace / "migration" / f"{workspace.name}-migration-bindings.json").read_text(encoding="utf-8"))
    by = {r["c7Class"].rsplit(".", 1)[-1]: r for r in bindings["delegateDecisions"]}
    assert by["FraudCheckHandler"]["decision"] == "connector" and by["FraudCheckHandler"]["templateId"] == "io.camunda.connectors.HttpJson.v2"
    assert by["CreditScoreDelegate"]["decision"] == "worker" and by["AuditExecutionListener"]["decidedBy"] == "rule"


def test_an_agent_written_choices_file_is_refused(workspace, studio):
    run_tool("delegate_options.py", "--project", str(workspace), "analyze")
    _signed(workspace, b"x" * 32, {"java:com.acme.loan.delegate.CreditScoreDelegate": {"decision": "worker", "chosenAt": "now"}})
    forged = run_tool("delegate_options.py", "--project", str(workspace), "pending")
    assert forged.returncode == 1 and "not written by Studio" in forged.stderr


def test_chat_answers_open_the_gate_when_there_is_no_studio(workspace, studio):
    run_tool("delegate_options.py", "--project", str(workspace), "analyze")
    names = ["com.acme.loan.delegate.CreditScoreDelegate", "com.acme.loan.delegate.NotifyApplicantDelegate", "com.acme.loan.external.FraudCheckHandler"]
    for n in names[:2]:
        done = run_tool("delegate_options.py", "--project", str(workspace), "record", "--class", n, "--decision", "worker", "--note", "keep it as a worker")
        assert done.returncode == 0, done.stdout + done.stderr
    assert run_tool("delegate_options.py", "--project", str(workspace), "pending").returncode == 3
    run_tool("delegate_options.py", "--project", str(workspace), "record", "--class", names[2], "--decision", "adapter", "--note", "bridge it for now")
    assert run_tool("delegate_options.py", "--project", str(workspace), "pending").returncode == 0
    assert run_tool("delegate_options.py", "--project", str(workspace), "apply").returncode == 0
    bindings = json.loads((workspace / "migration" / f"{workspace.name}-migration-bindings.json").read_text(encoding="utf-8"))
    by = {r["c7Class"].rsplit(".", 1)[-1]: r for r in bindings["delegateDecisions"]}
    assert by["FraudCheckHandler"]["decision"] == "adapter" and by["FraudCheckHandler"]["decidedBy"] == "person-chat"
    assert by["CreditScoreDelegate"]["note"] == "keep it as a worker"


def test_record_refuses_a_decision_without_the_persons_words(workspace, studio):
    run_tool("delegate_options.py", "--project", str(workspace), "analyze")
    bad = run_tool("delegate_options.py", "--project", str(workspace), "record", "--class", "com.acme.loan.delegate.CreditScoreDelegate", "--decision", "worker")
    assert bad.returncode == 1 and "own words" in bad.stderr or "--note" in bad.stderr
    unknown = run_tool("delegate_options.py", "--project", str(workspace), "record", "--class", "com.acme.Nope", "--decision", "worker", "--note", "x")
    assert unknown.returncode == 1
    no_template = run_tool("delegate_options.py", "--project", str(workspace), "record", "--class", "com.acme.loan.external.FraudCheckHandler", "--decision", "connector", "--note", "x")
    assert no_template.returncode == 1 and "--template-id" in no_template.stderr


def test_missing_analysis_is_an_error(workspace, studio):
    assert run_tool("delegate_options.py", "--project", str(workspace), "pending").returncode == 1


def test_connector_dispositions_use_only_known_template_ids_and_never_stay_silent():
    from c7c8.connect import connector_disposition as cd
    assert cd("http-connector") == {"connectorId": "http-connector", "kind": "http", "templateId": "io.camunda:http-json:1", "needsDecision": False, "why": cd("http-connector")["why"]}
    assert cd("soap-http-connector")["templateId"] is None and cd("soap-http-connector")["needsDecision"]
    assert cd("mail-send")["needsDecision"] and cd("mail-send")["templateId"] == "io.camunda.connectors.email.v1"
    assert cd("something-new")["kind"] == "unknown" and cd("something-new")["needsDecision"]


# ---------------------------------------------------------------- Camunda 7 connector tasks are asked like delegates
def _with_connector_tasks(workspace):
    """Adds two connector tasks (SOAP, which needs a person; REST, which does not) to the inventory the tool reads."""
    from c7c8.connect import connector_disposition as cd
    inv_path = workspace / "migration" / f"{workspace.name}-inventory.json"
    candidates = [p for p in (workspace / "migration").glob("*inventory*.json")] or [inv_path]
    path = candidates[0]
    inv = json.loads(path.read_text(encoding="utf-8"))
    inv["nodes"] += [
        {"id": "el:P/Soap", "type": "element", "elementId": "Soap", "name": "Look up address", "connector": cd("soap-http-connector")},
        {"id": "el:P/Rest", "type": "element", "elementId": "Rest", "name": "Ping", "connector": cd("http-connector")},
    ]
    path.write_text(json.dumps(inv), encoding="utf-8")


def _record_delegates_in_chat(workspace):
    for n in ["com.acme.loan.delegate.CreditScoreDelegate", "com.acme.loan.delegate.NotifyApplicantDelegate", "com.acme.loan.external.FraudCheckHandler"]:
        done = run_tool("delegate_options.py", "--project", str(workspace), "record", "--class", n, "--decision", "worker", "--note", "keep it")
        assert done.returncode == 0, done.stdout + done.stderr


def test_a_connector_task_that_needs_a_person_holds_the_gate_until_answered(workspace, studio):
    _with_connector_tasks(workspace)
    run_tool("delegate_options.py", "--project", str(workspace), "analyze")
    out = json.loads((workspace / "migration" / f"{workspace.name}-delegate-analysis.json").read_text(encoding="utf-8"))
    soap = next(t for t in out["connectorTasks"] if t["nodeId"] == "el:P/Soap")
    assert soap["question"]["recommended"] == "worker" and "Look up address" in soap["question"]["summary"]
    assert [o["id"] for o in soap["question"]["options"]][0] == "worker"
    _record_delegates_in_chat(workspace)
    waiting = run_tool("delegate_options.py", "--project", str(workspace), "pending")
    assert waiting.returncode == 3 and "el:P/Soap" in waiting.stdout and "el:P/Rest" not in waiting.stdout
    # signed Studio answer keyed by the task's node id opens the gate
    _signed(workspace, studio, {"el:P/Soap": {"decision": "worker", "chosenAt": "now"}})
    assert run_tool("delegate_options.py", "--project", str(workspace), "pending").returncode == 0
    assert run_tool("delegate_options.py", "--project", str(workspace), "apply").returncode == 0
    bindings = json.loads((workspace / "migration" / f"{workspace.name}-migration-bindings.json").read_text(encoding="utf-8"))
    row = next(r for r in bindings["delegateDecisions"] if r["c7Class"] == "el:P/Soap")
    assert row["kind"] == "connector-task" and row["decision"] == "worker" and row["decidedBy"] == "person"


def test_a_connector_task_can_be_answered_in_the_chat_but_not_with_the_adapter(workspace, studio):
    _with_connector_tasks(workspace)
    run_tool("delegate_options.py", "--project", str(workspace), "analyze")
    _record_delegates_in_chat(workspace)
    bad = run_tool("delegate_options.py", "--project", str(workspace), "record", "--class", "el:P/Soap", "--decision", "adapter", "--note", "x")
    assert bad.returncode == 1
    ok = run_tool("delegate_options.py", "--project", str(workspace), "record", "--class", "el:P/Soap", "--decision", "custom", "--note", "build one")
    assert ok.returncode == 0, ok.stdout + ok.stderr
    assert run_tool("delegate_options.py", "--project", str(workspace), "pending").returncode == 0


def test_conversion_honours_the_recorded_connector_decision():
    from lxml import etree
    from c7c8.bpmn_convert import Converter
    from c7c8.connect import connector_disposition as cd
    xml = ('<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn">'
           '<bpmn:process id="P" isExecutable="true"><bpmn:serviceTask id="Soap"><bpmn:extensionElements><camunda:connector>'
           '<camunda:connectorId>soap-http-connector</camunda:connectorId></camunda:connector></bpmn:extensionElements></bpmn:serviceTask>'
           '</bpmn:process></bpmn:definitions>').encode()
    assert cd("soap-http-connector")["needsDecision"]
    open_ = Converter(etree.ElementTree(etree.fromstring(xml)), "8.8", "p.bpmn").run()
    assert [f["severity"] for f in open_.findings if f["category"] == "connector"] == ["TASK"]
    done = Converter(etree.ElementTree(etree.fromstring(xml)), "8.8", "p.bpmn", {"el:P/Soap": {"decision": "worker"}}).run()
    found = [f for f in done.findings if f["category"] == "connector"]
    assert [f["severity"] for f in found] == ["REVIEW"] and found[0]["autoFix"] and "worker" in found[0]["message"]
