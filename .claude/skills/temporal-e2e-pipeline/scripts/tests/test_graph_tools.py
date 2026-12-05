"""Black-box tests for doc_to_graph.py, graph_query.py and graph_check.py (Temporal, schema v1.0)."""
import json
import re
import shutil
from pathlib import Path

import pytest

import graph_common as gc
from tfixtures import (RENEWAL_BRD, TRIAGE_BRD, load, renewal_extraction, run_tool, save_bindings,
                      triage_extraction, write_files)

# ---------------------------------------------------------------- generated project: TypeScript SDK
TS_FILES = {
    "src/workflows/renewal.ts": """import { proxyActivities, defineSignal, defineQuery, setHandler, sleep, condition } from '@temporalio/workflow';
import type * as activities from '../activities';
const { chargeCard, refundPayment, sendEmail, persistRecord } = proxyActivities<typeof activities>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 3 },
});
export const approveDiscount = defineSignal<[boolean]>('approveDiscount');
export const getRenewalStatus = defineQuery<string>('getRenewalStatus');
export async function SubscriptionRenewalWorkflow(input: { renewalId: string }): Promise<string> {
  let approved = false;
  setHandler(approveDiscount, (v) => { approved = v; });
  setHandler(getRenewalStatus, () => (approved ? 'approved' : 'pending'));
  await chargeCard(input.renewalId);
  await condition(() => approved, '3 days');
  await persistRecord(input.renewalId);
  await sleep('7 days');
  await sendEmail(input.renewalId);
  await refundPayment(input.renewalId);
  return 'done';
}
""",
    "src/activities/index.ts": """export async function chargeCard(id: string): Promise<void> {}
export async function refundPayment(id: string): Promise<void> {}
export async function sendEmail(id: string): Promise<void> {}
export async function persistRecord(id: string): Promise<void> {}
""",
    "src/worker.ts": "export const taskQueue = 'billing-tasks';\n",
    "src/client.ts": "export const create = (client: any) => client.schedule.create({ scheduleId: 'weekly' });\n",
    "src/tests/renewal.test.ts": "test('renewal', () => {});\n",
    "db/migrations/V1__renewals.sql": "CREATE TABLE renewals (id text primary key);\n",
}


def renewal_bindings(base):
    b = dict(base)
    b["meta"] = {**base["meta"], "targetSDK": "typescript"}
    src = "src/activities/index.ts"
    retry = {"maximumAttempts": 3, "initialInterval": "1s", "backoffCoefficient": 2.0, "maximumInterval": "10s"}
    b["workflowBindings"] = [{"workflowType": "SubscriptionRenewalWorkflow", "workflowId": "renewal-${renewalId}", "taskQueue": "billing-tasks",
                              "inputInterface": "RenewalInput", "returnInterface": "string", "isChildWorkflow": False,
                              "sourceFile": "src/workflows/renewal.ts"}]
    b["activityBindings"] = [
        {"activityNodeId": f"ACT{i}", "activityType": t, "taskQueue": "billing-tasks", "startToCloseTimeout": "30s", "retryPolicy": retry,
         "isLocalActivity": False, "idempotencyKey": "${workflowId}-${activityId}", "status": "bound", "sourceFile": src,
         "decisionRationale": "Calls an external system"}
        for i, t in enumerate(["chargeCard", "refundPayment", "sendEmail", "persistRecord"], 1)]
    b["interactionBindings"] = [
        {"interactionNodeId": "INT1", "name": "approveDiscount", "kind": "signal", "payloadType": "boolean", "returnType": "void", "handlerFunction": "approveDiscount"},
        {"interactionNodeId": "INT2", "name": "getRenewalStatus", "kind": "query", "payloadType": "void", "returnType": "string", "handlerFunction": "getRenewalStatus"}]
    b["timerBindings"] = [
        {"timerNodeId": "TMR1", "mechanism": "condition-timeout", "workflowType": "SubscriptionRenewalWorkflow", "duration": "3 days"},
        {"timerNodeId": "TMR2", "mechanism": "schedule", "workflowType": "SubscriptionRenewalWorkflow", "cron": "0 9 * * 1"}]
    b["compensationBindings"] = [{"compensationNodeId": "SAGA1", "compensatesActivityNodeIds": ["ACT1"], "compensationActivityType": "refundPayment", "order": "reverse"}]
    b["entityBindings"] = [{"entityNodeId": "ENT1", "table": "renewals", "migrationFile": "db/migrations/V1__renewals.sql"}]
    kinds = {"R1": ("activity", "chargeCard"), "R2": ("activity", "refundPayment"), "R3": ("signal", "approveDiscount"),
             "R4": ("activity", "persistRecord"), "R5": ("query", "getRenewalStatus"), "R6": ("activity", "sendEmail")}
    b["stepBindings"] = [{"stepNodeId": s, "implementationType": k, "boundTarget": t, "status": "bound"} for s, (k, t) in kinds.items()]
    b["openQuestionResolutions"] = [{"questionNodeId": q, "resolution": "Fixed 12-month term", "kind": "assumption", "resolvedAt": "2026-01-01", "resolvedBy": "user"}
                                    for q in ("Q1", "Q2")]
    b["testScenarios"] = [{"scenarioId": "TS-1", "description": "happy path", "testType": "time-skipping",
                           "coveredStepNodeIds": [f"R{i}" for i in range(1, 7)], "coveredActivityNodeIds": [f"ACT{i}" for i in range(1, 5)],
                           "coveredInteractionNodeIds": ["INT1", "INT2"], "coveredTimerNodeIds": ["TMR1", "TMR2"],
                           "inputPayload": {"renewalId": "R-1"}, "expectedOutcome": "done"},
                          {"scenarioId": "TS-2", "description": "replay", "testType": "replay", "coveredStepNodeIds": ["R1"],
                           "inputPayload": {}, "expectedOutcome": "history replays"}]
    return b


