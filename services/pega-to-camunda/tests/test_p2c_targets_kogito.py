"""The Kogito target on a small synthetic case model (pure Python: no Maven, no Java)."""

import json
import xml.etree.ElementTree as ET
from collections import Counter

import pytest

import dmn_fixtures
import dmn_helper
from migration.targets import kogito

BPMN = "{http://www.omg.org/spec/BPMN/20100524/MODEL}"
DI = "{http://www.omg.org/spec/BPMN/20100524/DI}"
DROOLS = "{http://www.jboss.org/drools}"
PACKAGE = "com/migrated/synthbank"


def _field(key, kind="text", readonly=False, options=(), columns=()):
    return {"key": key, "label": f'{key} "label"', "type": kind, "readonly": readonly, "required": False,
            "options": [{"value": o, "label": o} for o in options], "columns": list(columns), "pega_component": None}


def _cmp(name, value, op="=="):
    return {"tree": ["cmp", op, name, value, False], "source": f'{name} {op} "{value}"'}


def _task(node_id, name, form, assignment, value=None, **extra):
    node = {"id": node_id, "name": name, "type": "user_task", "assignment": {"type": assignment, "value": value}, "form": form,
            "status": None, "sla": None, "outcome_variable": None, "actions": [{"id": "Submit", "label": name, "form": form}]}
    return {**node, **extra}


def _flow(flow_id, nodes, edges):
    ends = [{"id": "start", "name": "Start", "type": "start"}, {"id": "end", "name": "End", "type": "end"}]
    return {"id": flow_id, "name": flow_id, "label": flow_id, "nodes": ends + nodes,
            "edges": [{"id": f"e{i}", "from": e[0], "to": e[1], "condition": e[2] if len(e) > 2 else None,
                       "default": e[3] if len(e) > 3 else False} for i, e in enumerate(edges, 1)]}


def _single(flow_id, node):
    return _flow(flow_id, [node], [("start", node["id"]), (node["id"], "end")])


def _stage(stage_id, name, following, groups, **extra):
    stage = {"id": stage_id, "name": name, "kind": "primary", "terminal": False, "entry_status": None, "resolution_status": None,
             "next": following, "groups": [[{"flow": f, "label": f, "condition": c} for f, c in g] for g in groups], "sla": None}
    return {**stage, **extra}


def _sla(name, scope, goal=None, deadline=None, passed=None):
    return {"name": name, "scope": scope, "goal": goal, "deadline": deadline, "passed_deadline": passed}


