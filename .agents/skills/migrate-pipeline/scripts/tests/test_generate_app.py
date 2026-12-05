import json

from mfixtures import run_tool

APP_PKG = "loanoriginationcamunda7"


def _generate(ws):
    assert run_tool("convert_models.py", "--project", str(ws), "--converter", "builtin", "--force").returncode == 0
    done = run_tool("generate_app.py", "--project", str(ws))
    assert done.returncode == 0, done.stdout + done.stderr
    return ws / "app" / "src" / "main" / "java" / APP_PKG


def test_application_deployment_annotation_is_a_java_array(workspace):
    app = _generate(workspace)
    text = (app / "Application.java").read_text(encoding="utf8")
    assert ('@Deployment(resources = {"classpath*:/camunda/*.bpmn", "classpath*:/camunda/*.dmn", '
            '"classpath*:/camunda/*.form"})') in text


def test_one_stub_worker_per_job_type(workspace):
    app = _generate(workspace)
    names = sorted(p.name for p in (app / "worker").glob("*.java"))
    assert names == ["AuditExecutionListenerWorker.java", "CreditScoreDelegateWorker.java",
                     "FraudCheckWorker.java", "NotifyApplicantDelegateWorker.java",
                     "ReviewCompleteListenerWorker.java"]


def _statuses(ws):
    bindings = next((ws / "migration").glob("*-migration-bindings.json"))
    return {j["jobType"]: j["status"] for j in json.loads(bindings.read_text(encoding="utf8"))["jobTypeBindings"]}


def test_ported_worker_is_kept_and_marked_implemented(workspace):
    app = _generate(workspace)
    worker = app / "worker" / "FraudCheckWorker.java"
    ported = 'class FraudCheckWorker { @JobWorker(type = "fraud-check") void handle() {} }\n'
    worker.write_text(ported, encoding="utf8")
    assert run_tool("generate_app.py", "--project", str(workspace)).returncode == 0
    assert worker.read_text(encoding="utf8") == ported
    assert _statuses(workspace)["fraud-check"] == "implemented"


def test_untouched_stub_stays_a_stub_on_regeneration(workspace):
    _generate(workspace)
    assert set(_statuses(workspace).values()) == {"stub"}
    assert run_tool("generate_app.py", "--project", str(workspace)).returncode == 0
    assert set(_statuses(workspace).values()) == {"stub"}


def test_models_are_refreshed_into_the_app_copy(workspace):
    _generate(workspace)
    src = workspace / "resources" / "loan-origination.bpmn"
    marker = "<!-- refreshed -->"
    src.write_text(src.read_text(encoding="utf8") + marker, encoding="utf8")
    assert run_tool("generate_app.py", "--project", str(workspace)).returncode == 0
    copy = workspace / "app" / "src" / "main" / "resources" / "camunda" / "loan-origination.bpmn"
    assert marker in copy.read_text(encoding="utf8")


def test_generated_app_tests_run_against_the_local_cluster_without_docker(workspace):
    _generate(workspace)
    cpt = (workspace / "app" / "src" / "test" / "resources" / "application-cpt.yaml").read_text(encoding="utf-8")
    assert "runtime-mode: remote" in cpt and "localhost:8080" in cpt
    pom = (workspace / "app" / "pom.xml").read_text(encoding="utf-8")
    assert "<spring.profiles.active>cpt</spring.profiles.active>" in pom
    assert "testcontainers" not in pom.lower()
