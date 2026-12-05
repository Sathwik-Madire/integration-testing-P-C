import json
from pathlib import Path

from mfixtures import run_tool

import dead_code
from c7c8.common import Project

PKG = "com/x"


def _app(tmp_path: Path, files: dict[str, str], bindings: dict | None = None, classes=None) -> Project:
    ws = tmp_path / "fake"
    for rel, text in files.items():
        f = ws / "app" / "src" / "main" / "java" / PKG / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text("package com.x;\n" + text, encoding="utf8")
    (ws / "migration").mkdir(exist_ok=True)
    (ws / "migration" / "fake-migration-bindings.json").write_text(
        json.dumps(bindings or {"jobTypeBindings": []}), encoding="utf8")
    nodes = [{"type": "javaClass", "fqcn": c[0], "beanName": c[1]} for c in (classes or [])]
    (ws / "migration" / "fake-c7-inventory.json").write_text(json.dumps({"nodes": nodes}), encoding="utf8")
    return Project(ws)


UNUSED = "@Service\npublic class Lonely { }\n"
USED = "@Service\npublic class Helper {\n  public int calc() { return 1; }\n  public int never() { return 2; }\n}\n"
WORKER = ("@Component\npublic class PayWorker {\n  private final Helper h;\n"
          "  public PayWorker(Helper h) { this.h = h; }\n"
          "  @JobWorker(type = \"pay\")\n  public void handle() { h.calc(); }\n}\n")
STUB = ("/** STUB for job type \"pay\" */\n@Component\npublic class PayWorker {\n"
        "  @JobWorker(type = \"pay\")\n  public void handle() { }\n}\n")


def test_unreferenced_service_reported_and_referenced_not(tmp_path):
    p = _app(tmp_path, {"Lonely.java": UNUSED, "Helper.java": USED, "worker/PayWorker.java": WORKER})
    dead = dead_code.find_dead(p)
    assert dead["unusedBeans"] == ["com.x.Lonely"]


def test_unused_public_method_reported_used_not(tmp_path):
    p = _app(tmp_path, {"Helper.java": USED, "worker/PayWorker.java": WORKER})
    dead = dead_code.find_dead(p)
    assert dead["unusedServiceMethods"] == ["Helper.never"]


def test_stub_worker_reported_implemented_not(tmp_path):
    stub = _app(tmp_path / "a", {"worker/PayWorker.java": STUB})
    assert dead_code.find_dead(stub)["stubWorkers"] == ["pay"]
    done = _app(tmp_path / "b", {"Helper.java": USED, "worker/PayWorker.java": WORKER})
    assert dead_code.find_dead(done)["stubWorkers"] == []


def test_stub_binding_status_reported(tmp_path):
    p = _app(tmp_path, {"worker/PayWorker.java": WORKER},
             {"jobTypeBindings": [{"jobType": "pay", "status": "stub"}]})
    assert dead_code.find_dead(p)["stubWorkers"] == ["pay"]


def _cand_bindings(status="implemented", ref="${legacyDelegate}"):
    return {"jobTypeBindings": [{"jobType": "pay", "c7Reference": ref, "status": status}]}


def test_deletion_candidate_when_class_unreferenced_and_implemented(tmp_path):
    p = _app(tmp_path, {"worker/PayWorker.java": WORKER, "Helper.java": USED}, _cand_bindings(),
             classes=[("com.acme.LegacyDelegate", None)])
    assert dead_code.find_dead(p)["deletionCandidates"] == ["com.acme.LegacyDelegate"]


def test_no_candidate_when_referenced_or_not_implemented(tmp_path):
    ref = WORKER + "// uses LegacyDelegate\nclass Other { LegacyDelegate d; }\n"
    p = _app(tmp_path / "a", {"worker/PayWorker.java": ref, "Helper.java": USED}, _cand_bindings(),
             classes=[("com.acme.LegacyDelegate", None)])
    assert dead_code.find_dead(p)["deletionCandidates"] == []
    q = _app(tmp_path / "b", {"worker/PayWorker.java": WORKER, "Helper.java": USED}, _cand_bindings("stub"),
             classes=[("com.acme.LegacyDelegate", None)])
    assert dead_code.find_dead(q)["deletionCandidates"] == []


def test_candidate_by_fqn_reference(tmp_path):
    p = _app(tmp_path, {"worker/PayWorker.java": WORKER, "Helper.java": USED},
             _cand_bindings(ref="com.acme.Direct"))
    assert dead_code.find_dead(p)["deletionCandidates"] == ["com.acme.Direct"]


def test_cli_exit_codes(tmp_path):
    bad = _app(tmp_path / "bad", {"Lonely.java": UNUSED})
    done = run_tool("dead_code.py", "--project", str(bad.root))
    assert done.returncode == 1 and "com.x.Lonely" in done.stdout
    good = _app(tmp_path / "good", {"Helper.java": USED.replace("public int never() { return 2; }", ""),
                                    "worker/PayWorker.java": WORKER})
    done = run_tool("dead_code.py", "--project", str(good.root))
    assert done.returncode == 0, done.stdout


