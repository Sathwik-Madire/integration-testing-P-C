""".claude/skills/camunda-e2e-pipeline/scripts/scenario_run.py: the Stage 2 scenario run against a local Camunda Run, tested against fake REST servers (no runtime needed)."""
import json
import re
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

ROOT = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
import scenario_run as sr  # noqa: E402

BPMN = """<?xml version="1.0"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" id="d">
  <bpmn:process id="p" isExecutable="true">
    <bpmn:startEvent id="start"/>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="enrich"/>
    <bpmn:serviceTask id="enrich" camunda:delegateExpression="${enrichDelegate}"/>
    <bpmn:sequenceFlow id="f2" sourceRef="enrich" targetRef="gw"/>
    <bpmn:exclusiveGateway id="gw"/>
    <bpmn:sequenceFlow id="fBig" sourceRef="gw" targetRef="review"/>
    <bpmn:sequenceFlow id="fSmall" sourceRef="gw" targetRef="endSmall"/>
    <bpmn:userTask id="review"/>
    <bpmn:sequenceFlow id="f4" sourceRef="review" targetRef="endBig"/>
    <bpmn:endEvent id="endBig"/>
    <bpmn:endEvent id="endSmall"/>
  </bpmn:process>
</bpmn:definitions>"""


# ---- asking Studio for the runtime ----

def test_a_camunda8_start_names_the_project_so_studio_can_give_it_the_connector_secrets(monkeypatch):
    import io

    sent = []
    monkeypatch.setattr(sr._OPENER, "open", lambda req, timeout: sent.append(json.loads(req.data)) or io.BytesIO(b"{}"))
    sr.studio_runtime("c8", "start", "8.9", "demo")
    sr.studio_runtime("c7", "start", "7.24.0", "demo")
    assert sent == [{"version": "8.9", "project": "demo"}, {"version": "7.24.0"}]


# ---- pure pieces ----

def test_model_reads_processes_flows_and_ids():
    m = sr.Model({"p.bpmn": BPMN.encode()})
    assert m.pick_process(None) == "p"
    assert set(m.all_flows()) == {"f1", "f2", "fBig", "fSmall", "f4"}
    assert {"start", "enrich", "gw", "review", "endBig", "endSmall", "f1"} <= m.ids


def test_pick_process_needs_a_name_when_there_are_two():
    two = BPMN.replace("</bpmn:definitions>", '<bpmn:process id="q" isExecutable="true"/></bpmn:definitions>')
    m = sr.Model({"p.bpmn": two.encode()})
    with pytest.raises(sr.RunError, match="name the one to start"):
        m.pick_process(None)
    assert m.pick_process("q") == "q"


def test_flows_are_inferred_from_executed_elements():
    m = sr.Model({"p.bpmn": BPMN.encode()})
    assert sr.infer_flows(m, {"start", "enrich", "gw", "endSmall"}) == {"f1", "f2", "fSmall"}


def test_malformed_model_is_a_run_error():
    with pytest.raises(sr.RunError, match="not well-formed"):
        sr.Model({"p.bpmn": b"<a><b></a>"})


def test_delegates_become_external_tasks_in_a_copy_only():
    out = sr.substitute_delegates(BPMN.encode()).decode()
    assert 'camunda:type="external"' in out and 'camunda:topic="enrichDelegate"' in out
    assert "delegateExpression" not in out
    assert 'id="fBig"' in out and 'id="gw"' in out
    assert "delegateExpression" in BPMN


def test_mocks_answer_in_turn_and_match_simple_class_names():
    m = sr.Mocks({"jobs": {"a": [{"variables": {"n": 1}}, {"variables": {"n": 2}}], "com.acme.Send": {"variables": {}}}, "userTasks": {"review": {"variables": {"ok": True}}}})
    assert m.for_job("job", "a")["variables"]["n"] == 1
    assert m.for_job("job", "a")["variables"]["n"] == 2
    assert m.for_job("job", "a")["variables"]["n"] == 2
    assert m.for_job("job", "Send") == {"variables": {}}
    assert m.for_job("job", "other") is None
    assert m.for_user_task("review")["variables"]["ok"] is True
    assert m.for_user_task("nope") is None


def test_only_this_computer_is_ever_called():
    for url in ("http://example.com:8080", "http://10.0.0.5:8080", "https://camunda.example.org"):
        with pytest.raises(SystemExit, match="not this computer"):
            sr.Http(url)
    sr.Http("http://localhost:8080")
    sr.Http("http://127.0.0.1:8080")


