import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

import code_gate
from c7c8 import evidence
from c7c8.common import Project
from mfixtures import run_tool, script

FIX = Path(__file__).parent / "fixtures" / "code"


def src(case: str) -> Path:
    return FIX / case / "app" / "src"


def messages(case: str, bindings=None):
    return code_gate.run_static(src(case), bindings or {})


def test_clean_fixture_passes():
    assert messages("clean") == ([], [])


@pytest.mark.parametrize("case,check", [
    ("bad_c7_import", "c7-import"),
    ("bad_zeebe_client", "zeebe-client"),
    ("bad_zeebe_pom", "zeebe-client"),
    ("bad_todo", "todo-stub"),
    ("bad_stub", "todo-stub"),
    ("bad_jobworker_package", "jobworker-package"),
    ("bad_variable_name", "variable-name"),
    ("bad_duplicate_type", "duplicate-job-type"),
])
def test_bad_fixture_names_its_check(case, check):
    violations, _ = messages(case)
    assert violations, case
    assert all(v.startswith(check + ":") for v in violations), violations


def test_c7_import_allow_list_needs_a_reason():
    ok = {"codeGate": {"allowC7Imports": [{"import": "org.camunda.bpm.engine.delegate.DelegateExecution",
                                           "reason": "bridge kept for the legacy audit hook"}]}}
    assert messages("bad_c7_import", ok)[0] == []
    empty = {"codeGate": {"allowC7Imports": [{"import": "org.camunda.bpm.engine.delegate.DelegateExecution",
                                              "reason": "  "}]}}
    violations = messages("bad_c7_import", empty)[0]
    assert any("empty reason" in v for v in violations)
    assert any("forbidden import" in v for v in violations)


def test_bpmn_error_with_variables_and_no_output_mappings_is_a_violation():
    violations, warnings = messages("bpmn_error_no_outputs")
    assert violations and "bpmnError carries variables" in violations[0]
    assert "fix_models.py map-error-variables" in violations[0]
    assert warnings == []


def test_bpmn_error_constant_is_resolved():
    violations, _ = messages("bpmn_error_constant")
    assert len(violations) == 1
    assert "errorCode REJECTED" in violations[0] and "score" in violations[0]


def test_bpmn_error_with_output_mappings_is_clean():
    assert messages("bpmn_error_with_outputs") == ([], [])


def test_bpmn_error_non_literal_code_is_a_warning_only():
    violations, warnings = messages("bpmn_error_nonliteral")
    assert violations == []
    assert len(warnings) == 1 and "not a literal" in warnings[0]


def test_run_log_parsing():
    log = ("Starting job worker: aWorker#handle with type a\n"
           "Started Application in 11.8 seconds (process running for 13.6)\n")
    assert code_gate.parse_run_log(log, ["a"]) == []
    assert code_gate.parse_run_log(log, ["a", "b"]) == ["run: job type 'b' was not registered as a worker"]
    assert code_gate.parse_run_log("Starting job worker: x with type a\n", ["a"])[0].startswith("run: no 'Started")


def _project_from(tmp_path: Path, case: str) -> Path:
    ws = tmp_path / "proj"
    shutil.copytree(FIX / case / "app", ws / "app")
    (ws / "migration").mkdir()
    (ws / "migration" / "proj-migration-bindings.json").write_text(
        json.dumps({"jobTypeBindings": [{"jobType": "ok"}]}), encoding="utf-8")
    return ws


def _gate(*args):
    return subprocess.run([sys.executable, str(script("code_gate.py")), *args], capture_output=True, text=True)


def test_skip_run_reports_verdict_and_never_records_code_gate_evidence(tmp_path):
    ws = _project_from(tmp_path, "bad_todo")
    done = _gate("--project", str(ws), "--skip-run")
    assert done.returncode == 1 and "FAIL todo-stub" in done.stdout
    clean = _gate("--project", str(_project_from(tmp_path / "c", "clean")), "--skip-run")
    assert clean.returncode == 0, clean.stdout
    assert not (tmp_path / "c" / "proj" / ".camunda-migration" / "validation" / "code_gate.json").exists()


def test_aggregate_requires_real_step_evidence(tmp_path):
    ws = _project_from(tmp_path, "clean")
    assert _gate("--project", str(ws), "--aggregate").returncode == 1  # no step evidence yet
    project = Project(ws)
    for cid in code_gate.STEP_IDS:
        evidence.record(project, cid, [sys.executable, "-c", "pass"])
    assert _gate("--project", str(ws), "--aggregate").returncode == 0
    evidence.record(project, "code_gate_run", [sys.executable, "-c", "raise SystemExit(3)"])
    done = _gate("--project", str(ws), "--aggregate")
    assert done.returncode == 1 and "code_gate_run: failed" in done.stdout