def test_record_writes_candidates_and_deletes_nothing(tmp_path):
    p = _app(tmp_path, {"worker/PayWorker.java": WORKER,
                        "Helper.java": USED.replace("public int never() { return 2; }", "")},
             _cand_bindings(), classes=[("com.acme.LegacyDelegate", None)])
    before = sorted(f for f in p.root.rglob("*") if f.is_file())
    assert run_tool("dead_code.py", "--project", str(p.root)).returncode == 0
    assert "deletionCandidates" not in json.loads(p.bindings.read_text(encoding="utf8"))
    assert run_tool("dead_code.py", "--project", str(p.root), "--record").returncode == 0
    assert sorted(f for f in p.root.rglob("*") if f.is_file()) == before
    entries = json.loads(p.bindings.read_text(encoding="utf8"))["deletionCandidates"]
    assert entries == [{"c7Class": "com.acme.LegacyDelegate", "status": "candidate"}]
    run_tool("dead_code.py", "--project", str(p.root), "--record")
    assert len(json.loads(p.bindings.read_text(encoding="utf8"))["deletionCandidates"]) == 1


def test_loan_workspace_has_five_stub_workers(workspace):
    assert run_tool("convert_models.py", "--project", str(workspace), "--converter", "builtin", "--force").returncode == 0
    assert run_tool("generate_app.py", "--project", str(workspace)).returncode == 0
    dead = dead_code.find_dead(Project(workspace))
    assert len(dead["stubWorkers"]) == 5
    assert dead["unusedBeans"] == [] and dead["unusedServiceMethods"] == []
    assert run_tool("dead_code.py", "--project", str(workspace)).returncode == 1


def test_check_require_no_stubs_turns_stubs_into_error(workspace):
    assert run_tool("convert_models.py", "--project", str(workspace), "--converter", "builtin", "--force").returncode == 0
    assert run_tool("generate_app.py", "--project", str(workspace)).returncode == 0
    plain = run_tool("migration_check.py", "--project", str(workspace), "--no-evidence")
    assert "stub workers" in plain.stdout and "[ 6] REVERSE WORKERS        WARN" in plain.stdout
    strict = run_tool("migration_check.py", "--project", str(workspace), "--no-evidence", "--require-no-stubs")
    assert strict.returncode == 1
    assert "[ 6] REVERSE WORKERS        ERROR" in strict.stdout


# ---- fix round 1: framework-invoked code, interface injection, suppression ----

def _svc(body: str, head: str = "@Service\npublic class Svc") -> str:
    return f"{head} {{\n{body}\n}}\n"


def _used_svc_files(extra: dict) -> dict:
    return {"worker/W.java": "@Component\npublic class W {\n  Svc s;\n  @JobWorker(type=\"w\")\n  public void h() { s.x(); }\n}\n", **extra}


def test_scheduled_method_not_reported(tmp_path):
    body = "  public void x() {}\n  @Scheduled(fixedRate = 1000)\n  public void tick() {}"
    p = _app(tmp_path, _used_svc_files({"Svc.java": _svc(body)}))
    assert dead_code.find_dead(p)["unusedServiceMethods"] == []


def test_override_method_not_reported(tmp_path):
    body = "  public void x() {}\n  @Override\n  public String toString() { return \"\"; }\n  @Override public void close() {}"
    p = _app(tmp_path, _used_svc_files({"Svc.java": _svc(body)}))
    assert dead_code.find_dead(p)["unusedServiceMethods"] == []


def test_plain_transactional_method_still_reported(tmp_path):
    body = "  public void x() {}\n  @Transactional\n  public void orphan() {}"
    p = _app(tmp_path, _used_svc_files({"Svc.java": _svc(body)}))
    assert dead_code.find_dead(p)["unusedServiceMethods"] == ["Svc.orphan"]


def test_service_referenced_only_by_interface_not_reported(tmp_path):
    files = {"Greeter.java": "public interface Greeter { void greet(); }\n",
             "GreeterImpl.java": "@Service\npublic class GreeterImpl implements Greeter {\n  @Override public void greet() {}\n}\n",
             "worker/W.java": "@Component\npublic class W {\n  Greeter g;\n  @JobWorker(type=\"w\")\n  public void h() { g.greet(); }\n}\n"}
    assert dead_code.find_dead(_app(tmp_path, files))["unusedBeans"] == []


def test_component_with_event_listener_not_reported(tmp_path):
    files = {"Lis.java": "@Component\npublic class Lis {\n  @EventListener\n  public void on(Object e) {}\n}\n"}
    assert dead_code.find_dead(_app(tmp_path, files))["unusedBeans"] == []