def synthetic_model() -> dict:
    """Every node type and the awkward cases: reserved and clashing names, quotes, parallel flows, subflows, loops, jumps and SLAs."""
    forms = [
        {"id": "form_intake", "title": "Intake", "synthesized": False, "fields": [
            _field("id"), _field("class"), _field("Description", "textarea"), _field("email", "email"), _field("Email"),
            _field("Amount", "number"), _field("agreed", "checkbox"), _field("mode", "radio", options=["again", 'say "stop"']),
            _field("items", "table", readonly=True, columns=[_field("name", readonly=True)]), _field("note", "static"),
            _field("chosen", "text")]},
        {"id": "form_check", "title": "Check", "synthesized": False, "fields": [_field("comment", "textarea")]},
        {"id": "form_route", "title": "Route", "synthesized": False, "fields": [
            _field("route", "radio", options=["next", "back", "sub", "stay"])]},
        {"id": "form_other", "title": "Other", "synthesized": False, "fields": [_field("reason")]},
        {"id": "form_decide", "title": "Decide", "synthesized": False, "fields": [
            _field("decision", "radio", options=["approve", "reject"])]},
    ]
    intake = _single("flow_intake", _task("t1", "Collect", "form_intake", "case_creator", status='New "intake"'))
    vip = _single("flow_vip", _task("t1", "Check", "form_check", "property", "chosen", sla=_sla("Check SLA", "assignment", "PT1S", "PT2S", "PT1S")))
    routed = _single("flow_routed", _task("t1", "Check", "form_check", "custom_router", "ToSkill"))
    review = _flow("flow_review", [
        _task("t1", "Route", "form_route", "work_queue", "Reviewers@bank", outcome_variable="route",
              actions=[{"id": "next", "label": "Next", "form": "form_route"}, {"id": "back", "label": "Back", "form": "form_other"}]),
        {"id": "g1", "name": 'Which "way"?', "type": "gateway"},
        {"id": "back", "name": "Back", "type": "jump", "target": "PREVIOUS"},
        {"id": "skip", "name": "Skip", "type": "jump", "target": "NEXT"},
        {"id": "sub", "name": "Sub", "type": "subflow", "flow": "flow_sub"},
        {"id": "after", "name": "After sub", "type": "set_status", "status": 'Sub "done"'},
    ], [("start", "t1"), ("t1", "g1"), ("g1", "back", _cmp("route", "back")), ("g1", "skip", _cmp("route", "next")),
        ("g1", "sub", _cmp("route", "sub")), ("g1", "end", _cmp("route", "stay")), ("g1", "end", None, True),
        ("back", "end"), ("skip", "end"), ("sub", "after"), ("after", "end")])
    sub = _flow("flow_sub", [
        _task("t1", "Sub decide", "form_decide", "user", "boss@bank", outcome_variable="decision"),
        {"id": "g1", "name": "OK?", "type": "gateway"},
        {"id": "reject", "name": "To rejected", "type": "jump", "target": "ALT1"},
        {"id": "orphan", "name": "Unreachable", "type": "service_task", "job_type": "never-run", "pega_name": "Never"},
    ], [("start", "t1"), ("t1", "g1"), ("g1", "reject", _cmp("decision", "reject")), ("g1", "end", None, True), ("reject", "end"),
        ("orphan", "end")])
    second = _single("flow_second", _task("t1", "Second group", "form_check", "current_user", "ToCurrentOperator"))
    close = _flow("flow_close", [
        _task("t1", "Close", "form_intake", "current_user", "ToCurrentOperator"),
        {"id": "mail", "name": "Send mail", "type": "service_task", "job_type": "send-mail", "pega_name": "SendMail"},
        {"id": "g1", "name": "Again?", "type": "gateway"},
    ], [("start", "t1"), ("t1", "mail"), ("mail", "g1"), ("g1", "t1", {"tree": ["and", [["cmp", "==", "mode", "AGAIN", True],
                                                                                      ["not", ["flag", "rule_vip"]],
                                                                                      ["cmp", ">", "Amount", 0, False],
                                                                                      ["cmp", "!=", "mode", 'say "stop" \\ now', False]]],
                                                            "source": "again"}),
        ("g1", "end", None, True)])
    unused = _single("flow_optional", _task("t1", "Optional", "form_check", "current_user"))
    stages = [
        _stage("PRIM1", 'Intake "stage"', "PRIM2", [[("flow_intake", None)], [("flow_vip", _cmp("Amount", 100, ">")), ("flow_routed", None)]],
               entry_status="Intake", sla=_sla("Intake SLA", "stage", deadline="PT1H")),
        _stage("PRIM2", "Review", "PRIM3", [[("flow_review", None)], [("flow_second", None)]]),
        _stage("PRIM3", "Close", "END", [[("flow_close", None)]], terminal=True, resolution_status="Resolved-Completed"),
        _stage("ALT1", "Rejected", "END", [], kind="alternate", terminal=True, resolution_status="Resolved-Rejected"),
    ]
    variables = [{"name": n, "type": t, "label": n, "default": {"boolean": False, "number": 0, "list": []}.get(t, "")} for n, t in (
        ("caseStatus", "string"), ("caseCreator", "string"), ("currentStage", "string"), ("previousStage", "string"),
        ("nextStage", "string"), ("stageJump", "boolean"), ("id", "string"), ("class", "string"), ("Description", "string"),
        ("email", "string"), ("Email", "string"), ("Amount", "number"), ("agreed", "boolean"), ("mode", "string"), ("items", "list"),
        ("comment", "string"), ("route", "string"), ("reason", "string"), ("decision", "string"), ("rule_vip", "boolean"))]
    case = {"key": "Loan", "class_name": "Loan", "process_id": "case_Loan", "name": 'Loan "case"', "pega_class": "SY-Work-Loan",
            "initial_stage": "PRIM1", "stages": stages, "flows": [intake, vip, routed, review, sub, second, close, unused],
            "variables": variables, "work_queues": ["Reviewers@bank"], "users": ["boss@bank"],
            "sla": _sla("Loan SLA", "case", "PT1S", "PT3S"), "statuses": [], "optional_flows": ["flow_optional"]}
    # One table Kogito can compile, and one the converter flags for review (a row that calls another table).
    decisions = [dmn_helper.decision("SY_Risk", "Risk", dmn_helper.amount_table()),
                 dmn_helper.decision("SY_Broken", "Broken", dmn_fixtures.table_call())]
    return {
        "application": {"name": "SynthBank", "slug": "synthbank", "java_package": "com.migrated.synthbank", "pega_version": None},
        "cases": [case], "forms": forms,
        "services": [{"job_type": "send-mail", "kind": "activity", "pega_name": "SendMail", "todo": ['Property-Set */ \\u000a "x"', "two\nlines"]}],
        "decisions": decisions, "connectors": [{"name": "Get-Rate", "type": "rest", "url": "http://example.invalid/\\u"}],
        "notifications": [{"name": "Welcome", "kind": "notification"}, {"name": "WELCOME", "kind": "correspondence"}],
        "data_types": [{"name": "Loan", "class_name": "SY-Work-Loan", "fields": [
            {"name": "class", "type": "Text", "label": None}, {"name": "notify", "type": "TrueFalse", "label": None},
            {"name": "Name", "type": "Text", "label": None}, {"name": "name", "type": "Decimal", "label": None}]}],
        "mapping": [],
    }