def test_aggregate_rejects_stale_step_evidence(tmp_path):
    ws = _project_from(tmp_path, "clean")
    project = Project(ws)
    for cid in code_gate.STEP_IDS:
        evidence.record(project, cid, [sys.executable, "-c", "pass"])
    import os
    import time
    future = time.time() + 100
    os.utime(ws / "app" / "src" / "main" / "java" / "com" / "acme" / "worker" / "Ok.java", (future, future))
    assert "older than" in _gate("--project", str(ws), "--aggregate").stdout


def _generate(ws):
    assert run_tool("convert_models.py", "--project", str(ws), "--converter", "builtin", "--force").returncode == 0
    assert run_tool("fix_models.py", "--project", str(ws), "insert-gateways").returncode == 0
    assert run_tool("fix_models.py", "--project", str(ws), "set-correlation",
                    "--message", "DocumentsReceived", "--key", "=businessKey").returncode == 0
    done = run_tool("generate_app.py", "--project", str(ws))
    assert done.returncode == 0, done.stdout + done.stderr


def test_fresh_stub_app_fails_the_static_gate(workspace):
    _generate(workspace)
    done = _gate("--project", str(workspace), "--skip-run")
    assert done.returncode == 1
    assert "FAIL todo-stub" in done.stdout


@pytest.mark.slow
@pytest.mark.skipif(code_gate.find_mvn() is None, reason="needs Maven (ORKEST_MVN, PATH or .tools/maven)")
def test_full_gate_on_fresh_stub_app_compiles_but_fails_and_records_evidence(workspace):
    _generate(workspace)
    done = _gate("--project", str(workspace))
    assert done.returncode == 1, done.stdout
    val = workspace / ".camunda-migration" / "validation"
    for cid in ("code_gate_compile", "code_gate_package"):
        assert json.loads((val / f"{cid}.json").read_text())["exitCode"] == 0, done.stdout
    assert json.loads((val / "code_gate.json").read_text())["exitCode"] == 1


# Optional ported workspace: set ORKEST_OM2_WS to its directory to run the check below.
OM2 = Path(os.environ.get("ORKEST_OM2_WS", ""))


@pytest.mark.slow
@pytest.mark.skipif(not os.environ.get("ORKEST_OM2_WS") or not (OM2 / "app" / "src").is_dir(),
                    reason="ORKEST_OM2_WS unset or ported workspace absent")
def test_ported_om2_app_static_gate_is_clean():
    bindings = json.loads(next((OM2 / "migration").glob("*-migration-bindings.json")).read_text(encoding="utf-8"))
    violations, _ = code_gate.run_static(OM2 / "app" / "src", bindings)
    assert violations == []


# --- bpmnError variable keys must each be a zeebe:output target of the catching event ---
_MODEL = ('''<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="d">
  <bpmn:process id="p" isExecutable="true">
    <bpmn:serviceTask id="T"/>
    <bpmn:boundaryEvent id="B" attachedToRef="T"><bpmn:extensionElements>%s</bpmn:extensionElements><bpmn:errorEventDefinition%s/></bpmn:boundaryEvent>
  </bpmn:process>
  <bpmn:error id="Err" errorCode="REJECTED"/>
</bpmn:definitions>''')


def _err_case(tmp_path, throw, outputs=(), ref=' errorRef="Err"', imports=""):
    main = tmp_path / "app" / "src" / "main"
    (main / "java" / "com" / "acme").mkdir(parents=True)
    (main / "resources").mkdir(parents=True)
    out = "".join(f'<zeebe:output source="=v" target="{t}"/>' for t in outputs)
    (main / "resources" / "m.bpmn").write_text(
        _MODEL % (f"<zeebe:ioMapping>{out}</zeebe:ioMapping>" if out else "", ref), encoding="utf-8")
    (main / "java" / "com" / "acme" / "W.java").write_text(
        "package com.acme;\nimport io.camunda.client.exception.CamundaError;\n" + imports +
        "public class W { void h() { throw " + throw + "; } }\n", encoding="utf-8")
    return tmp_path / "app" / "src"


def _run(src_dir):
    return code_gate.run_static(src_dir, {})


def test_error_catcher_missing_one_of_two_keys_names_the_missing_key(tmp_path):
    s = _err_case(tmp_path, 'CamundaError.bpmnError("REJECTED", "m", Map.of("score", 1, "reason", "r"))', ["score"])
    violations, _ = _run(s)
    assert len(violations) == 1 and "reason" in violations[0] and "score" not in violations[0].split("missing")[-1]