def test_values_are_typed_for_camunda_7():
    assert sr.c7_vars({"a": True, "b": 3, "c": 1.5, "d": "x", "e": {"k": 1}}) == {
        "a": {"value": True, "type": "Boolean"}, "b": {"value": 3, "type": "Long"}, "c": {"value": 1.5, "type": "Double"},
        "d": {"value": "x", "type": "String"}, "e": {"value": '{"k": 1}', "type": "Json"}}


def test_variable_comparison_accepts_json_text():
    assert sr.same_value('{"k": 1}', {"k": 1}) and sr.same_value(True, True) and not sr.same_value("a", "b")


# ---- a fake runtime: one process (start, enrich job, gateway on amount, review user task, two ends) ----

class FakeRuntime:
    """Speaks just enough of engine-rest or /v2 for the scenario above. `broken` swaps the gateway, as a wrong condition would."""

    def __init__(self, family, broken=False, busy=False, version=None):
        self.family, self.broken, self.busy = family, broken, busy
        self.version = version or ("7.24.0" if family == "c7" else "8.9.19")
        self.calls, self.inst, self.deleted, self.cancelled = [], None, False, False
        self.executed, self.vars, self.waiting = [], {}, None

    def advance(self):
        big = (self.vars.get("amount", 0) > 100) != self.broken
        if self.waiting == "enrich":
            self.executed += ["enrich", "gw"] + (["review"] if big else ["endSmall"])
            self.waiting = "review" if big else None
        elif self.waiting == "review":
            self.executed += ["endBig"]
            self.waiting = None

    # request routing --------------------------------------------------
    def handle(self, method, path, body):
        self.calls.append((method, path))
        route = getattr(self, f"_{self.family}")
        return route(method, path.split("?")[0], body, path)

    def _start(self, variables):
        self.vars = dict(variables)
        self.executed = ["start"]
        self.waiting = "enrich"
        self.inst = "inst-1"

    def _c7(self, method, path, body, full):
        if path == "/engine-rest/version":
            return {"version": self.version}
        if path == "/engine-rest/deployment/create":
            return {"id": "dep-1", "deployedProcessDefinitions": {"p:1": {"key": "p", "id": "p:1"}}}
        if path == "/engine-rest/process-definition/p:1/start":
            self._start({k: v["value"] for k, v in body["variables"].items()})
            return {"id": self.inst}
        if path == "/engine-rest/history/process-instance" or path.startswith("/engine-rest/history/process-instance?"):
            return [{"id": self.inst}]
        if path == f"/engine-rest/history/process-instance/{self.inst}":
            return {"state": "ACTIVE" if self.waiting else "COMPLETED"}
        if path == "/engine-rest/task":
            return [{"id": "t1", "taskDefinitionKey": "review"}] if self.waiting == "review" else []
        if path == "/engine-rest/task/t1/complete":
            self.vars.update({k: v["value"] for k, v in body["variables"].items()})
            self.advance()
            return None
        if path == "/engine-rest/external-task/fetchAndLock":
            if self.waiting == "enrich" and any(t["topicName"] == "enrichDelegate" for t in body["topics"]):
                return [{"id": "e1", "topicName": "enrichDelegate", "processInstanceId": self.inst}]
            return []
        if path == "/engine-rest/external-task/e1/complete":
            self.vars.update({k: v["value"] for k, v in body["variables"].items()})
            self.advance()
            return None
        if path == "/engine-rest/incident":
            return []
        if path == "/engine-rest/history/activity-instance":
            return [{"activityId": a} for a in self.executed]
        if path == "/engine-rest/history/variable-instance":
            return [{"name": k, "value": v} for k, v in self.vars.items()]
        if method == "DELETE" and path == "/engine-rest/deployment/dep-1":
            self.deleted = True
            return None
        raise KeyError(f"{method} {full}")

    def _c8(self, method, path, body, full):
        if path == "/v2/topology":
            return {"brokers": [], "gatewayVersion": self.version}
        if path == "/v2/process-instances/search":
            return {"items": [{"processInstanceKey": "9"}] if self.busy and body.get("filter", {}).get("state") == "ACTIVE" else []}
        if path == "/v2/deployments":
            return {"deployments": [{"processDefinition": {"processDefinitionId": "p", "processDefinitionKey": "77"}}]}
        if path == "/v2/process-instances":
            self._start(body["variables"])
            return {"processInstanceKey": "1"}
        if path == "/v2/process-instances/1":
            return {"state": "ACTIVE" if self.waiting else "COMPLETED"}
        if path == "/v2/jobs/activation":
            if self.waiting == "enrich" and body["type"] == "enrich":
                return {"jobs": [{"jobKey": "j1", "type": "enrich", "processInstanceKey": "1", "retries": 3}]}
            return {"jobs": []}
        if path == "/v2/jobs/j1/completion":
            self.vars.update(body["variables"])
            self.advance()
            return None
        if path == "/v2/user-tasks/search":
            return {"items": [{"userTaskKey": "u1", "elementId": "review"}] if self.waiting == "review" else []}
        if path == "/v2/user-tasks/u1/completion":
            self.vars.update(body["variables"])
            self.advance()
            return None
        if path == "/v2/incidents/search":
            return {"items": []}
        if path == "/v2/element-instances/search":
            return {"items": [{"elementId": a, "state": "COMPLETED"} for a in self.executed]}
        if path == "/v2/variables/search":
            return {"items": [{"name": k, "value": v} for k, v in self.vars.items()]}
        if path == "/v2/process-instances/1/cancellation":
            self.cancelled = True
            return None
        if path == "/v2/resources/77/deletion":
            self.deleted = True
            return None
        raise KeyError(f"{method} {full}")