@pytest.fixture
def renewal(build, tmp_path):
    slug, _ = build("Subscription Renewal", RENEWAL_BRD, renewal_extraction())
    graph, bindings = load(tmp_path, slug)
    save_bindings(tmp_path, slug, renewal_bindings(bindings))
    write_files(tmp_path / "projects" / slug, TS_FILES)
    return slug, graph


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


# ================================================================= doc_to_graph
def test_semantic_extraction_builds_typed_graph(renewal):
    _, graph = renewal
    by_type = {}
    for n in graph["nodes"]:
        by_type[n["type"]] = by_type.get(n["type"], 0) + 1
    assert by_type == {"actor": 3, "step": 6, "activity": 4, "interaction": 2, "timer": 2, "compensation": 1,
                       "decision": 1, "entity": 1, "open-question": 2}
    assert graph["meta"]["engine"] == "temporal" and graph["meta"]["schemaVersion"] == "1.0"


def test_capability_flags_are_derived_from_nodes(renewal):
    flags = renewal[1]["capabilityFlags"]
    assert {k for k, v in flags.items() if v} == {"has.activities", "has.signals", "has.queries", "has.timers", "has.schedules",
                                                   "has.sagaCompensation", "has.humanInTheLoop", "has.persistence", "has.versioning"}


def test_edges_come_from_explicit_references(renewal):
    edges = {(e["from"], e["to"], e["rel"]) for e in renewal[1]["edges"]}
    assert ("R1", "ACT1", "executes-activity") in edges
    assert ("R3", "INT1", "handled-by-interaction") in edges
    assert ("R3", "TMR1", "has-timer") in edges
    assert ("ACT1", "SAGA1", "compensated-by") in edges
    assert ("R4", "ENT1", "persists-entity") in edges
    assert ("R2", "R1", "depends-on") in edges
    assert all(e["from"] != e["to"] for e in renewal[1]["edges"])


def test_blocked_decision_raises_a_blocking_question(renewal):
    questions = [n for n in renewal[1]["nodes"] if n["type"] == "open-question"]
    assert any("D1" in q["text"] and q["severity"] == "blocking" for q in questions)