def test_error_catcher_with_all_keys_is_clean(tmp_path):
    s = _err_case(tmp_path, 'CamundaError.bpmnError("REJECTED", "m", Map.of("score", 1, "reason", "r"))', ["score", "reason"])
    assert _run(s) == ([], [])


def test_error_unrelated_output_no_longer_passes(tmp_path):
    s = _err_case(tmp_path, 'CamundaError.bpmnError("REJECTED", "m", Map.of("score", 1))', ["other"])
    assert _run(s)[0]


def test_error_map_entry_keys_are_checked(tmp_path):
    s = _err_case(tmp_path, 'CamundaError.bpmnError("REJECTED", "m", Map.ofEntries(Map.entry("score", 1)))', [])
    assert "score" in _run(s)[0][0]


def test_error_empty_map_needs_no_outputs(tmp_path):
    s = _err_case(tmp_path, 'CamundaError.bpmnError("REJECTED", "m", Map.of())', [])
    assert _run(s) == ([], [])


def test_error_non_literal_variables_is_a_warning(tmp_path):
    s = _err_case(tmp_path, 'CamundaError.bpmnError("REJECTED", "m", vars)', ["x"])
    violations, warnings = _run(s)
    assert violations == [] and any("variables" in w and "not a Map.of" in w for w in warnings)


def test_error_catch_all_boundary_is_a_catcher(tmp_path):
    s = _err_case(tmp_path, 'CamundaError.bpmnError("REJECTED", "m", Map.of("score", 1))', [], ref="")
    assert "score" in _run(s)[0][0]


@pytest.mark.parametrize("throw,imports", [
    ('bpmnError("REJECTED", "m", Map.of("a", 1))', "import static io.camunda.client.exception.CamundaError.bpmnError;\n"),
    ('new BpmnError("REJECTED", "m", Map.of("a", 1))', ""),
    ('client.newThrowErrorCommand(job).errorCode("REJECTED").variables(Map.of("a", 1)).send()', ""),
])
def test_other_throw_forms_with_variables_warn(tmp_path, throw, imports):
    s = _err_case(tmp_path, throw, [], imports=imports)
    violations, warnings = _run(s)
    assert violations == [] and any("cannot check" in w for w in warnings), warnings


# --- find_mvn precedence: ORKEST_MVN > PATH > <tools_home>/maven > parent .tools/maven ---
def _fake_mvn(base: Path) -> Path:
    exe = base / "maven" / "apache-maven-3.9.9" / "bin" / ("mvn.cmd" if code_gate.os.name == "nt" else "mvn")
    exe.parent.mkdir(parents=True)
    exe.write_text("", encoding="utf-8")
    return exe


@pytest.fixture
def mvn_env(tmp_path, monkeypatch):
    home = tmp_path / "home"
    parent = tmp_path / "repo" / "tools"
    parent.mkdir(parents=True)
    monkeypatch.delenv("ORKEST_MVN", raising=False)
    monkeypatch.setattr(code_gate.shutil, "which", lambda name: None)
    monkeypatch.setattr(code_gate, "tools_home", lambda: home)
    monkeypatch.setattr(code_gate, "__file__", str(parent / "code_gate.py"))
    return tmp_path, home, tmp_path / "repo" / ".tools"


def test_find_mvn_none_found(mvn_env):
    assert code_gate.find_mvn() is None


def test_find_mvn_parent_tools_is_last_resort(mvn_env):
    _tmp, _home, parent_tools = mvn_env
    exe = _fake_mvn(parent_tools)
    assert code_gate.find_mvn() == str(exe)


def test_find_mvn_tools_home_beats_parent_tools(mvn_env):
    _tmp, home, parent_tools = mvn_env
    _fake_mvn(parent_tools)
    exe = _fake_mvn(home)
    assert code_gate.find_mvn() == str(exe)


def test_find_mvn_path_beats_tools_home(mvn_env, monkeypatch):
    _tmp, home, _parent = mvn_env
    _fake_mvn(home)
    monkeypatch.setattr(code_gate.shutil, "which", lambda name: "/usr/bin/mvn")
    assert code_gate.find_mvn() == "/usr/bin/mvn"


def test_find_mvn_env_var_beats_path(mvn_env, monkeypatch):
    tmp, _home, _parent = mvn_env
    explicit = tmp / "my-mvn"
    explicit.write_text("", encoding="utf-8")
    monkeypatch.setenv("ORKEST_MVN", str(explicit))
    monkeypatch.setattr(code_gate.shutil, "which", lambda name: "/usr/bin/mvn")
    assert code_gate.find_mvn() == str(explicit)