@pytest.fixture(scope="module")
def project(tmp_path_factory):
    root = tmp_path_factory.mktemp("kogito")
    kogito.generate(synthetic_model(), root, "kogito")
    return root


@pytest.fixture(scope="module")
def process(project):
    return ET.parse(project / f"src/main/resources/{PACKAGE}/case_Loan.bpmn2").getroot().find(f"{BPMN}process")


def _containers(process):
    yield process
    yield from process.iter(f"{BPMN}subProcess")


def _by_name(process, tag, name):
    return [e for e in process.iter(f"{BPMN}{tag}") if e.get("name") == name]


def _scripts(element):
    return "\n".join(s.text for s in element.iter(f"{BPMN}script"))


def _literal_inputs(task):
    ids = {d.get("id"): d.get("name") for d in task.find(f"{BPMN}ioSpecification").findall(f"{BPMN}dataInput")}
    return {ids[a.findtext(f"{BPMN}targetRef")]: a.findtext(f"{BPMN}assignment/{BPMN}from")
            for a in task.findall(f"{BPMN}dataInputAssociation") if a.find(f"{BPMN}assignment") is not None}


def test_process_is_executable_and_element_ids_are_unique(project, process):
    assert process.get("isExecutable") == "true" and process.get("id") == "case_Loan"
    assert process.get(f"{DROOLS}packageName") == "com.migrated.synthbank"
    tree = ET.parse(project / f"src/main/resources/{PACKAGE}/case_Loan.bpmn2").getroot()
    ids = Counter(e.get("id") for e in tree.iter() if e.get("id"))
    assert [i for i, n in ids.items() if n > 1] == []
    text = (project / f"src/main/resources/{PACKAGE}/case_Loan.bpmn2").read_text(encoding="utf-8")
    assert 'xsi:type="bpmn2:tFormalExpression"' in text and "xmlns:bpmn2=" in text and "xmlns:xsi=" in text


def test_graph_is_valid_for_the_jbpm_validator(process):
    for container in _containers(process):
        nodes = {e.get("id"): e for e in container if e.tag != f"{BPMN}sequenceFlow" and e.find(f"{BPMN}incoming") is not None
                 or e.tag.endswith(("Event", "Task", "Gateway", "subProcess"))}
        flows = container.findall(f"{BPMN}sequenceFlow")
        assert all(f.get("sourceRef") in nodes and f.get("targetRef") in nodes for f in flows)
        incoming, outgoing = Counter(f.get("targetRef") for f in flows), Counter(f.get("sourceRef") for f in flows)
        assert len([n for n in nodes.values() if n.tag == f"{BPMN}startEvent"]) == 1
        for node_id, node in nodes.items():
            tag = node.tag.removeprefix(BPMN)
            if tag.endswith("Gateway"):
                assert (incoming[node_id] > 1) != (outgoing[node_id] > 1), (node.get("name"), incoming[node_id], outgoing[node_id])
                assert incoming[node_id] and outgoing[node_id]
                if tag == "exclusiveGateway" and outgoing[node_id] > 1:
                    for flow in (f for f in flows if f.get("sourceRef") == node_id):
                        assert (flow.find(f"{BPMN}conditionExpression") is None) == (flow.get("id") == node.get("default"))
            else:
                assert incoming[node_id] == (0 if tag in ("startEvent", "boundaryEvent") else 1), (tag, node.get("name"))
                assert outgoing[node_id] == (0 if tag == "endEvent" else 1), (tag, node.get("name"))