@pytest.fixture
def fake(monkeypatch):
    monkeypatch.setattr(sr, "POLL_SECONDS", 0.01)
    monkeypatch.setattr(sr, "IDLE_POLLS", 3)
    servers = []

    def start(runtime):
        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _go(self, method):
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n) if n else b""
                ctype = self.headers.get("Content-Type", "")
                body = json.loads(raw) if raw and "json" in ctype else None
                try:
                    out = runtime.handle(method, self.path, body)
                    code, payload = (200, json.dumps(out).encode()) if out is not None else (204, b"")
                except KeyError as e:
                    code, payload = 404, json.dumps({"detail": f"no route {e}"}).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            do_GET = lambda self: self._go("GET")  # noqa: E731
            do_POST = lambda self: self._go("POST")  # noqa: E731
            do_DELETE = lambda self: self._go("DELETE")  # noqa: E731

        srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        servers.append(srv)
        return f"http://127.0.0.1:{srv.server_address[1]}"

    yield start
    for s in servers:
        s.shutdown()


def project(tmp_path, engine, scenarios, bpmn=BPMN, extra_file=None):
    slug = "demo"
    p = tmp_path / slug
    (p / ".agents").mkdir(parents=True)
    (p / ".agents" / "generation-state.json").write_text(json.dumps({"engine": engine, "projectSlug": slug, "engineVersion": "7.24.0" if engine.startswith("camunda7") else "8.9"}))
    folder = p / "backend" / "src" / "main" / "resources" if engine == "camunda7" else p / "resources"
    folder.mkdir(parents=True)
    (folder / "p.bpmn").write_bytes(bpmn.encode())
    if extra_file:
        (folder / extra_file).write_text("notes")
    (p / "requirements").mkdir()
    (p / "requirements" / f"{slug}-design-bindings.json").write_text(json.dumps({"testScenarios": scenarios}))
    return p


def scenario(amount=500, **expect):
    big = amount > 100
    return {"scenarioId": "TS-1", "description": "d", "coveredStepNodeIds": [], "inputVariables": {"amount": amount}, "expectedOutcome": "x",
            "coveredBpmnElementIds": ["start", "enrich", "gw"] + (["review", "endBig"] if big else ["endSmall"]),
            "coveredSequenceFlowIds": ["f1", "f2"] + (["fBig", "f4"] if big else ["fSmall"]),
            "execution": {"substituteDelegates": True, "mocks": {"jobs": {"enrichDelegate" if True else "enrich": {"variables": {"customer": "acme"}}}, "userTasks": {"review": {"variables": {"approved": True}}}},
                          "expect": {"state": "completed", "variables": {"approved": True} if big else {}, **expect}}}


def c8_scenario(amount=500):
    s = scenario(amount)
    s["execution"]["mocks"]["jobs"] = {"enrich": {"variables": {"customer": "acme"}}}
    s["execution"].pop("substituteDelegates")
    return s