def test_configuration_properties_component_not_reported(tmp_path):
    files = {"Props.java": "@Component\n@ConfigurationProperties(prefix = \"a\")\npublic class Props {}\n"}
    assert dead_code.find_dead(_app(tmp_path, files))["unusedBeans"] == []


def test_second_service_in_same_file_and_records_are_checked(tmp_path):
    files = {"Two.java": "@Service\nclass First {}\n@Service\nclass Second {}\n",
             "worker/W.java": "@Component\npublic class W {\n  First f;\n  @JobWorker(type=\"w\")\n  public void h() {}\n}\n",
             "Rec.java": "@Component\npublic record Rec(int a) {}\n"}
    assert dead_code.find_dead(_app(tmp_path, files))["unusedBeans"] == ["com.x.Rec", "com.x.Second"]


def test_project_dir_named_worker_does_not_suppress_beans(tmp_path):
    p = _app(tmp_path / "worker", {"Lonely.java": UNUSED})
    assert dead_code.find_dead(p)["unusedBeans"] == ["com.x.Lonely"]
    src = p.app / "src"
    above = src / "main" / "Foo.java"
    assert not dead_code._is_worker(above, "@JobWorker", src)
    assert dead_code._is_worker(src / "main" / "worker" / "Foo.java", "@JobWorker", src)


def _allow(p, entries):
    b = json.loads(p.bindings.read_text(encoding="utf8"))
    b["deadCode"] = {"allow": entries}
    p.bindings.write_text(json.dumps(b), encoding="utf8")


def test_dead_code_allow_is_honoured(tmp_path):
    body = "  public void x() {}\n  public void spare() {}"
    p = _app(tmp_path, {"Lonely.java": UNUSED, **_used_svc_files({"Svc.java": _svc(body)})})
    _allow(p, [{"name": "com.x.Lonely", "reason": "wired via XML"}, {"name": "Svc.spare", "reason": "public API"}])
    dead = dead_code.find_dead(p)
    assert dead["unusedBeans"] == [] and dead["unusedServiceMethods"] == []
    assert run_tool("dead_code.py", "--project", str(p.root)).returncode == 0


def test_dead_code_allow_requires_reason(tmp_path):
    import pytest
    p = _app(tmp_path, {"Lonely.java": UNUSED})
    _allow(p, [{"name": "com.x.Lonely", "reason": "  "}])
    with pytest.raises(ValueError, match="reason"):
        dead_code.find_dead(p)
    done = run_tool("dead_code.py", "--project", str(p.root))
    assert done.returncode == 2 and "reason" in done.stdout + done.stderr


def test_bpmn_only_project_without_app_is_clean(tmp_path):
    ws = tmp_path / "bp"
    (ws / "migration").mkdir(parents=True)
    (ws / "migration" / "bp-migration-bindings.json").write_text(json.dumps({"jobTypeBindings": []}), encoding="utf8")
    assert dead_code.find_dead(Project(ws)) == {"unusedBeans": [], "unusedServiceMethods": [], "stubWorkers": [], "deletionCandidates": []}
    assert run_tool("dead_code.py", "--project", str(ws)).returncode == 0


def test_field_level_annotation_does_not_exempt_bean(tmp_path):
    files = {"Fieldy.java": "@Component\npublic class Fieldy {\n  @Getter private String name;\n"
                            "  @Timed private final Clock clock = new Clock();\n}\n"}
    assert dead_code.find_dead(_app(tmp_path, files))["unusedBeans"] == ["com.x.Fieldy"]


def test_method_level_framework_annotation_still_exempts_bean(tmp_path):
    files = {"Sched.java": "@Component\npublic class Sched {\n  @Scheduled(fixedRate = 1000)\n  void tick() {}\n}\n",
             "Bean.java": "@Component\npublic class Cfg {\n  @Bean\n  public Object thing() { return null; }\n}\n"}
    assert dead_code.find_dead(_app(tmp_path, files))["unusedBeans"] == []


def test_bean_referenced_only_from_its_own_unit_test_is_unused(tmp_path):
    p = _app(tmp_path, {"Lonely.java": UNUSED})
    t = p.app / "src" / "test" / "java" / "com" / "x" / "LonelyTest.java"
    t.parent.mkdir(parents=True)
    t.write_text("package com.x;\nclass LonelyTest { Lonely l = new Lonely(); }\n", encoding="utf8")
    assert dead_code.find_dead(p)["unusedBeans"] == ["com.x.Lonely"]


def test_bean_referenced_from_main_code_is_used_even_with_a_test(tmp_path):
    p = _app(tmp_path, {"Helper.java": USED, "worker/PayWorker.java": WORKER})
    t = p.app / "src" / "test" / "java" / "com" / "x" / "HelperTest.java"
    t.parent.mkdir(parents=True)
    t.write_text("package com.x;\nclass HelperTest { Helper h; }\n", encoding="utf8")
    assert dead_code.find_dead(p)["unusedBeans"] == []