def test_every_element_has_diagram_geometry(project, process):
    tree = ET.parse(project / f"src/main/resources/{PACKAGE}/case_Loan.bpmn2").getroot()
    drawn = {e.get("bpmnElement") for tag in ("BPMNShape", "BPMNEdge") for e in tree.iter(f"{DI}{tag}")}
    elements = {e.get("id") for c in _containers(process) for e in c
                if e.tag.endswith(("Event", "Task", "Gateway", "subProcess", "sequenceFlow"))}
    assert elements and elements <= drawn


def test_stages_are_subprocesses_behind_one_router(process):
    lifecycle = _by_name(process, "subProcess", "Case lifecycle")[0]  # the case has an SLA, so the router sits inside it
    stages = [e.get("name") for e in lifecycle.findall(f"{BPMN}subProcess")]
    assert stages == ["Intake 'stage'", "Review", "Close", "Rejected"]
    routers = _by_name(process, "exclusiveGateway", "Stage router")
    assert len(routers) == 1
    conditions = [c.text for f in lifecycle.findall(f"{BPMN}sequenceFlow") if f.get("sourceRef") == routers[0].get("id")
                  for c in f.findall(f"{BPMN}conditionExpression")]
    assert conditions[0] == 'return "PRIM1".equals(kcontext.getVariable("nextStage"));' and len(conditions) == 4
    enter = _scripts(_by_name(process, "scriptTask", "Enter Review")[0])
    assert enter.index('"previousStage", kcontext.getVariable("currentStage")') < enter.index('"currentStage", "PRIM2"')
    assert '"nextStage", "PRIM3"' in enter and '"stageJump", Boolean.FALSE' in enter
    assert 'Resolved-Completed' in _scripts(_by_name(process, "scriptTask", "Leave Close")[0])
    assert not _by_name(process, "scriptTask", "Leave Review")


def test_jumps_subflows_and_skipping_the_rest_of_a_stage(process):
    assert 'kcontext.getVariable("previousStage")' in _scripts(_by_name(process, "scriptTask", "Back")[0])
    assert _scripts(_by_name(process, "scriptTask", "Skip")[0]) == 'kcontext.setVariable("stageJump", Boolean.TRUE);'
    assert '"nextStage", "ALT1"' in _scripts(_by_name(process, "scriptTask", "To rejected")[0])
    review = _by_name(process, "subProcess", "Review")[0]
    flow = review.find(f"{BPMN}subProcess[@name='flow_review']")
    assert flow.find(f"{BPMN}subProcess[@name='Sub']") is not None
    assert len(_by_name(flow, "exclusiveGateway", "Jumped?")) == 1  # after the subflow
    assert len([g for g in review.findall(f"{BPMN}exclusiveGateway") if g.get("name") == "Jumped?"]) == 1  # between the groups
    assert not _by_name(process, "scriptTask", "Unreachable")


def test_parallel_groups_and_process_conditions(process):
    intake = _by_name(process, "subProcess", "Intake 'stage'")[0]
    assert [g.get("gatewayDirection") for g in intake.findall(f"{BPMN}parallelGateway")] == ["Diverging", "Converging"]
    assert any("CaseSupport.num(kcontext.getVariable(\"Amount\")) > 100" in c.text
               for c in intake.iter(f"{BPMN}conditionExpression"))