def run(p, url, **kw):
    kwargs = dict(base_url=url, only=None, allow_busy=False, start_runtime=False, stop_runtime=False, timeout=10)
    kwargs.update(kw)
    return sr.execute(p, **kwargs)


# ---- the protocol and the comparison ----

def test_c7_passing_scenario_deploys_runs_compares_and_deletes_the_deployment(tmp_path, fake):
    rt = FakeRuntime("c7")
    code, rep = run(project(tmp_path, "camunda7", [scenario(500), scenario(50)]), fake(rt))
    assert code == sr.EXIT_PASS, rep
    assert rep["status"] == "pass" and [s["status"] for s in rep["scenarios"]] == ["pass", "pass"]
    assert rep["cleanup"]["deleted"] is True and rt.deleted is True
    assert "completed external task enrichDelegate" in rep["scenarios"][0]["steps"]
    assert "completed user task review" in rep["scenarios"][0]["steps"]
    assert (tmp_path / "demo" / "demo-scenario-run-report.json").is_file()


def test_c7_wrong_branch_is_caught_and_the_deployment_is_still_deleted(tmp_path, fake):
    rt = FakeRuntime("c7", broken=True)
    code, rep = run(project(tmp_path, "camunda7", [scenario(500)]), fake(rt))
    assert code == sr.EXIT_FAIL and rep["status"] == "fail"
    text = " ".join(rep["scenarios"][0]["failures"])
    assert "declared but not executed: review, endBig" in text and "declared flows not taken: fBig, f4" in text
    assert rt.deleted is True


def test_c7_expected_variable_that_differs_is_a_failure(tmp_path, fake):
    code, rep = run(project(tmp_path, "camunda7", [scenario(500, variables={"approved": False})]), fake(FakeRuntime("c7")))
    assert code == sr.EXIT_FAIL and "variable approved is True, expected False" in " ".join(rep["scenarios"][0]["failures"])


def test_a_user_task_without_a_mock_is_reported_as_unanswered(tmp_path, fake):
    s = scenario(500)
    s["execution"]["mocks"].pop("userTasks")
    code, rep = run(project(tmp_path, "camunda7", [s]), fake(FakeRuntime("c7")))
    assert code == sr.EXIT_FAIL
    assert "unanswered: user task review" in " ".join(rep["scenarios"][0]["failures"])


def test_c8_passing_scenario_and_resource_deletion(tmp_path, fake):
    rt = FakeRuntime("c8")
    code, rep = run(project(tmp_path, "camunda", [c8_scenario(500), c8_scenario(50)]), fake(rt))
    assert code == sr.EXIT_PASS, rep
    assert rt.deleted and "deleted from the local cluster" in rep["cleanup"]["note"]
    assert rep["runtimeVersion"] == "8.9.19"


def test_c8_broken_gateway_is_caught(tmp_path, fake):
    code, rep = run(project(tmp_path, "camunda", [c8_scenario(500)]), fake(FakeRuntime("c8", broken=True)))
    assert code == sr.EXIT_FAIL and "declared flows not taken: fBig, f4" in " ".join(rep["scenarios"][0]["failures"])


def test_c8_says_plainly_when_the_deployment_could_not_be_deleted(tmp_path, fake):
    rt = FakeRuntime("c8")
    rt._c8_orig = rt._c8

    def no_delete(method, path, body, full):
        if path.endswith("/deletion"):
            raise KeyError("deletion")
        return rt._c8_orig(method, path, body, full)
    rt._c8 = no_delete
    code, rep = run(project(tmp_path, "camunda", [c8_scenario(500)]), fake(rt))
    assert code == sr.EXIT_PASS
    assert rep["cleanup"]["deleted"] is False and "STAY in the local Camunda 8 cluster" in rep["cleanup"]["note"]


def test_c8_refuses_a_busy_cluster_unless_told(tmp_path, fake):
    p = project(tmp_path, "camunda", [c8_scenario(500)])
    code, rep = run(p, fake(FakeRuntime("c8", busy=True)))
    assert code == sr.EXIT_NOT_RUN and "active process instances" in rep["reason"]
    code, rep = run(p, fake(FakeRuntime("c8", busy=True)), allow_busy=True)
    assert code == sr.EXIT_PASS


# ---- never a silent pass ----

