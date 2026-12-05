"""Black-box tests for doc_to_graph.py, graph_query.py and graph_check.py (Kogito, schema v1.0)."""
import json
import shutil
from pathlib import Path

import pytest

from kfixtures import (CLAIMS_BRD, PINS, PKG, PKG_PATH, TRIAGE_BRD, claims_extraction, load, needs_standard, pom_xml,
                       run_tool, save_bindings, triage_extraction)

pytestmark = needs_standard

BPMN_REL = f"src/main/resources/{PKG_PATH}/expenseClaims.bpmn"
APP_REL = f"src/main/java/{PKG_PATH}/ClaimsApplication.java"


def check(tmp_path, slug, *extra):
    req = Path("projects") / slug / "requirements"
    return run_tool("graph_check.py", "--req-graph", req / f"{slug}-req-graph.json", "--bindings", req / f"{slug}-design-bindings.json",
                    "--project", Path("projects") / slug, *extra, cwd=tmp_path)


def query(tmp_path, slug, *args, with_bindings=False):
    req = Path("projects") / slug / "requirements"
    base = ["--graph", req / f"{slug}-req-graph.json"]
    if with_bindings:
        base += ["--bindings", req / f"{slug}-design-bindings.json"]
    return run_tool("graph_query.py", *base, *args, cwd=tmp_path)


def report(tmp_path, slug):
    path = tmp_path / "projects" / slug / f"{slug}-graph-check-report.jsonl"
    return {r["check"]: r for r in map(json.loads, path.read_text(encoding="utf-8").splitlines())}


def backend(tmp_path, slug):
    return tmp_path / "projects" / slug / "backend"


def rewrite(path, old, new):
    text = path.read_text(encoding="utf-8")
    assert old in text, f"{old!r} not in {path.name}"
    path.write_text(text.replace(old, new), encoding="utf-8")


# ================================================================= doc_to_graph
def test_semantic_extraction_builds_typed_graph(claims):
    _, graph = claims
    by_type = {}
    for n in graph["nodes"]:
        by_type[n["type"]] = by_type.get(n["type"], 0) + 1
    assert by_type == {"actor": 3, "step": 4, "decision": 3, "integration": 2, "open-question": 2}
    assert graph["meta"]["engine"] == "kogito" and graph["meta"]["schemaVersion"] == "1.0"
    assert "aiHints" not in graph


def test_capability_flags_are_derived_from_nodes(claims):
    flags = claims[1]["capabilityFlags"]
    assert {k for k, v in flags.items() if v} == {"has.dmn", "has.userTasks", "has.serviceBeans", "has.workItemHandlers", "has.integrationCandidates"}


def test_capability_flags_follow_step_attributes_across_domains(build, tmp_path):
    slug, _ = build("Ticket Triage", TRIAGE_BRD, triage_extraction())
    graph, _ = load(tmp_path, slug)
    assert {k for k, v in graph["capabilityFlags"].items() if v} == {"has.userTasks", "has.signals", "has.embeddedSubprocess", "has.persistence"}


def test_edges_come_from_explicit_references(claims):
    edges = {(e["from"], e["to"], e["rel"]) for e in claims[1]["edges"]}
    assert ("R1", "I1", "triggers-integration") in edges
    assert ("R2", "D1", "requires-decision") in edges
    assert ("R2", "R1", "depends-on") in edges
    assert ("R3", "A2", "performed-by") in edges
    assert all(e["from"] != e["to"] for e in claims[1]["edges"])


def test_blocked_decision_raises_a_blocking_question(claims):
    questions = [n for n in claims[1]["nodes"] if n["type"] == "open-question"]
    assert any("D3" in q["text"] and q["severity"] == "blocking" for q in questions)


def test_ids_are_dense_and_unique(claims):
    ids = [n["id"] for n in claims[1]["nodes"]]
    assert len(ids) == len(set(ids))
    assert {n["id"] for n in claims[1]["nodes"] if n["type"] == "step"} == {f"R{i}" for i in range(1, 5)}