def test_conditions_keep_their_order(process):
    gate = _by_name(process, "exclusiveGateway", "Which 'way'?")[0]
    flows = [f for f in process.iter(f"{BPMN}sequenceFlow") if f.get("sourceRef") == gate.get("id")]
    assert [f.get(f"{DROOLS}priority") for f in flows if f.get("id") != gate.get("default")] == ["1", "2", "3", "4"]
    assert any('!("' not in c.text and '"back".equals' in c.text for c in flows[0].iter(f"{BPMN}conditionExpression"))


def test_user_tasks_assignments_and_data(process):
    owners = {}
    for task in process.iter(f"{BPMN}userTask"):
        literals = _literal_inputs(task)
        owners[literals["TaskName"]] = {k: v for k, v in literals.items() if k in ("ActorId", "GroupId")}
    assert owners["Collect"] == {"ActorId": "#{caseCreator}"}
    assert owners["Check"] == {"ActorId": "#{chosen}"} and owners["Check2"] == {"GroupId": "unrouted"}
    assert owners["Route"] == {"GroupId": "Reviewers@bank"} and owners["SubDecide"] == {"ActorId": "boss@bank"}
    assert owners["Close"] == {"ActorId": "#{currentUser}"}
    route = _by_name(process, "userTask", "Route")[0]
    spec = route.find(f"{BPMN}ioSpecification")
    outputs = {d.get("name") for d in spec.findall(f"{BPMN}dataOutput")}
    assert outputs == {"route", "reason", "ActorId"}  # fields of every action, and who completed it
    collect = _by_name(process, "userTask", "Collect")[0]
    outputs = {d.get("name") for d in collect.find(f"{BPMN}ioSpecification").findall(f"{BPMN}dataOutput")}
    assert "items" not in outputs and "note" not in outputs and "Amount" in outputs
    assert any(t.text.endswith("CaseSupport.number(Amount);") for t in collect.iter(f"{BPMN}transformation"))
    status = _by_name(process, "scriptTask", "Status: New 'intake'")[0]
    assert 'New \\"intake\\"' in _scripts(status)
    assert any(f.get("sourceRef") == status.get("id") and f.get("targetRef") == collect.get("id")
               for f in process.iter(f"{BPMN}sequenceFlow"))


def test_sla_timers_are_non_interrupting_and_cumulative(process):
    events = {e.get("name"): e for e in process.iter(f"{BPMN}boundaryEvent")}
    assert {e.get("cancelActivity") for e in events.values()} == {"false"}
    durations = {name: e.findtext(f"{BPMN}timerEventDefinition/{BPMN}timeDuration") for name, e in events.items()}
    assert durations == {"Check SLA: goal": "PT1S", "Check SLA: deadline": "PT2S", "Check SLA: passed deadline": "PT3S",
                         "Intake SLA: deadline": "PT3600S", "Loan SLA: goal": "PT1S", "Loan SLA: deadline": "PT3S"}
    assert events["Loan SLA: goal"].get("attachedToRef") == _by_name(process, "subProcess", "Case lifecycle")[0].get("id")


def test_reserved_and_clashing_variable_names_are_renamed_everywhere(project, process):
    renames = kogito.variable_renames(synthetic_model())
    assert renames["id"] == "id_value" and renames["class"] == "class_value" and renames["Description"] == "Description_value"
    assert renames["email"] != renames["Email"]
    assert len({n[:1].upper() + n[1:] for n in renames.values()}) == len(renames)
    declared = {p.get("name") for p in process.findall(f"{BPMN}property")}
    assert {"id_value", "class_value", "chosen", "currentUser", "caseStatus", "stageJump"} <= declared
    assert "id" not in declared and set(renames.values()) <= declared | {"note"}
    form = json.loads((project / "src/main/resources/forms/form_intake.form.json").read_text(encoding="utf-8"))
    assert form["components"][0]["key"] == "id_value"
    assert "`class` is `class_value`" in (project / "README.md").read_text(encoding="utf-8")


def test_variables_are_initialised(project):
    java = (project / f"src/main/java/{PACKAGE}/cases/LoanCase.java").read_text(encoding="utf-8")
    assert 'defaultValue(kcontext, "Amount", Double.valueOf(0.0));' in java
    assert 'defaultValue(kcontext, "items", new java.util.ArrayList<>());' in java
    assert 'setVariable("nextStage", "PRIM1");' in java