def test_no_scenario_with_steps_is_not_run_not_pass(tmp_path):
    static = {"scenarioId": "TS-S", "description": "d", "coveredStepNodeIds": [], "coveredBpmnElementIds": [], "coveredSequenceFlowIds": [], "inputVariables": {}, "expectedOutcome": "x"}
    code, rep = run(project(tmp_path, "camunda7", [static]), "http://127.0.0.1:1")
    assert code == sr.EXIT_NOT_RUN and rep["status"] == "not-run" and "no scenario has an execution block" in rep["reason"]
    assert "NOT RUN" in sr.render(rep) and "not a pass" in sr.render(rep)


def test_runtime_that_does_not_answer_is_not_run(tmp_path):
    code, rep = run(project(tmp_path, "camunda7", [scenario()]), "http://127.0.0.1:1")
    assert code == sr.EXIT_NOT_RUN and "does not answer" in rep["reason"] and "Studio" in rep["reason"]
    code, rep = run(project(tmp_path / "b", "camunda", [c8_scenario()]), "http://127.0.0.1:1")
    assert code == sr.EXIT_NOT_RUN and "Camunda 8 Run does not answer" in rep["reason"]


def test_a_runtime_of_the_other_version_is_not_used(tmp_path, fake):
    code, rep = run(project(tmp_path, "camunda7", [scenario()]), fake(FakeRuntime("c7", version="7.23.0")))
    assert code == sr.EXIT_NOT_RUN and "needs 7.24.0" in rep["reason"]


def test_the_other_family_answering_the_port_is_not_mistaken_for_the_runtime(tmp_path, fake):
    code, rep = run(project(tmp_path, "camunda7", [scenario()]), fake(FakeRuntime("c8")))
    assert code == sr.EXIT_NOT_RUN


def test_engines_without_a_local_run_are_not_run(tmp_path):
    p = project(tmp_path, "camunda7", [scenario()])
    state = p / ".agents" / "generation-state.json"
    state.write_text(json.dumps({"engine": "temporal", "projectSlug": "demo"}))
    code, rep = run(p, "http://127.0.0.1:1")
    assert code == sr.EXIT_NOT_RUN and "no local Camunda Run scenario check" in rep["reason"]


def test_a_remote_address_is_refused(tmp_path):
    with pytest.raises(SystemExit, match="not this computer"):
        run(project(tmp_path, "camunda7", [scenario()]), "http://camunda.example.com")


def test_default_address_comes_from_the_ports_file(tmp_path, monkeypatch):
    seen = {}
    def spy(url, *a, **k):
        seen["url"] = url
        raise SystemExit("stop")
    monkeypatch.setattr(sr, "Http", spy)
    monkeypatch.setenv("C7RUN_PORT", "18080")
    with pytest.raises(SystemExit, match="stop"):
        run(project(tmp_path, "camunda7", [scenario()]), None)
    assert seen["url"] == "http://localhost:18080"


def test_report_hashes_every_model_file_the_engine_saves(tmp_path, fake):
    import hashlib
    p = project(tmp_path, "camunda", [c8_scenario(500)], extra_file="README.txt")
    _, rep = run(p, fake(FakeRuntime("c8")))
    assert set(rep["files"]) == {"resources/p.bpmn", "resources/README.txt"}
    assert rep["files"]["resources/p.bpmn"] == hashlib.sha256(BPMN.encode()).hexdigest()


def test_cli_exit_codes(tmp_path):
    p = project(tmp_path, "camunda7", [scenario()])
    r = subprocess.run([sys.executable, "-I", str(_SKILLS / "camunda-e2e-pipeline" / "scripts" / "scenario_run.py"), "--project", str(p), "--base-url", "http://127.0.0.1:1"], capture_output=True, text=True)
    assert r.returncode == sr.EXIT_NOT_RUN and "NOT RUN" in r.stdout
    r = subprocess.run([sys.executable, "-I", str(_SKILLS / "camunda-e2e-pipeline" / "scripts" / "scenario_run.py"), "--project", str(p), "--base-url", "http://example.com"], capture_output=True, text=True)
    assert r.returncode != 0 and "not this computer" in (r.stdout + r.stderr)


# ---- defects found by running against the real Camunda 8 Run ----