def test_dry_run_heuristics_validate_against_schema(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    brd = tmp_path / "brd.md"
    brd.write_text("The user must submit a form. The manager must approve it within 2 days. The owner is unclear.", encoding="utf-8")
    res = run_tool("doc_to_graph.py", "--sources", brd, "--project-name", "Form Submission", "--dry-run", cwd=tmp_path)
    assert res.returncode == 0, res.stdout + res.stderr
    assert "Schema: OK" in res.stdout


def test_prepare_extraction_writes_the_bundle_and_the_ai_rule(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    brd = tmp_path / "brd.md"
    brd.write_text(TRIAGE_BRD, encoding="utf-8")
    res = run_tool("doc_to_graph.py", "--sources", brd, "--project-name", "Ticket Triage", "--prepare-extraction", cwd=tmp_path)
    assert res.returncode == 0, res.stdout + res.stderr
    bundle = json.loads((tmp_path / "projects" / "ticket-triage" / "requirements" / "ticket-triage-extraction-input.json").read_text(encoding="utf-8"))
    assert bundle["engine"] == "kogito"
    assert set(bundle["outputContract"]["sources"]["S1"]["extraction"]) == {"actors", "steps", "decisions", "integrations", "openQuestions"}
    assert "blocking openQuestion" in bundle["instructions"] and "AI-agent" in bundle["instructions"]


def test_stale_semantic_extraction_is_rejected(build, tmp_path):
    slug, brd = build("Ticket Triage", TRIAGE_BRD, triage_extraction())
    brd.write_text(TRIAGE_BRD + " Extra.", encoding="utf-8")
    ext = tmp_path / "projects" / slug / "requirements" / f"{slug}-semantic-extraction.json"
    res = run_tool("doc_to_graph.py", "--sources", brd, "--project-name", "Ticket Triage", "--semantic-extraction", ext, "--force-refresh", cwd=tmp_path)
    assert res.returncode != 0 and "stale" in (res.stdout + res.stderr).lower()


def test_unverified_fragment_is_flagged_not_trusted(build, tmp_path):
    ext = triage_extraction()
    ext["steps"][0]["fragment"] = "A sentence that is not in the document."
    slug, _ = build("Ticket Triage", TRIAGE_BRD, ext)
    graph, _ = load(tmp_path, slug)
    assert next(n for n in graph["nodes"] if n["type"] == "step" and n["seq"] == 1)["resolutionStatus"] == "unverified"


def test_invalid_enum_is_coerced_with_a_warning(build, tmp_path):
    ext = claims_extraction()
    ext["integrations"][0]["pathHint"] = "carrier-pigeon"
    slug, _ = build("Expense Claims", CLAIMS_BRD, ext)
    graph, _ = load(tmp_path, slug)
    assert next(n for n in graph["nodes"] if n["type"] == "integration")["pathHint"] == "service-bean"


def test_existing_graph_is_not_overwritten_when_sources_are_fresh(build, tmp_path):
    slug, brd = build("Ticket Triage", TRIAGE_BRD, triage_extraction())
    res = run_tool("doc_to_graph.py", "--sources", brd, "--project-name", "Ticket Triage", "--dry-run", cwd=tmp_path)
    assert res.returncode == 0 and "fresh" in res.stdout.lower()


def test_generic_project_names_are_refused(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    brd = tmp_path / "b.md"
    brd.write_text("The user must act.", encoding="utf-8")
    assert run_tool("doc_to_graph.py", "--sources", brd, "--project-name", "workflow-1", "--dry-run", cwd=tmp_path).returncode != 0


# ================================================================= graph_query
def test_query_staleness_detects_an_edited_source(claims, tmp_path):
    slug, _ = claims
    assert query(tmp_path, slug, "--check-staleness").stdout.strip() == "FRESH"
    (tmp_path / f"{slug}-brd.md").write_text(CLAIMS_BRD + " Changed.", encoding="utf-8")
    res = query(tmp_path, slug, "--check-staleness")
    assert res.returncode == 1 and "STALE" in res.stdout


def test_query_open_questions_filters_by_severity(claims, tmp_path):
    res = query(tmp_path, claims[0], "open-questions", "--filter", "severity=blocking")
    assert res.returncode == 0 and "Q1" in res.stdout and "Q2" in res.stdout
    assert "No open questions" in query(tmp_path, claims[0], "open-questions", "--filter", "severity=informational").stdout


def test_phase1_pending_gates_on_integration_bindings(claims, tmp_path):
    slug, _ = claims
    res = query(tmp_path, slug, "phase1-pending", with_bindings=True)
    assert res.returncode == 0 and "PHASE1-COMPLETE" in res.stdout
    _, bindings = load(tmp_path, slug)
    del bindings["integrationBindings"][1]["handlerClass"], bindings["integrationBindings"][1]["taskName"]
    bindings["integrationBindings"].pop(0)
    save_bindings(tmp_path, slug, bindings)
    res = query(tmp_path, slug, "phase1-pending", with_bindings=True)
    assert res.returncode == 1 and "I1: no integrationBinding" in res.stdout and "no handlerClass" in res.stdout and "no taskName" in res.stdout


def test_effective_capability_flags_merge_overrides(claims, tmp_path):
    slug, _ = claims
    _, bindings = load(tmp_path, slug)
    bindings["capabilityOverrides"] = {"has.persistence": True, "has.dmn": False}
    save_bindings(tmp_path, slug, bindings)
    out = json.loads(query(tmp_path, slug, "effective-capability-flags", with_bindings=True).stdout)
    assert out["effective"]["has.persistence"] is True and out["effective"]["has.dmn"] is False and out["effective"]["has.userTasks"] is True


def test_unbound_steps_and_blocking_questions_gate_submission(claims, tmp_path):
    slug, _ = claims
    assert "SUBMISSION-READY" in query(tmp_path, slug, "unbound-steps", with_bindings=True).stdout
    _, bindings = load(tmp_path, slug)
    bindings["openQuestionResolutions"] = []
    save_bindings(tmp_path, slug, bindings)
    res = query(tmp_path, slug, "unbound-steps", with_bindings=True)
    assert res.returncode == 1 and "BLOCKED" in res.stdout
    bindings["stepBindings"].pop()
    save_bindings(tmp_path, slug, bindings)
    res = query(tmp_path, slug, "unbound-steps", with_bindings=True)
    assert res.returncode == 1 and "UNBOUND" in res.stdout and "R4" in res.stdout


def test_typed_listings_and_search(claims, tmp_path):
    slug, _ = claims
    assert "bank gateway" in query(tmp_path, slug, "integrations").stdout
    assert query(tmp_path, slug, "integrations", "--format", "ids-only").stdout.split() == ["I1", "I2"]
    assert json.loads(query(tmp_path, slug, "decisions", "--format", "json", "--filter", "classification=dmn").stdout)[0]["id"] == "D1"
    assert "Claimant" in query(tmp_path, slug, "actors").stdout and "Validate the claim" in query(tmp_path, slug, "steps").stdout
    assert query(tmp_path, slug, "integration-search", "--keyword", "bank", "--format", "ids-only").stdout.split() == ["I2"]
    assert query(tmp_path, slug, "integration-search").returncode == 1
    assert "No conflicting nodes" in query(tmp_path, slug, "conflicts").stdout
    assert json.loads(query(tmp_path, slug, "capabilities").stdout)["has.dmn"] is True
    assert "bank gateway" in query(tmp_path, slug, "integration-bindings", with_bindings=True).stdout


def test_summary_lists_nodes_flags_and_bindings(claims, tmp_path):
    out = query(tmp_path, claims[0], "summary", with_bindings=True).stdout
    assert "kogito" in out and "has.dmn" in out and "integrationBindings" in out


def test_test_coverage_reports_gaps_and_flows(claims, tmp_path):
    slug, _ = claims
    res = query(tmp_path, slug, "test-coverage", "--include-sequence-flows", with_bindings=True)
    assert res.returncode == 0 and "_f_yes" in res.stdout
    _, bindings = load(tmp_path, slug)
    bindings["testScenarios"].pop(0)
    save_bindings(tmp_path, slug, bindings)
    res = query(tmp_path, slug, "test-coverage", with_bindings=True)
    assert res.returncode == 1 and "R3" in res.stdout
    assert json.loads(query(tmp_path, slug, "test-coverage", "--format", "json", with_bindings=True).stdout)["uncoveredStepNodeIds"] == ["R3"]


def test_cross_file_queries_require_bindings(claims, tmp_path):
    res = query(tmp_path, claims[0], "phase1-pending")
    assert res.returncode == 1 and "requires --bindings" in res.stderr


# ================================================================= graph_check
def test_clean_project_passes_all_nine_checks(claims, tmp_path):
    slug, _ = claims
    res = check(tmp_path, slug)
    assert res.returncode == 0, res.stdout
    records = report(tmp_path, slug)
    assert sorted(records, key=str) == sorted([*range(1, 10), "3b", "9b"], key=str)
    assert {r["status"] for r in records.values()} == {"PASS"}
    assert [records[i]["name"] for i in range(1, 10)] == [
        "STALENESS", "STEP COVERAGE", "INTEGRATION COVERAGE", "REVERSE BPMN CHECK", "DECISION COVERAGE",
        "USER TASK COVERAGE", "TEST COVERAGE", "RUNTIME CONFORMANCE", "OPEN QUESTIONS"]
    assert all(set(r) >= {"name", "status", "detail"} and r["detail"] for r in records.values())


BREAKS = {
    "step element does not exist": (2, lambda b, s: rewrite(b / BPMN_REL, 'id="_validate"', 'id="_validated"')),
    "step bound with the wrong type": (2, lambda b, s: rewrite(b / BPMN_REL, '<bpmn2:serviceTask id="_validate"', '<bpmn2:scriptTask id="_validate"')),
    "bean method missing": (3, lambda b, s: rewrite(b / f"src/main/java/{PKG_PATH}/ClaimService.java", "validate", "check")),
    "bean class missing": (3, lambda b, s: (b / f"src/main/java/{PKG_PATH}/ClaimService.java").unlink()),
    "handler not registered": (3, lambda b, s: rewrite(b / f"src/main/java/{PKG_PATH}/HandlerConfig.java", 'register("PayTask"', 'register("OtherTask"')),
    "task name differs from binding": (3, lambda b, s: rewrite(b / BPMN_REL, 'drools:taskName="PayTask"', 'drools:taskName="PayOther"')),
    "task not traced to a binding": (4, lambda b, s: rewrite(b / BPMN_REL, '<bpmn2:endEvent id="_end"', '<bpmn2:scriptTask id="_extra" name="Extra"/><bpmn2:endEvent id="_end"')),
    "dmn namespace differs": (5, lambda b, s: rewrite(b / "src/main/resources/limits.dmn", "http://example.org/limits", "http://example.org/other")),
    "dmn input not passed": (5, lambda b, s: rewrite(b / "src/main/resources/limits.dmn", '<dmn:inputData id="_amount" name="amount"/>',
                                                     '<dmn:inputData id="_amount" name="amount"/><dmn:inputData id="_age" name="age"/>')),
    "gateway binding on a task": (5, lambda b, s: rewrite(b.parent / "requirements" / f"{s}-design-bindings.json", '"bpmnElementId": "_needsApproval"', '"bpmnElementId": "_pay"')),
    "user task has no owner": (6, lambda b, s: rewrite(b / BPMN_REL, "<bpmn2:formalExpression>manager</bpmn2:formalExpression>", "<bpmn2:formalExpression></bpmn2:formalExpression>")),
    "flow not covered": (7, lambda b, s: rewrite(b.parent / "requirements" / f"{s}-design-bindings.json", '"_f_no", ', "")),
    "scenario failed": (7, lambda b, s: rewrite(b / f"target/surefire-reports/TEST-{PKG}.ClaimsTest.xml", 'name="approvedPath"/>', 'name="approvedPath"><failure message="x"/></testcase>')),
    "scenario not executed": (7, lambda b, s: rewrite(b / f"target/surefire-reports/TEST-{PKG}.ClaimsTest.xml", 'name="smallPath"', 'name="other"')),
    "test method missing": (7, lambda b, s: rewrite(b / f"src/test/java/{PKG_PATH}/ClaimsTest.java", "void smallPath", "void renamed")),
    "999-snapshot": (8, lambda b, s: rewrite(b / "pom.xml", "</project>", "<x>1.0-999-SNAPSHOT</x></project>")),
    "version differs from the standard": (8, lambda b, s: rewrite(b / "pom.xml", f"<kogito.version>{PINS['kogito']}<", "<kogito.version>0.0.1<")),
    "main class named Application": (8, lambda b, s: rewrite(b / APP_REL, "ClaimsApplication", "Application")),
    "scan packages miss kogito": (8, lambda b, s: rewrite(b / APP_REL, '"org.kie.kogito.**", ', "")),
    "scan packages miss a process package": (8, lambda b, s: rewrite(b / BPMN_REL, f'drools:packageName="{PKG}"', 'drools:packageName="com.other.flows"')),
    "blocking question unresolved": (9, lambda b, s: rewrite(b.parent / "requirements" / f"{s}-design-bindings.json", '"questionNodeId": "Q2"', '"questionNodeId": "Q9"')),
}


@pytest.mark.parametrize("name", sorted(BREAKS))
def test_broken_project_fails_the_right_check(name, claims, tmp_path):
    slug, _ = claims
    number, mutate = BREAKS[name]
    mutate(backend(tmp_path, slug), slug)
    res = check(tmp_path, slug)
    assert res.returncode == 1, res.stdout
    assert report(tmp_path, slug)[number]["status"] == "ERROR", f"{name}: expected check {number} to fail\n{res.stdout}"


def test_code_phase_is_green_with_a_failing_scenario_and_the_tests_phase_fails_it(claims, tmp_path):
    slug, _ = claims
    be = backend(tmp_path, slug)
    rewrite(be / f"target/surefire-reports/TEST-{PKG}.ClaimsTest.xml", 'name="approvedPath"/>', 'name="approvedPath"><failure message="x"/></testcase>')
    project = tmp_path / "projects" / slug
    tests_report = project / f"{slug}-graph-check-tests-report.jsonl"
    code = check(tmp_path, slug, "--phase", "code")
    assert code.returncode == 0, code.stdout
    assert sorted(report(tmp_path, slug), key=str) == sorted([*range(1, 10), "3b", "9b"], key=str) and report(tmp_path, slug)[7]["name"] == "TEST COVERAGE"
    assert not tests_report.exists()
    tests = check(tmp_path, slug, "--phase", "tests")
    assert tests.returncode == 1 and "approvedPath" in tests.stdout
    assert [(r["check"], r["name"], r["status"]) for r in map(json.loads, tests_report.read_text(encoding="utf-8").splitlines())] == [(7, "TEST EXECUTION", "ERROR")]
    check(tmp_path, slug, "--phase", "code")
    assert not tests_report.exists(), "changed code makes the tests report obsolete"


def test_duplicate_user_task_ids_across_processes_fail(claims, tmp_path):
    slug, _ = claims
    be = backend(tmp_path, slug)
    other = (be / BPMN_REL).read_text(encoding="utf-8").replace('id="expenseClaims"', 'id="expenseAudits"')
    (be / BPMN_REL).with_name("expenseAudits.bpmn").write_text(other, encoding="utf-8")
    res = check(tmp_path, slug)
    assert res.returncode == 1
    assert report(tmp_path, slug)[6]["status"] == "ERROR" and "used 2 times" in res.stdout


def test_duplicate_process_ids_fail_the_reverse_check(claims, tmp_path):
    slug, _ = claims
    be = backend(tmp_path, slug)
    shutil.copy(be / BPMN_REL, (be / BPMN_REL).with_name("copy.bpmn"))
    assert check(tmp_path, slug).returncode == 1
    assert report(tmp_path, slug)[4]["status"] == "ERROR"


def test_stale_requirement_source_fails_staleness(claims, tmp_path):
    slug, _ = claims
    (tmp_path / f"{slug}-brd.md").write_text(CLAIMS_BRD + " Changed.", encoding="utf-8")
    assert check(tmp_path, slug).returncode == 1
    assert report(tmp_path, slug)[1]["status"] == "ERROR"


def test_missing_step_binding_fails(claims, tmp_path):
    slug, _ = claims
    _, bindings = load(tmp_path, slug)
    bindings["stepBindings"].pop()
    save_bindings(tmp_path, slug, bindings)
    assert check(tmp_path, slug).returncode == 1
    assert report(tmp_path, slug)[2]["status"] == "ERROR"


def test_pending_step_and_missing_surefire_reports_only_warn(claims, tmp_path):
    slug, _ = claims
    _, bindings = load(tmp_path, slug)
    bindings["stepBindings"][3].update(status="pending-user-input", notes="awaiting answer")
    save_bindings(tmp_path, slug, bindings)
    shutil.rmtree(backend(tmp_path, slug) / "target")
    res = check(tmp_path, slug)
    assert res.returncode == 0, res.stdout
    records = report(tmp_path, slug)
    assert records[2]["status"] == "WARN" and records[7]["status"] == "WARN"


def test_quarkus_pom_is_judged_against_the_standard(claims, tmp_path):
    slug, _ = claims
    be = backend(tmp_path, slug)
    (be / "pom.xml").write_text(pom_xml("quarkus"), encoding="utf-8")
    (be / APP_REL).unlink()
    res = check(tmp_path, slug)
    assert res.returncode == 0, res.stdout
    rewrite(be / "pom.xml", f"<quarkus.platform.version>{PINS['quarkus']}<", "<quarkus.platform.version>1.0.0<")
    assert check(tmp_path, slug).returncode == 1


def test_wrong_port_only_warns(claims, tmp_path):
    slug, _ = claims
    (backend(tmp_path, slug) / "src/main/resources/application.properties").write_text("server.port=1\n", encoding="utf-8")
    res = check(tmp_path, slug)
    assert res.returncode == 0 and report(tmp_path, slug)[8]["status"] == "WARN"


def test_graph_outside_the_project_directory_is_rejected(claims, tmp_path):
    slug, _ = claims
    req = Path("projects") / slug / "requirements"
    res = run_tool("graph_check.py", "--req-graph", req / f"{slug}-req-graph.json", "--bindings", req / f"{slug}-design-bindings.json",
                   "--project", "elsewhere", cwd=tmp_path)
    assert res.returncode == 1 and "must be stored inside project directory" in res.stderr


def test_invalid_bindings_are_rejected_with_the_schema_error(claims, tmp_path):
    slug, _ = claims
    _, bindings = load(tmp_path, slug)
    bindings["integrationBindings"][0]["mechanism"] = "carrier-pigeon"
    save_bindings(tmp_path, slug, bindings)
    res = check(tmp_path, slug)
    assert res.returncode == 1 and "does not match the Kogito schema" in res.stderr


def test_missing_backend_fails_instead_of_passing(claims, tmp_path):
    slug, _ = claims
    shutil.rmtree(backend(tmp_path, slug))
    res = check(tmp_path, slug)
    assert res.returncode == 1
    assert report(tmp_path, slug)[2]["status"] == "ERROR"