def test_service_connector_notification_and_record_stubs(project, process):
    java = project / f"src/main/java/{PACKAGE}"
    service = (java / "services/SendMailService.java").read_text(encoding="utf-8")
    assert "@Unremovable" in service and "// TODO: two lines" in service and "\\u000a" not in service
    call = _scripts(_by_name(process, "scriptTask", "Send mail")[0])
    assert "com.migrated.synthbank.services.SendMailService.class" in call
    assert len(list((java / "notifications").glob("*.java"))) == 2
    assert (java / "connectors/GetRateClient.java").is_file()
    record = (java / "model/Loan.java").read_text(encoding="utf-8")
    assert "String class_value" in record and "Boolean notify_value" in record and "java.math.BigDecimal name2" in record


def test_only_decisions_that_cannot_break_the_build_are_compiled(project):
    compiled = ET.parse(project / "src/main/resources/decisions/SY_Risk.dmn").getroot()
    q = "{https://www.omg.org/spec/DMN/20191111/MODEL/}"
    assert (compiled.get("namespace"), compiled.get("name")) == (kogito.DMN_NAMESPACE, "SY_Risk")
    assert [i.get("name") for i in compiled.findall(f"{q}inputData")] == ["Amount"]
    assert compiled.find(f"{q}decision/{q}variable").get("name") == "Risk"
    assert compiled.find(f"{q}decision/{q}informationRequirement") is not None
    assert (project / "decisions-to-review/SY_Broken.dmn").is_file()
    assert not (project / "src/main/resources/decisions/SY_Broken.dmn").exists()
    assert "Decisions to review" in (project / "README.md").read_text(encoding="utf-8")


def test_project_files_and_generated_test_data(project):
    pom = (project / "pom.xml").read_text(encoding="utf-8")
    assert kogito.KOGITO_VERSION in pom and "<maven.compiler.release>17</maven.compiler.release>" in pom
    assert (project / f"src/test/java/{PACKAGE}/CaseLifecycleTest.java").is_file()
    scenario = json.loads((project / "src/test/resources/lifecycle-scenarios.json").read_text(encoding="utf-8"))["case_Loan"]
    assert scenario["start"] == {"caseCreator": "tester", "chosen": "tester"}
    assert scenario["tasks"]["SubDecide"]["decision"] == ["approve", "reject"]
    assert scenario["stages"]["ALT1"] == {"resolutionStatus": "Resolved-Rejected"}
    assert "flow_optional" in (project / "README.md").read_text(encoding="utf-8")


def test_generation_is_deterministic(project, tmp_path):
    kogito.generate(synthetic_model(), tmp_path, "kogito")
    first = {p.relative_to(project): p.read_bytes() for p in project.rglob("*") if p.is_file()}
    assert first == {p.relative_to(tmp_path): p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}


def test_long_pega_names_give_short_paths(tmp_path):
    model = synthetic_model()
    long = "VeryLongPegaRuleName" * 8
    model["forms"].append({"id": f"form_Loan_{long}", "title": "Long", "synthesized": False, "fields": []})
    model["services"].append({"job_type": long.lower(), "kind": "activity", "pega_name": long, "todo": []})
    model["decisions"] = [{**model["decisions"][0], "id": long, "file": f"{long}.dmn"}]
    kogito.generate(model, tmp_path, "kogito")
    names = [p.name for p in tmp_path.rglob("*") if p.is_file()]
    assert max(map(len, names)) <= kogito.NAME_LIMIT + len("Service.java")
    assert len(list((tmp_path / "src/main/resources/forms").iterdir())) == len(model["forms"])
    decision = next((tmp_path / "src/main/resources/decisions").iterdir())
    assert len(ET.parse(decision).getroot().get("name")) <= 32


def test_case_without_stages_or_sla(tmp_path):
    model = synthetic_model()
    model["cases"][0].update(initial_stage="END", stages=[], sla=None)
    kogito.generate(model, tmp_path, "kogito")
    root = ET.parse(tmp_path / f"src/main/resources/{PACKAGE}/case_Loan.bpmn2").getroot()
    assert not list(root.iter(f"{BPMN}exclusiveGateway")) and not list(root.iter(f"{BPMN}subProcess"))