def test_a_mock_with_bare_variables_is_refused_not_silently_ignored():
    m = sr.Mocks({"jobs": {"open-case": {"caseId": "C-1"}}})
    with pytest.raises(sr.RunError, match=r"put the variables it returns inside .variables."):
        m.for_job("job", "open-case")
    sr.Mocks({"userTasks": {"u": {}}}).for_user_task("u")  # an empty mock is a plain completion
    assert sr.Mocks({"jobs": {"a": [{"variables": {"n": 1}}, {"fail": "x"}]}}).for_job("job", "a") == {"variables": {"n": 1}}


def test_a_process_that_starts_on_a_timer_is_refused_with_a_plain_sentence(tmp_path, fake):
    timer = BPMN.replace('<bpmn:startEvent id="start"/>', '<bpmn:startEvent id="start"><bpmn:timerEventDefinition><bpmn:timeCycle>R/P1D</bpmn:timeCycle></bpmn:timerEventDefinition></bpmn:startEvent>')
    rt = FakeRuntime("c8")
    code, rep = run(project(tmp_path, "camunda", [c8_scenario(500)], bpmn=timer), fake(rt))
    assert code == sr.EXIT_NOT_RUN and rep["status"] == "not-run"  # the only scenario could not be run: never a pass, never a failure
    r0 = rep["scenarios"][0]
    assert r0["status"] == "not-run" and not r0["failures"] and "start (timer)" in r0["notRunReason"] and "cannot be started" in r0["notRunReason"]
    assert sr.Model({"p.bpmn": BPMN.encode()}).processes["p"]["starts"] == [("start", "none")]


def test_c8_a_task_the_search_still_shows_after_completion_is_not_completed_twice(tmp_path, fake):
    class Stale(FakeRuntime):
        def _c8(self, method, path, body, full):
            if path == "/v2/user-tasks/search":
                shown = self.waiting == "review" or getattr(self, "completions", 0) > 0
                return {"items": [{"userTaskKey": "u1", "elementId": "review"}] if shown else []}  # the secondary store lags: the finished task is still listed
            if path == "/v2/user-tasks/u1/completion":
                self.completions = getattr(self, "completions", 0) + 1
                if self.completions > 1:
                    raise KeyError("already completed")
            return super()._c8(method, path, body, full)
    rt = Stale("c8")
    code, rep = run(project(tmp_path, "camunda", [c8_scenario(500)], bpmn=BPMN), fake(rt))
    assert code == sr.EXIT_PASS, rep
    assert rt.completions == 1


def test_c8_variables_of_the_process_scope_win_over_local_ones():
    class H:
        def call(self, method, path, body=None, **kw):
            return {"items": [{"name": "caseId", "value": '"C-1"', "scopeKey": "1"}, {"name": "caseId", "value": "null", "scopeKey": "5"}]}
    drv = sr.C8Driver.__new__(sr.C8Driver)
    drv.h = H()
    assert drv.variables("1") == {"caseId": '"C-1"'}


# ---- the schemas accept the execution block and still accept the old scenarios ----

@pytest.mark.parametrize("schema", [".claude/skills/camunda-e2e-pipeline/scripts/graph_schema.json", ".claude/skills/camunda7-e2e-pipeline/scripts/graph_schema.json"])
def test_schemas_accept_execution_and_old_scenarios(schema):
    jsonschema = pytest.importorskip("jsonschema")
    doc = json.loads((ROOT / schema).read_text(encoding="utf-8"))
    item = doc["definitions"]["designBindings"]["properties"]["testScenarios"]["items"]
    base = {"scenarioId": "s", "description": "d", "coveredStepNodeIds": [], "coveredBpmnElementIds": [], "coveredSequenceFlowIds": [], "inputVariables": {}, "expectedOutcome": "x"}
    jsonschema.validate(base, item)
    jsonschema.validate({**base, "execution": {"processId": "p", "mocks": {"jobs": {"a": {"variables": {}}, "b": [{"bpmnError": {"code": "E"}}]}, "userTasks": {"u": {}}, "messages": [{"name": "m"}]}, "expect": {"state": "waiting", "notExecuted": ["x"], "variables": {"a": 1}}}}, item)
    with pytest.raises(jsonschema.ValidationError):
        jsonschema.validate({**base, "execution": {"expect": {"state": "maybe"}}}, item)
    with pytest.raises(jsonschema.ValidationError):
        jsonschema.validate({**base, "execution": {"mocks": {"jobs": {}}, "unknown": 1}}, item)