def test_ids_are_dense_and_unique(renewal):
    ids = [n["id"] for n in renewal[1]["nodes"]]
    assert len(ids) == len(set(ids))
    assert {n["id"] for n in renewal[1]["nodes"] if n["type"] == "step"} == {f"R{i}" for i in range(1, 7)}


def test_generic_across_domains_and_sdks(build, tmp_path):
    slug, _ = build("Ticket Triage", TRIAGE_BRD, triage_extraction())
    graph, _ = load(tmp_path, slug)
    assert {k for k, v in graph["capabilityFlags"].items() if v} == {"has.activities", "has.updates", "has.humanInTheLoop"}


def test_dry_run_heuristics_validate_against_schema(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    brd = tmp_path / "brd.md"
    brd.write_text("The user must submit a form. The system will notify the manager within 2 days. The owner is unclear.", encoding="utf-8")
    res = run_tool("doc_to_graph.py", "--sources", brd, "--project-name", "Form Submission", "--dry-run", cwd=tmp_path)
    assert res.returncode == 0, res.stdout + res.stderr
    assert "Schema: OK" in res.stdout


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
    step = next(n for n in graph["nodes"] if n["type"] == "step" and n["seq"] == 1)
    assert step["resolutionStatus"] == "unverified"


def test_invalid_enum_is_coerced_with_a_warning(build, tmp_path):
    ext = triage_extraction()
    ext["activities"][0]["sideEffect"] = "telepathy"
    slug, _ = build("Ticket Triage", TRIAGE_BRD, ext)
    graph, _ = load(tmp_path, slug)
    assert next(n for n in graph["nodes"] if n["type"] == "activity")["sideEffect"] == "external-call"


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
def test_query_staleness_detects_an_edited_source(renewal, tmp_path):
    slug, _ = renewal
    assert query(tmp_path, slug, "--check-staleness").stdout.strip() == "FRESH"
    brd = tmp_path / f"{slug}-brd.md"
    brd.write_text(RENEWAL_BRD + " Added.", encoding="utf-8")
    out = query(tmp_path, slug, "--check-staleness")
    assert out.returncode == 1 and "CHANGED" in out.stdout


def test_phase1_pending_gate(build, tmp_path):
    slug, _ = build("Subscription Renewal", RENEWAL_BRD, renewal_extraction())
    res = query(tmp_path, slug, "phase1-pending", with_bindings=True)
    assert res.returncode == 1 and "no activityBinding" in res.stdout
    graph, bindings = load(tmp_path, slug)
    save_bindings(tmp_path, slug, renewal_bindings(bindings))
    assert query(tmp_path, slug, "phase1-pending", with_bindings=True).returncode == 0


def test_phase1_requires_timeout_retry_and_rationale(renewal, tmp_path):
    slug, _ = renewal
    graph, bindings = load(tmp_path, slug)
    del bindings["activityBindings"][0]["startToCloseTimeout"]
    bindings["activityBindings"][1]["retryPolicy"] = {}
    bindings["activityBindings"][2]["decisionRationale"] = ""
    save_bindings(tmp_path, slug, bindings)
    out = query(tmp_path, slug, "phase1-pending", with_bindings=True)
    assert out.returncode == 1
    assert "no startToCloseTimeout" in out.stdout and "no retryPolicy" in out.stdout and "no decisionRationale" in out.stdout


def test_unbound_steps_and_blocking_question_gate(build, tmp_path):
    slug, _ = build("Subscription Renewal", RENEWAL_BRD, renewal_extraction())
    assert "UNBOUND" in query(tmp_path, slug, "unbound-steps", with_bindings=True).stdout
    graph, bindings = load(tmp_path, slug)
    full = renewal_bindings(bindings)
    resolutions = full.pop("openQuestionResolutions")
    full["openQuestionResolutions"] = []
    save_bindings(tmp_path, slug, full)
    blocked = query(tmp_path, slug, "unbound-steps", with_bindings=True)
    assert blocked.returncode == 1 and "BLOCKED" in blocked.stdout
    full["openQuestionResolutions"] = resolutions
    save_bindings(tmp_path, slug, full)
    assert query(tmp_path, slug, "unbound-steps", with_bindings=True).returncode == 0


def test_effective_flags_apply_overrides(renewal, tmp_path):
    slug, _ = renewal
    graph, bindings = load(tmp_path, slug)
    bindings["capabilityOverrides"] = {"has.childWorkflows": True}
    save_bindings(tmp_path, slug, bindings)
    out = json.loads(query(tmp_path, slug, "effective-capability-flags", with_bindings=True).stdout)
    assert out["effective"]["has.childWorkflows"] is True and out["layer1_req_graph"]["has.childWorkflows"] is False


def test_test_coverage_reports_gaps(renewal, tmp_path):
    slug, _ = renewal
    assert query(tmp_path, slug, "test-coverage", with_bindings=True).returncode == 0
    graph, bindings = load(tmp_path, slug)
    bindings["testScenarios"][0]["coveredTimerNodeIds"] = ["TMR1"]
    save_bindings(tmp_path, slug, bindings)
    out = query(tmp_path, slug, "test-coverage", with_bindings=True)
    assert out.returncode == 1 and "UNCOVERED TIMERS" in out.stdout and "TMR2" in out.stdout


@pytest.mark.parametrize("command", ["actors", "steps", "activities", "interactions", "timers", "compensations", "decisions", "entities",
                                     "open-questions", "capabilities", "ai-hints", "conflicts", "summary"])
def test_every_listing_command_runs(renewal, tmp_path, command):
    assert query(tmp_path, renewal[0], command).returncode == 0


def test_activity_search_and_json_format(renewal, tmp_path):
    out = query(tmp_path, renewal[0], "activity-search", "--keyword", "payment", "--format", "ids-only")
    assert sorted(out.stdout.split()) == ["ACT1", "ACT2"]


def test_bindings_are_required_for_cross_file_queries(renewal, tmp_path):
    assert query(tmp_path, renewal[0], "unbound-steps").returncode == 1


# ================================================================= graph_check (TypeScript)
def test_complete_typescript_project_passes_every_check(renewal, tmp_path):
    slug, _ = renewal
    res = check(tmp_path, slug)
    assert res.returncode == 0, res.stdout
    report = [json.loads(line) for line in (tmp_path / "projects" / slug / f"{slug}-graph-check-report.jsonl").read_text().splitlines()]
    assert [r["check"] for r in report] == [1, 2, 3, "3b", *range(4, 11)]
    assert all(r["status"] in ("PASS", "WARN") for r in report)


def test_check_flags_a_missing_activity_definition(renewal, tmp_path):
    slug, _ = renewal
    p = tmp_path / "projects" / slug / "src/activities/index.ts"
    p.write_text(p.read_text().replace("export async function refundPayment(id: string): Promise<void> {}\n", ""))
    out = check(tmp_path, slug)
    assert out.returncode == 1 and "refundPayment is not defined" in out.stdout


def test_check_flags_a_missing_timeout_in_code(renewal, tmp_path):
    slug, _ = renewal
    p = tmp_path / "projects" / slug / "src/workflows/renewal.ts"
    p.write_text(p.read_text().replace("  startToCloseTimeout: '30 seconds',\n", ""))
    assert "No activity timeout" in check(tmp_path, slug).stdout


def test_check_flags_an_unwired_task_queue(renewal, tmp_path):
    slug, _ = renewal
    (tmp_path / "projects" / slug / "src/worker.ts").write_text("export const taskQueue = 'other';\n")
    assert "Task queue 'billing-tasks' is not referenced" in check(tmp_path, slug).stdout


def test_check_flags_code_activities_without_a_binding(renewal, tmp_path):
    slug, _ = renewal
    p = tmp_path / "projects" / slug / "src/activities/index.ts"
    p.write_text(p.read_text() + "export async function secretSideEffect(): Promise<void> {}\n")
    assert "'secretsideeffect' exists in code but has no design binding" in check(tmp_path, slug).stdout


def test_check_flags_a_missing_signal_handler(renewal, tmp_path):
    slug, _ = renewal
    p = tmp_path / "projects" / slug / "src/workflows/renewal.ts"
    p.write_text(p.read_text().replace("defineSignal<[boolean]>('approveDiscount')", "undefined"))
    assert "approveDiscount" in check(tmp_path, slug).stdout and check(tmp_path, slug).returncode == 1


def test_check_flags_missing_migrations_when_persistence_is_required(renewal, tmp_path):
    slug, _ = renewal
    shutil.rmtree(tmp_path / "projects" / slug / "db")
    out = check(tmp_path, slug)
    assert out.returncode == 1 and "migration file not found" in out.stdout


def test_check_blocks_on_unresolved_blocking_questions(renewal, tmp_path):
    slug, _ = renewal
    graph, bindings = load(tmp_path, slug)
    bindings["openQuestionResolutions"] = []
    save_bindings(tmp_path, slug, bindings)
    assert "Blocking open question" in check(tmp_path, slug).stdout


def test_check_verifies_scenarios_actually_passed(renewal, tmp_path):
    slug, _ = renewal
    results = tmp_path / "projects" / slug / f"{slug}-test-results.json"
    results.write_text(json.dumps({"results": {"TS-1": "passed", "TS-2": "failed"}}))
    out = check(tmp_path, slug)
    assert out.returncode == 1 and "TS-2 did not pass" in out.stdout
    results.write_text(json.dumps({"results": {"TS-1": "passed"}}))
    assert "no entry in the executed test results" in check(tmp_path, slug).stdout


def test_code_phase_is_green_without_executed_tests_and_the_tests_phase_judges_execution(renewal, tmp_path):
    slug, _ = renewal
    project = tmp_path / "projects" / slug
    code_report, tests_report = project / f"{slug}-graph-check-report.jsonl", project / f"{slug}-graph-check-tests-report.jsonl"
    (project / f"{slug}-test-results.json").write_text(json.dumps({"results": {"TS-1": "passed", "TS-2": "failed"}}))
    code = check(tmp_path, slug, "--phase", "code")
    assert code.returncode == 0 and "did not pass" not in code.stdout, code.stdout
    assert [r["check"] for r in map(json.loads, code_report.read_text().splitlines())] == [1, 2, 3, "3b", *range(4, 11)]
    assert not tests_report.exists()
    tests = check(tmp_path, slug, "--phase", "tests")
    assert tests.returncode == 1 and "TS-2 did not pass" in tests.stdout
    assert [(r["name"], r["status"]) for r in map(json.loads, tests_report.read_text().splitlines())] == [("TEST EXECUTION", "ERROR")]
    assert len(code_report.read_text().splitlines()) == 11, "the tests phase leaves the code report alone"
    (project / f"{slug}-test-results.json").write_text(json.dumps({"results": {"TS-1": "passed", "TS-2": "passed"}}))
    assert check(tmp_path, slug, "--phase", "tests").returncode == 0
    check(tmp_path, slug, "--phase", "code")
    assert not tests_report.exists(), "changed code makes the tests report obsolete"


def test_the_default_phase_is_the_complete_check_in_one_report(renewal, tmp_path):
    slug, _ = renewal
    project = tmp_path / "projects" / slug
    (project / f"{slug}-test-results.json").write_text(json.dumps({"results": {"TS-1": "passed", "TS-2": "failed"}}))
    out = check(tmp_path, slug)
    assert out.returncode == 1 and "TS-2 did not pass" in out.stdout
    assert not (project / f"{slug}-graph-check-tests-report.jsonl").exists()


def test_check_rejects_a_stale_requirement_source(renewal, tmp_path):
    slug, _ = renewal
    (tmp_path / f"{slug}-brd.md").write_text(RENEWAL_BRD + " Tampered.", encoding="utf-8")
    assert "CHANGED" in check(tmp_path, slug).stdout


def test_check_requires_a_governance_report_for_ai_agents(renewal, tmp_path):
    slug, _ = renewal
    graph, bindings = load(tmp_path, slug)
    bindings["capabilityOverrides"] = {"has.aiAgentSubprocess": True}
    save_bindings(tmp_path, slug, bindings)
    assert "Governance report not found" in check(tmp_path, slug).stdout
    report = tmp_path / "projects" / slug / f"{slug}-governance-report.json"
    report.write_text(json.dumps({"violations": [{"ruleId": "GOV-02", "severity": "CRITICAL", "location": "src/agent.ts:1", "detail": "unbounded"}],
                                  "passedRules": [f"GOV-0{i}: ok" for i in (1, 3, 4, 5, 6)]}))
    assert "GOV-02 CRITICAL" in check(tmp_path, slug).stdout
    report.write_text(json.dumps({"violations": [], "passedRules": [f"GOV-0{i}: ok" for i in range(1, 7)]}))
    assert check(tmp_path, slug).returncode == 0


def test_check_refuses_artifacts_outside_the_project(renewal, tmp_path):
    slug, _ = renewal
    res = run_tool("graph_check.py", "--req-graph", Path("projects") / slug / "requirements" / f"{slug}-req-graph.json", "--bindings",
                   tmp_path / "elsewhere.json", "--project", Path("projects") / slug, cwd=tmp_path)
    assert res.returncode == 1 and "must be stored inside project directory" in res.stderr


# ================================================================= graph_check (Python SDK)
PY_FILES = {
    "workflows/ticket.py": """from temporalio import workflow
@workflow.defn
class TicketTriageWorkflow:
    @workflow.run
    async def run(self, ticket_id: str) -> str:
        return await workflow.execute_activity("escalate_ticket", ticket_id, start_to_close_timeout=None)

    @workflow.update
    async def review_ticket(self, decision: str) -> bool:
        return True

    @review_ticket.validator
    def validate_review(self, decision: str) -> None: ...
""",
    "activities/escalate.py": "from temporalio import activity\n@activity.defn\nasync def escalate_ticket(ticket_id: str) -> None:\n    pass\n",
    "worker.py": "TASK_QUEUE = 'triage-tasks'\n",
    "tests/test_ticket.py": "def test_ticket(): pass\n",
}


def test_python_sdk_project_passes(build, tmp_path):
    slug, _ = build("Ticket Triage", TRIAGE_BRD, triage_extraction())
    graph, b = load(tmp_path, slug)
    b["meta"]["targetSDK"] = "python"
    b["workflowBindings"] = [{"workflowType": "TicketTriageWorkflow", "workflowId": "ticket-${id}", "taskQueue": "triage-tasks",
                              "inputInterface": "str", "returnInterface": "str", "isChildWorkflow": False, "sourceFile": "workflows/ticket.py"}]
    b["activityBindings"] = [{"activityNodeId": "ACT1", "activityType": "escalate_ticket", "taskQueue": "triage-tasks", "startToCloseTimeout": "10s",
                              "retryPolicy": {"maximumAttempts": 3}, "isLocalActivity": False, "idempotencyKey": "${ticketId}", "status": "bound",
                              "sourceFile": "activities/escalate.py", "decisionRationale": "writes to ticketing"}]
    b["interactionBindings"] = [{"interactionNodeId": "INT1", "name": "review_ticket", "kind": "update", "payloadType": "str", "returnType": "bool",
                                 "handlerFunction": "review_ticket", "validatorFunction": "validate_review"}]
    b["stepBindings"] = [{"stepNodeId": "R1", "implementationType": "update", "boundTarget": "review_ticket", "status": "bound"},
                         {"stepNodeId": "R2", "implementationType": "activity", "boundTarget": "escalate_ticket", "status": "bound"}]
    b["testScenarios"] = [{"scenarioId": "TS-1", "description": "escalates", "testType": "unit-mocked", "coveredStepNodeIds": ["R1", "R2"],
                           "coveredActivityNodeIds": ["ACT1"], "coveredInteractionNodeIds": ["INT1"], "inputPayload": {}, "expectedOutcome": "escalated"}]
    save_bindings(tmp_path, slug, b)
    write_files(tmp_path / "projects" / slug, PY_FILES)
    out = check(tmp_path, slug)
    assert out.returncode == 0, out.stdout


def test_normalisation_helpers():
    assert gc.slugify_project_name("Money  Transfer!") == "money-transfer"
    assert re.fullmatch(r"[0-9a-f]{64}", gc.sha256_file(Path(__file__)))
