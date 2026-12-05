"""
graph_check.py  --  Stage 8: 10-direction bidirectional traceability validator (Temporal, schema v1.0)

Verifies that requirements, design decisions, generated code and tests agree, for any SDK
(TypeScript, Python, Java, Go). Source scanning is identifier- and idiom-based: a check fails
only on evidence of a gap, and warns when the code shape cannot be judged.

Usage:
    python .claude/skills/temporal-e2e-pipeline/scripts/graph_check.py \
      --req-graph projects/<slug>/requirements/<slug>-req-graph.json \
      --bindings  projects/<slug>/requirements/<slug>-design-bindings.json \
      --project   <slug>

Checks:
  [1]  STALENESS            requirement sources re-hashed against the graph
  [2]  STEP COVERAGE        every step bound to a workflow / activity / handler / timer / child workflow
  [3]  ACTIVITY COVERAGE    every activity bound, defined in code, with timeouts; compensations wired
  [4]  WORKFLOW & QUEUE     workflows defined in code, task queues wired, timers bound to an SDK mechanism
  [5]  INTERACTIONS         every signal / query / update bound and handled in workflow code
  [6]  REVERSE CODE CHECK   every activity and handler found in code has a design binding
  [7]  PERSISTENCE          entities bound to tables and migrations (when has.persistence)
  [8]  TEST COVERAGE        every step / activity / interaction / timer covered (code phase); scenarios actually executed and passed (tests phase)
  [9]  AI GOVERNANCE        governance report GOV-01..GOV-06 clean (when has.aiAgentSubprocess)
  [9b] LLM FALLBACK         provider failover in code: non-retryable quota failure, durable wait, alert, one key name per provider, no key in source
  [10] OPEN QUESTIONS       blocking unresolved = ERROR; informational = WARNING

Output:  <project>/<slug>-graph-check-report.jsonl   (one JSON record per check; the code phase)
         <project>/<slug>-graph-check-tests-report.jsonl   (the test-execution direction; the tests phase)
Exit code: 1 on any ERROR, 0 on WARN-only or clean.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import graph_common as gc  # noqa: E402
import project_paths as pp  # noqa: E402

GOVERNANCE_RULE_IDS = {f"GOV-0{i}" for i in range(1, 7)}
SKIP_DIRS = {"node_modules", "dist", "build", ".git", "__pycache__", "venv", ".venv", "target", "frontend", "requirements",
             pp.DOCS_DIR, pp.STATE_DIR, "coverage", ".idea", ".vscode", "vendor"}
CODE_EXTS = {".ts", ".js", ".py", ".java", ".go"}
TEST_RE = re.compile(r"(\.test\.|\.spec\.|_test\.|(^|[/\\])test_|[/\\]tests?[/\\]|__tests__|Test\.java$|Tests\.java$)")

# SDK idioms (any language). Each is searched in source text.
WORKFLOW_IDIOM = re.compile(r"@temporalio/workflow|@workflow\.defn|@WorkflowInterface|workflow\.Context|io\.temporal\.workflow")
SLEEP_IDIOM = re.compile(r"\bsleep\s*\(|Workflow\.sleep|workflow\.Sleep|NewTimer|asyncio\.sleep")
CONDITION_IDIOM = re.compile(r"\bcondition\s*\(|wait_condition|Workflow\.await|AwaitWithTimeout")
SCHEDULE_IDIOM = re.compile(r"[Ss]chedule(?:Client|\.create|s\.create)|create_schedule|ScheduleHandle|schedule\.create|ScheduleOptions|cronSchedule|cron_schedule|CronSchedule")
TIMEOUT_IDIOM = re.compile(r"startToCloseTimeout|start_to_close_timeout|StartToCloseTimeout|setStartToCloseTimeout|scheduleToCloseTimeout|schedule_to_close_timeout|ScheduleToCloseTimeout")
CHILD_IDIOM = re.compile(r"startChild|executeChild|start_child_workflow|execute_child_workflow|newChildWorkflowStub|ExecuteChildWorkflow")

_KEYWORDS = {"if", "for", "while", "switch", "catch", "function", "return", "constructor", "super", "new", "await"}


def norm(name: str) -> str:
    """Case/underscore-insensitive identifier key, so ChargeCard == chargeCard == charge_card."""
    return re.sub(r"[^a-z0-9]", "", (name or "").lower())


def tokens(text: str) -> set[str]:
    return {norm(t) for t in re.findall(r"[A-Za-z_][A-Za-z0-9_]*", text)}


class Project:
    """Source files of the generated project, read once."""

    def __init__(self, root: Path):
        self.root = root
        self.files: dict[Path, str] = {}
        for p in root.rglob("*"):
            if p.is_file() and p.suffix in CODE_EXTS and not (set(p.relative_to(root).parts[:-1]) & SKIP_DIRS):
                try:
                    self.files[p] = p.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue
        self.test_files = {p: t for p, t in self.files.items() if TEST_RE.search(str(p.relative_to(root)))}
        self.src_files = {p: t for p, t in self.files.items() if p not in self.test_files}
        self.workflow_files = {p: t for p, t in self.src_files.items() if WORKFLOW_IDIOM.search(t)}
        self._tok = {p: tokens(t) for p, t in self.src_files.items()}

    def rel(self, p: Path) -> str:
        return str(p.relative_to(self.root)).replace("\\", "/")

    def defines(self, name: str, files: dict | None = None) -> bool:
        key = norm(name)
        return any(key in self._tok[p] for p in (files if files is not None else self.src_files))

    def any_text(self, pattern: re.Pattern, files: dict | None = None) -> bool:
        return any(pattern.search(t) for t in (files if files is not None else self.src_files).values())

    def literal(self, value: str) -> bool:
        return any(value in t for t in self.src_files.values())

    def bound_file(self, rel: str) -> Path | None:
        p = self.root / rel
        return p if p.exists() else None


def code_activities(proj: Project) -> set[str]:
    """Activity names declared in code, using only precise per-SDK idioms."""
    found: set[str] = set()
    for p, t in proj.src_files.items():
        if p.suffix == ".py":
            found |= {norm(m) for m in re.findall(r"@activity\.defn[^\n]*\n\s*(?:async\s+)?def\s+(\w+)", t)}
        elif p.suffix == ".go":
            found |= {norm(m) for m in re.findall(r"func\s+(?:\(\w+\s+\*?\w+\)\s+)?([A-Z]\w+)\(\s*ctx\s+context\.Context", t)}
        elif p.suffix == ".java" and "@ActivityInterface" in t:
            found |= {norm(m) for m in re.findall(r"^\s*[\w<>\[\], ?]+\s+(\w+)\s*\([^)]*\)\s*;", t, re.M) if m not in _KEYWORDS}
        elif p.suffix in (".ts", ".js") and re.search(r"[\\/]activit", proj.rel(p), re.I):
            found |= {norm(m) for m in re.findall(r"export\s+(?:async\s+)?function\s+(\w+)", t)}
            found |= {norm(m) for m in re.findall(r"export\s+const\s+(\w+)\s*=\s*(?:async\s*)?(?:\(|function)", t)}
    return found


def code_handlers(proj: Project) -> dict[str, set[str]]:
    """Signal / query / update handler names declared in workflow code."""
    out = {"signal": set(), "query": set(), "update": set()}
    go_register = {"signal": "GetSignalChannel", "query": "SetQueryHandler", "update": "SetUpdateHandler"}
    for p, t in proj.workflow_files.items():
        for kind in out:
            out[kind] |= {norm(m) for m in re.findall(rf"define{kind.capitalize()}(?:<[^>]*>)?\(\s*['\"]([^'\"]+)['\"]", t)}
            out[kind] |= {norm(m) for m in re.findall(rf"@workflow\.{kind}[^\n]*\n\s*(?:async\s+)?def\s+(\w+)", t)}
            out[kind] |= {norm(m) for m in re.findall(rf"@{kind.capitalize()}Method[^\n]*\n\s*[\w<>\[\]]+\s+(\w+)\s*\(", t)}
            out[kind] |= {norm(m) for m in re.findall(rf"{go_register[kind]}\(\s*\w+\s*,\s*\"([^\"]+)\"", t)}
    return out


# ------------------------------------------------------------------ checks
def check_1(graph, r):
    r.begin(1, "STALENESS")
    problems = gc.check_staleness(graph)
    for p in problems:
        r.error(f"Source {p}")
    if not problems:
        r.ok(f"All {len(graph.get('meta', {}).get('sources', []))} source hash(es) verified")


def check_2(graph, bindings, r):
    r.begin(2, "STEP COVERAGE")
    acts = {norm(b["activityType"]) for b in bindings.get("activityBindings", [])}
    inter = {norm(x) for b in bindings.get("interactionBindings", []) for x in (b["name"], b["handlerFunction"])}
    wfs = {norm(b["workflowType"]) for b in bindings.get("workflowBindings", [])}
    children = {norm(b["workflowType"]) for b in bindings.get("workflowBindings", []) if b.get("isChildWorkflow")}
    bound = {b["stepNodeId"]: b for b in bindings.get("stepBindings", [])}
    steps = gc.nodes_of(graph, "step")
    for s in steps:
        b = bound.get(s["id"])
        if b is None:
            r.error(f"Step {s['id']} has no stepBindings entry")
            continue
        if b["status"] == "pending-user-input":
            r.warn(f"Step {s['id']} is pending-user-input", b.get("notes", ""))
            continue
        target, kind = norm(b.get("boundTarget", "")), b["implementationType"]
        if not target:
            r.error(f"Step {s['id']} is bound but boundTarget is empty")
        pool = {"activity": acts, "signal": inter, "query": inter, "update": inter, "child-workflow": children}.get(kind)
        if pool is not None and not any(t and t in target for t in pool):
            r.error(f"Step {s['id']} ({kind}) boundTarget '{b['boundTarget']}' matches no {kind} binding")
        if kind == "workflow-logic" and wfs and not any(w in target for w in wfs):
            r.warn(f"Step {s['id']} workflow-logic boundTarget '{b['boundTarget']}' names no workflowBinding")
    if not r.current["issues"]:
        r.ok(f"All {len(steps)} step(s) bound to a concrete target")


def check_3(graph, bindings, proj, r):
    r.begin(3, "ACTIVITY COVERAGE")
    by_node = {b["activityNodeId"]: b for b in bindings.get("activityBindings", [])}
    for n in gc.nodes_of(graph, "activity"):
        b = by_node.get(n["id"])
        if b is None:
            r.error(f"Activity node {n['id']} ('{n['label']}') has no activityBindings entry")
            continue
        if not (b.get("startToCloseTimeout") or b.get("scheduleToCloseTimeout")):
            r.error(f"Activity {b['activityType']} has no startToClose/scheduleToClose timeout")
        if not b.get("retryPolicy"):
            r.error(f"Activity {b['activityType']} has no retryPolicy")
        if n["idempotencyRequired"] and not b.get("idempotencyKey"):
            r.warn(f"Activity {b['activityType']} requires idempotency but binding has no idempotencyKey")
        if b["isLocalActivity"] and n["executionHint"] != "local":
            r.warn(f"Activity {b['activityType']} is bound local but the requirement did not mark it local")
        f = proj.bound_file(b["sourceFile"])
        if f is None:
            r.error(f"Activity {b['activityType']}: sourceFile not found: {b['sourceFile']}")
        elif norm(b["activityType"]) not in proj._tok.get(f, tokens(f.read_text(encoding="utf-8", errors="replace"))):
            r.error(f"Activity {b['activityType']} is not defined in {b['sourceFile']}")
    if bindings.get("activityBindings") and not proj.any_text(TIMEOUT_IDIOM):
        r.error("No activity timeout (startToCloseTimeout / scheduleToCloseTimeout) is set anywhere in source")
    by_comp = {b["compensationNodeId"]: b for b in bindings.get("compensationBindings", [])}
    act_node_ids = {n["id"] for n in gc.nodes_of(graph, "activity")}
    for n in gc.nodes_of(graph, "compensation"):
        b = by_comp.get(n["id"])
        if b is None:
            r.error(f"Compensation node {n['id']} ('{n['label']}') has no compensationBindings entry")
            continue
        if not proj.defines(b["compensationActivityType"]):
            r.error(f"Compensation activity {b['compensationActivityType']} is not defined in source")
        elif not proj.defines(b["compensationActivityType"], proj.workflow_files):
            r.warn(f"Compensation activity {b['compensationActivityType']} is never referenced from workflow code")
        for a in b["compensatesActivityNodeIds"]:
            if a not in act_node_ids:
                r.error(f"Compensation {n['id']} compensates unknown activity node {a}")
    if not r.current["issues"]:
        r.ok(f"{len(by_node)} activity binding(s) and {len(by_comp)} compensation(s) verified")


def check_3b(bindings, req_graph, r, key_file=None):
    """The person's recorded choices (Studio's signed file) against the activity and interaction bindings; nothing from another engine is accepted. The options
    are configuration/connector-options.json, profile temporal: a normal activity, a local activity or a signal."""
    r.begin("3b", "USER CHOICES")
    bound = {}
    for b in bindings.get("activityBindings", []):
        bound.setdefault(b["activityNodeId"], []).append("local-activity" if b["isLocalActivity"] else "activity")
    for b in bindings.get("interactionBindings", []):
        if b["kind"] in ("signal", "update"):
            bound.setdefault(b["interactionNodeId"], []).append("signal")
    errors = gc.check_recorded_choices(req_graph, "temporal", bound, key_file)
    for e in errors:
        r.error(e)
    if not errors:
        r.ok("The bindings match the person's recorded choices (or none were recorded)")


def check_4(graph, bindings, proj, r):
    r.begin(4, "WORKFLOW & QUEUE")
    wfs = bindings.get("workflowBindings", [])
    if not wfs:
        r.error("No workflowBindings defined")
    queues = set()
    for b in wfs:
        queues.add(b["taskQueue"])
        f = proj.bound_file(b["sourceFile"])
        if f is None:
            r.error(f"Workflow {b['workflowType']}: sourceFile not found: {b['sourceFile']}")
        elif norm(b["workflowType"]) not in tokens(f.read_text(encoding="utf-8", errors="replace")):
            r.error(f"Workflow {b['workflowType']} is not defined in {b['sourceFile']}")
        if b["isChildWorkflow"] and not b.get("parentWorkflowType"):
            r.warn(f"Child workflow {b['workflowType']} has no parentWorkflowType")
    for q in sorted(queues):
        if not proj.literal(q):
            r.error(f"Task queue '{q}' is not referenced by any worker/client source")
    if any(n["executionShape"] == "child-workflow" for n in gc.nodes_of(graph, "step")) and not proj.any_text(CHILD_IDIOM):
        r.error("Steps require child workflows but no child-workflow start/execute call exists in source")
    by_timer = {b["timerNodeId"]: b for b in bindings.get("timerBindings", [])}
    mech = {"sleep": SLEEP_IDIOM, "condition-timeout": CONDITION_IDIOM, "schedule": SCHEDULE_IDIOM, "activity-timeout": TIMEOUT_IDIOM}
    act_has_timeout = any(b.get("startToCloseTimeout") or b.get("scheduleToCloseTimeout") for b in bindings.get("activityBindings", []))
    for n in gc.nodes_of(graph, "timer"):
        b = by_timer.get(n["id"])
        if b is None:
            if n["timerKind"] == "timeout" and act_has_timeout:
                continue
            r.error(f"Timer node {n['id']} ('{n['label']}', {n['timerKind']}) has no timerBindings entry")
            continue
        if not proj.any_text(mech[b["mechanism"]]):
            r.error(f"Timer {n['id']} uses mechanism '{b['mechanism']}' but source has no matching SDK call")
    if not r.current["issues"]:
        r.ok(f"{len(wfs)} workflow(s), {len(queues)} task queue(s), {len(by_timer)} timer binding(s) verified")


def check_5(graph, bindings, proj, r):
    r.begin(5, "INTERACTIONS")
    by_node = {b["interactionNodeId"]: b for b in bindings.get("interactionBindings", [])}
    declared = code_handlers(proj)
    for n in gc.nodes_of(graph, "interaction"):
        b = by_node.get(n["id"])
        if b is None:
            r.error(f"Interaction node {n['id']} ('{n['label']}') has no interactionBindings entry")
            continue
        if b["kind"] != n["interactionKind"]:
            r.error(f"Interaction {n['id']} bound as {b['kind']} but the requirement is a {n['interactionKind']}")
        if n["validationRequired"] and b["kind"] != "update":
            r.warn(f"Interaction {n['id']} requires validation but is bound as {b['kind']} (an Update validates before accepting)")
        if b["kind"] == "update" and not b.get("validatorFunction"):
            r.warn(f"Update {b['name']} has no validatorFunction")
        if not ({norm(b["name"]), norm(b["handlerFunction"])} & declared[b["kind"]]):
            r.error(f"{b['kind'].capitalize()} handler '{b['handlerFunction']}' ('{b['name']}') is not declared in workflow code")
    if not r.current["issues"]:
        r.ok(f"{len(by_node)} interaction(s) bound and handled in workflow code")


def check_6(bindings, proj, r):
    r.begin(6, "REVERSE CODE CHECK")
    bound_acts = {norm(b["activityType"]) for b in bindings.get("activityBindings", [])}
    bound_acts |= {norm(b["compensationActivityType"]) for b in bindings.get("compensationBindings", [])}
    for name in sorted(code_activities(proj) - bound_acts):
        r.error(f"Activity '{name}' exists in code but has no design binding")
    bound_h = {norm(x) for b in bindings.get("interactionBindings", []) for x in (b["name"], b["handlerFunction"])}
    for kind, names in code_handlers(proj).items():
        for name in sorted(names - bound_h):
            r.error(f"{kind.capitalize()} handler '{name}' exists in workflow code but has no design binding")
    if not r.current["issues"]:
        r.ok("Every activity and handler found in code has a design binding")


def check_7(graph, bindings, proj, effective, r):
    r.begin(7, "PERSISTENCE")
    problem = gc.database_stages_skipped(graph, proj.root)
    if problem:
        r.error(problem)
    # The requirements graph is immutable; a bindings override cannot switch persistence off.
    if not (effective.get("has.persistence") or graph.get("capabilityFlags", {}).get("has.persistence")):
        r.ok("has.persistence=false — skipped")
        return
    by_node = {b["entityNodeId"]: b for b in bindings.get("entityBindings", [])}
    for n in gc.nodes_of(graph, "entity"):
        b = by_node.get(n["id"])
        if b is None:
            r.error(f"Entity node {n['id']} ('{n['label']}') has no entityBindings entry")
        elif b.get("migrationFile") and not (proj.root / b["migrationFile"]).exists():
            r.error(f"Entity {n['id']}: migration file not found: {b['migrationFile']}")
    sql = [p for p in proj.root.rglob("*") if p.is_file() and p.suffix in (".sql", ".prisma") and not (set(p.relative_to(proj.root).parts[:-1]) & SKIP_DIRS)]
    if not sql and not any((proj.root / d).exists() for d in ("db", "prisma", "migrations")):
        r.error("Persistence is required but no migrations (.sql / prisma) exist")
    if not r.current["issues"]:
        r.ok(f"{len(by_node)} entity binding(s); {len(sql)} migration file(s)")


def _executed_results(project, slug):
    for p in (Path(project) / f"{slug}-test-results.json", Path(project) / "test-results.json",
              Path(project) / "coverage" / "test-results.json"):
        if p.exists():
            try:
                return json.loads(p.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
    return None


def check_8(graph, bindings, proj, effective, project, r, phase="all"):
    """Test coverage. `code` checks the declared coverage (scenarios, test files); `tests` checks the executed results; `all` does both."""
    scenarios = bindings.get("testScenarios", [])
    if phase == "tests":
        r.begin(8, "TEST EXECUTION", phase="tests")
    else:
        r.begin(8, "TEST COVERAGE")
        _check_8_declared(graph, bindings, proj, effective, scenarios, r)
    if phase != "code":
        _check_8_executed(graph, scenarios, project, r)
    if not r.current["issues"]:
        r.ok(f"{len(scenarios)} scenario(s) executed and passed" if phase == "tests"
             else f"{len(scenarios)} scenario(s) cover all steps, activities, interactions and timers")


def _check_8_declared(graph, bindings, proj, effective, scenarios, r):
    if not scenarios:
        r.error("No testScenarios defined in design-bindings")
    for node_type, field in (("step", "coveredStepNodeIds"), ("activity", "coveredActivityNodeIds"),
                             ("interaction", "coveredInteractionNodeIds"), ("timer", "coveredTimerNodeIds")):
        covered = {i for s in scenarios for i in s.get(field, [])}
        for n in gc.nodes_of(graph, node_type):
            if n["id"] not in covered:
                r.error(f"{node_type.capitalize()} node {n['id']} is not covered by any test scenario")
    if scenarios and not proj.test_files:
        r.error("testScenarios are declared but the project contains no test files")
    if (effective.get("has.versioning") or any(s["longRunning"] for s in gc.nodes_of(graph, "step")))             and not any(s["testType"] == "replay" for s in scenarios):
        r.warn("Long-running workflows exist but no replay test scenario is declared")


def _check_8_executed(graph, scenarios, project, r):
    results = _executed_results(project, graph.get("meta", {}).get("slug", project))
    if results is None:
        if scenarios:
            r.warn("No executed test-results file found — scenario coverage is declared, not proven to have run")
        return
    entries = results.get("results", results) if isinstance(results, dict) else results
    status = {}
    if isinstance(entries, dict):
        status = dict(entries)
    elif isinstance(entries, list):
        for e in entries:
            if isinstance(e, dict) and e.get("scenarioId"):
                status[e["scenarioId"]] = e.get("status") or e.get("outcome") or ("passed" if e.get("passed") else "failed")
    for s in scenarios:
        st = status.get(s["scenarioId"])
        if st is None:
            r.error(f"Scenario {s['scenarioId']} was declared but has no entry in the executed test results")
        elif str(st).lower() not in ("passed", "pass", "ok", "success"):
            r.error(f"Scenario {s['scenarioId']} did not pass (status={st})")


def check_9(graph, effective, project, r):
    r.begin(9, "AI GOVERNANCE")
    if not effective.get("has.aiAgentSubprocess"):
        r.ok("has.aiAgentSubprocess=false — governance report not required")
        return
    slug = graph.get("meta", {}).get("slug", project)
    path = Path(project) / f"{slug}-governance-report.json"
    if not path.exists():
        r.error(f"Governance report not found: {path} (run the temporal-agentic-governance audit)")
        return
    try:
        gr = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as e:
        r.error(f"Governance report is not valid JSON: {e}")
        return
    violations = gr.get("violations", [])
    seen = {v.get("ruleId") for v in violations} | {str(p).split(":", 1)[0].strip() for p in gr.get("passedRules", [])}
    missing = GOVERNANCE_RULE_IDS - seen
    if missing:
        r.error(f"Governance report neither passes nor reports violations for: {sorted(missing)}")
    for v in violations:
        sev = str(v.get("severity", "")).upper()
        if sev in ("CRITICAL", "HIGH"):
            r.error(f"{v.get('ruleId')} {sev} violation at {v.get('location', '?')}", v.get("detail", ""))
        else:
            r.warn(f"{v.get('ruleId')} {sev or 'UNSPECIFIED'} violation at {v.get('location', '?')}", v.get("detail", ""))
    if not r.current["issues"]:
        r.ok(f"Governance report clean (audited {gr.get('auditedAt', '?')})")


_KEY_LIKE = re.compile(r"\b(sk-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})")
_SLEEP = re.compile(r"\b[Ss]leep\s*\(")
_NON_RETRYABLE = re.compile(r"(?i)non_?retryable")


def check_9b(bindings, proj, effective, r):
    if not effective.get("has.aiAgentSubprocess"):
        return  # nothing to check, so no row in the report
    r.begin("9b", "LLM FALLBACK")
    llm = bindings.get("llm")
    if not llm or not llm.get("providers"):
        r.warn("No bindings llm block: the providers are not listed, so the failover cannot be checked")
        return
    if not (proj.literal("ProviderQuotaExhausted") and proj.any_text(_NON_RETRYABLE)):
        r.error("No non-retryable ProviderQuotaExhausted failure in the activity code: a spent quota must move to the next provider, not be retried")
    if not proj.any_text(_SLEEP, proj.workflow_files or proj.src_files):
        r.error(f"No durable sleep in the workflow: when every provider is out of quota the workflow must wait (llm.exhaustedWait {llm.get('exhaustedWait', 'PT15M')}) and try again")
    if not proj.any_text(re.compile(r"(?i)alert")):
        r.error("No alert activity: the team must hear that every provider is out of quota")
    local = {p["id"] for p in json.loads((_SKILLS / "orkest-core" / "scripts" / "llm-providers.json").read_text(encoding="utf-8"))["providers"] if p.get("local")}
    for p in llm["providers"]:
        if p["provider"] not in local and not proj.literal(p["secretName"]):
            r.error(f"Secret name {p['secretName']} ({p['provider']}) is not used in the source: each provider's key is read from its own environment variable")
    for path, text in proj.src_files.items():
        if _KEY_LIKE.search(text):
            r.error(f"A key-like value is written in {proj.rel(path)}: keys are read from the environment, never from source")
    if not r.current["issues"]:
        r.ok(f"{len(llm['providers'])} provider(s): quota failure moves on, the workflow waits and alerts when all are spent")


def check_10(graph, bindings, r):
    r.begin(10, "OPEN QUESTIONS")
    resolved = {x["questionNodeId"] for x in bindings.get("openQuestionResolutions", [])}
    for n in gc.nodes_of(graph, "open-question"):
        if n["resolutionStatus"] != "unresolved" or n["id"] in resolved:
            continue
        if n["severity"] == "blocking":
            r.error(f"Blocking open question {n['id']} is unresolved", n["text"][:80])
        else:
            r.warn(f"Informational open question {n['id']} is unresolved", n["text"][:80])
    if not r.current["issues"]:
        r.ok("Zero unresolved open questions")


def main():
    ap = argparse.ArgumentParser(description="Stage 8: 10-direction Temporal traceability check (schema v1.0).")
    ap.add_argument("--req-graph", required=True)
    ap.add_argument("--bindings", required=True)
    ap.add_argument("--project", required=True, help="Project directory (projects/<slug>)")
    ap.add_argument("--phase", choices=gc.PHASES, default="all",
                    help="code: every direction except test execution (before the security review); tests: only test execution (after it); all: the complete check in one report (default)")
    args = ap.parse_args()

    root = Path(args.project).resolve()
    for label, supplied in (("req-graph", args.req_graph), ("design-bindings", args.bindings)):
        try:
            Path(supplied).resolve().relative_to(root)
        except ValueError:
            print(f"ERROR: {label} must be stored inside project directory {root}: {supplied}", file=sys.stderr)
            sys.exit(1)

    graph = gc.load_json(args.req_graph, "req-graph")
    bindings = gc.load_json(args.bindings, "design-bindings")
    for label, data in (("req-graph", graph), ("design-bindings", bindings)):
        errs = gc.validate_schema(data, Path(__file__).parent / "graph_schema.json")
        if errs:
            print(f"ERROR: {label} does not match the Temporal schema:", file=sys.stderr)
            for e in errs[:10]:
                print(f"  - {e}", file=sys.stderr)
            sys.exit(1)
    effective = {**graph.get("capabilityFlags", {}), **bindings.get("capabilityOverrides", {})}
    proj = Project(root)
    report = gc.Report(graph.get("meta", {}).get("slug", args.project))
    print(f"Project  : {args.project}\nSource   : {len(proj.src_files)} file(s), {len(proj.test_files)} test file(s)")

    phases = gc.phases_to_run(args.phase)
    if gc.PHASE_CODE in phases:
        check_1(graph, report)
        check_2(graph, bindings, report)
        check_3(graph, bindings, proj, report)
        check_3b(bindings, args.req_graph, report)
        check_4(graph, bindings, proj, report)
        check_5(graph, bindings, proj, report)
        check_6(bindings, proj, report)
        check_7(graph, bindings, proj, effective, report)
        check_8(graph, bindings, proj, effective, args.project, report, phase="code" if args.phase == "code" else "all")
        check_9(graph, effective, args.project, report)
        check_9b(bindings, proj, effective, report)
        check_10(graph, bindings, report)
    if args.phase == gc.PHASE_TESTS:
        check_8(graph, bindings, proj, effective, args.project, report, phase=gc.PHASE_TESTS)

    report.ledger.note_phase(args.phase, "8")
    report.write(args.project, phases)
    sys.exit(report.summary())


if __name__ == "__main__":
    main()
