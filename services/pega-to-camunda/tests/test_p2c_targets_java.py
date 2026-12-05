"""The ``java`` and ``temporal`` targets on a small synthetic case model: what is generated, and that awkward names stay valid Java.

The model is built in code to the contract of ``migration.case_model``. Nothing here runs Maven.
"""

import json
import re

import pytest

from migration.targets import java_plain, javacode, temporal

LONG_FORM = "form_Order_A_" + "very_long_name_" * 8
ODD_TEXT = 'Say "hi" */ then C:\\users \\u000a\nnext line \u00dcn\u00efc\u00f8de'


def cond(tree, source="rule"):
    return {"tree": tree, "source": source}


def flow(flow_id, nodes, edges, name="Flow"):
    all_nodes = [{"id": "start", "name": "Start", "type": "start"}, {"id": "end", "name": "End", "type": "end"}, *nodes]
    return {"id": flow_id, "name": name, "label": name, "nodes": all_nodes,
            "edges": [{"id": f"e{i}", "from": e[0], "to": e[1], "condition": e[2] if len(e) > 2 else None,
                       "default": len(e) > 3 and e[3]} for i, e in enumerate(edges, 1)]}


def task(node_id, form, kind="current_user", value=None, outcome=None, actions=("Submit",), sla=None, status=None, name=None):
    return {"id": node_id, "name": name or f"Task {node_id}", "type": "user_task", "assignment": {"type": kind, "value": value},
            "form": form, "status": status, "sla": sla, "outcome_variable": outcome,
            "actions": [{"id": a, "label": a.title(), "form": form} for a in actions]}


def line(flow_id, node, name="Flow"):
    """start -> node -> end"""
    return flow(flow_id, [node], [("start", node["id"]), (node["id"], "end")], name)


def stage(stage_id, name, flows=(), following="END", terminal=False, kind="primary", entry=None, resolution=None, sla=None):
    groups = [[{"flow": f, "label": f, "condition": c} for f, c in group] for group in flows]
    return {"id": stage_id, "name": name, "kind": kind, "terminal": terminal, "entry_status": entry, "resolution_status": resolution,
            "next": following, "groups": groups, "sla": sla}


def sla(name, scope, goal=None, deadline=None, passed=None):
    return {"name": name, "scope": scope, "goal": goal, "deadline": deadline, "passed_deadline": passed}


def variable(name, kind="string"):
    return {"name": name, "type": kind, "default": {"boolean": False, "number": 0, "list": []}.get(kind, ""), "label": name}


def case(key, stages, flows, variables=(), case_sla=None, optional=()):
    engine = [variable(n, "boolean" if n == "stageJump" else "string")
              for n in ("caseStatus", "caseCreator", "currentStage", "previousStage", "nextStage", "stageJump")]
    return {"key": key, "class_name": key, "process_id": f"case_{key}", "name": f"{key} {ODD_TEXT}", "pega_class": f"Org-App-Work-{key}",
            "initial_stage": stages[0]["id"] if stages else "END", "stages": stages, "flows": flows,
            "variables": engine + list(variables), "work_queues": [], "users": [], "sla": case_sla, "statuses": [],
            "optional_flows": list(optional)}


def form(form_id, fields=()):
    return {"id": form_id, "title": ODD_TEXT, "synthesized": False,
            "fields": [{"key": k, "label": ODD_TEXT, "type": t, "readonly": False, "required": False,
                        "options": [{"value": "a", "label": "A"}] if t == "radio" else [], "columns": [], "pega_component": None}
                       for k, t in fields]}


def order_case():
    """Parallel processes, a subprocess that changes stage, every assignment kind, all jumps and all three service level scopes."""
    sub = flow("flow_Order_A_sub", [
        task("Ask", "form_Order_A_ask", "property", "owner", sla=sla("Ask level", "assignment", "PT1H", "PT2H", "PT1H")),
        {"id": "Check", "name": ODD_TEXT, "type": "gateway"},
        {"id": "Aside", "name": "Go aside", "type": "jump", "target": "ALT1"},
    ], [("start", "Ask"), ("Ask", "Check"), ("Check", "Aside", cond(["cmp", "==", "go", "JUMP", True], ODD_TEXT)),
        ("Check", "end", cond(["and", [["cmp", ">=", "amount", 10, False], ["not", ["flag", "rule_x"]],
                                       ["or", [["cmp", "==", "note", ODD_TEXT, False], ["cmp", "!=", "done", True, False],
                                               ["cmp", "<", "note", "m", False], ["cmp", "==", "note", None, False]]]]])),
        ("Check", "end", None, True), ("Aside", "end")])
    first = flow("flow_Order_A_new", [
        {"id": "Call", "name": "Call", "type": "subflow", "flow": "flow_Order_A_sub"},
        task("After", LONG_FORM, "case_creator", "ToWorkList", status="Waiting"),
    ], [("start", "Call"), ("Call", "After"), ("After", "end")], ODD_TEXT)
    second = line("flow_Order_A_New", task("Route", "form_Order_A_Ask", "custom_router", ODD_TEXT))
    third = line("flow_Order_A_after", task("Last", "form_Order_A_ask"))
    decide = flow("flow_Order_A_decide", [
        task("Decide", "form_Order_A_ask", "work_queue", "Queue@org", outcome="action_decide", actions=("approve", "back", "skip")),
        {"id": "Which", "name": "Which?", "type": "gateway"},
        {"id": "Back", "name": "Back", "type": "jump", "target": "PREVIOUS"},
        {"id": "Skip", "name": "Skip", "type": "jump", "target": "NEXT"},
        {"id": "new", "name": "new", "type": "service_task", "job_type": "new", "pega_name": "New"},
        {"id": "Mark", "name": "Mark", "type": "set_status", "status": "Checked"},
    ], [("start", "Decide"), ("Decide", "Which"), ("Which", "Back", cond(["cmp", "==", "action_decide", "back", False])),
        ("Which", "Skip", cond(["cmp", "==", "action_decide", "skip", False])), ("Which", "new", None, True),
        ("new", "Mark"), ("Mark", "end"), ("Back", "end"), ("Skip", "end")])
    stages = [
        stage("PRIM1", "Review", [[("flow_Order_A_new", None), ("flow_Order_A_New", cond(["flag", "rule_x"]))],
                                  [("flow_Order_A_after", None)]], "PRIM2", entry="New", sla=sla("Stage level", "stage", "P1D")),
        stage("PRIM2", "Review", [[("flow_Order_A_decide", None)]], terminal=True, resolution="Done"),
        stage("ALT1", ODD_TEXT, terminal=True, kind="alternate", resolution="Aside"),
    ]
    variables = [variable("amount", "number"), variable("go"), variable("note"), variable("done", "boolean"), variable("owner"),
                 variable("rows", "list"), variable("rule_x", "boolean"), variable("action_decide")]
    return case("Order_A", stages, [sub, first, second, third, decide], variables, sla("Case level", "case", "P2D", "P3D", "P1D"))


def synthetic_model():
    jobs = ["new", "wait", "to-string", "x1", "x-1", "sla-event", "hash-code"]
    chain = [{"id": f"s{i}", "name": job, "type": "service_task", "job_type": job, "pega_name": job} for i, job in enumerate(jobs)]
    ids = ["start", *[n["id"] for n in chain], "end"]
    twin = flow("flow_OrderA_new", chain, list(zip(ids, ids[1:])))
    cases = [
        order_case(),
        case("OrderA", [stage("PRIM1", "run", [[("flow_OrderA_new", None)]])], [twin]),
        case("Case", [stage("PRIM1", "Only")], []),
        case("Empty", [], []),
    ]
    properties = [{"name": n, "type": t, "label": n} for n, t in
                  (("class", "Text"), ("int", "Integer"), ("a", "Decimal"), ("a", "TrueFalse"), ("hashCode", "Page"), ("list", "PageList"))]
    return {
        "application": {"name": ODD_TEXT, "slug": "int", "java_package": "com.migrated.int", "pega_version": None},
        "cases": cases,
        "forms": [form("form_Order_A_ask", [("go", "text"), ("amount", "number"), ("owner", "text"), ("c", "radio")]),
                  form("form_Order_A_Ask"), form(LONG_FORM)],
        "services": [{"job_type": j, "kind": "activity", "pega_name": ODD_TEXT, "todo": [ODD_TEXT, ""]} for j in jobs],
        "decisions": [{"id": "Org_App_Pick", "name": "Pick", "file": "Org_App_Pick.dmn", "dmn": "<definitions/>"}],
        "connectors": [{"name": n, "type": "rest", "url": "http://x/\\uZZ */"} for n in ("A-B", "A_B")],
        "notifications": [{"name": "A!EMAIL", "kind": "correspondence"}, {"name": "A?EMAIL", "kind": "notification"}],
        "data_types": [{"name": "String", "class_name": "Org-App-Data-String", "fields": properties},
                       {"name": "Big", "class_name": "Org-App-Data-Big",
                        "fields": [{"name": f"f{i}", "type": "Text", "label": ""} for i in range(260)]},
                       {"name": "Nothing", "class_name": "Org-App-Data-Nothing", "fields": []}],
        "mapping": [],
    }


def bare_model(cases):
    return {"application": {"name": "Bare", "slug": "bare", "java_package": "com.migrated.bare", "pega_version": None}, "cases": cases,
            "forms": [], "services": [], "decisions": [], "connectors": [], "notifications": [], "data_types": [], "mapping": []}


TARGET_MODULES = {"java": java_plain, "temporal": temporal}


@pytest.fixture(params=sorted(TARGET_MODULES))
def generated(request, tmp_path):
    TARGET_MODULES[request.param].generate(synthetic_model(), tmp_path, request.param)
    return request.param, tmp_path


def read(root, relative):
    return (root / relative).read_text(encoding="utf-8")


MAIN = "src/main/java/com/migrated/intapp"
TEST = "src/test/java/com/migrated/intapp"


def test_project_layout(generated):
    target, root = generated
    for relative in ("pom.xml", "README.md", "src/main/resources/forms/index.json", "src/main/resources/dmn/Org_App_Pick.dmn",
                     "src/test/resources/test-answers.json", f"{MAIN}/Main.java", f"{MAIN}/runtime/CaseRuntime.java",
                     f"{MAIN}/services/Services.java", f"{MAIN}/services/ServiceStubs.java", f"{MAIN}/cases/CaseCatalog.java",
                     f"{TEST}/CaseLifecycleTest.java", f"{TEST}/SlaTimerTest.java"):
        assert (root / relative).is_file(), relative
    own = {"java": (f"{MAIN}/engine/CaseEngine.java", f"{MAIN}/api/ApiServer.java", f"{TEST}/ApiServerTest.java"),
           "temporal": (f"{MAIN}/Starter.java", f"{MAIN}/Workers.java", f"{MAIN}/workflow/TemporalCaseRuntime.java")}
    assert all((root / relative).is_file() for relative in own[target])
    pom = read(root, "pom.xml")
    assert "<maven.compiler.release>21</maven.compiler.release>" in pom
    assert ("temporal-sdk" in pom) == (target == "temporal")


def test_java_files_are_valid_names_without_collisions(generated):
    _, root = generated
    files = list(root.rglob("*.java"))
    relatives = [f.relative_to(root).as_posix() for f in files]
    assert len({r.lower() for r in relatives}) == len(relatives)
    for path in files:
        text = path.read_text(encoding="utf-8")
        declared = re.search(r"^(?:public )?(?:abstract |final )?(?:class|interface|record) (\w+)", text, re.MULTILINE)
        assert declared and declared.group(1) == path.stem, path.name
        assert len(path.stem) <= 64
        assert "__PKG__" not in text
        # A backslash-u anywhere, comments included, must start a complete unicode escape or itself be escaped.
        assert not re.search(r"(?<!\\)(?:\\\\)*\\u(?![0-9a-fA-F]{4})", text), path.name
    assert not (root / "src/main/java/com/migrated/int").exists(), "a keyword is not a package name"


def test_flow_state_machine(generated):
    _, root = generated
    sub = read(root, f"{MAIN}/flows/FlowOrderASub.java")
    assert 'rt.jump("ALT1");' in sub and "return leftStage;" in sub
    assert '"JUMP".equalsIgnoreCase(String.valueOf(rt.get("go")))' in sub
    assert 'num(rt.get("amount")) >= 10' in sub and 'rt.get("note") == null' in sub
    assert '.assignedTo("property", "owner")' in sub
    # Goal after 1h, deadline 1h later, passed deadline 1h after that.
    assert ('new SlaStep("goal", "PT3600S"), new SlaStep("deadline", "PT3600S"), new SlaStep("passed_deadline", "PT3600S")') in sub
    parents = [read(root, f"{MAIN}/flows/{p.name}") for p in (root / MAIN / "flows").glob("FlowOrderANew*.java")]
    parent = next(text for text in parents if "FlowOrderASub.run(rt)" in text)
    assert 'if (FlowOrderASub.run(rt)) {' in parent and "leftStage = true;" in parent
    assert len({p.name.lower() for p in (root / MAIN / "flows").glob("*.java")}) == 6


def test_case_stages_router_and_parallel_processes(generated):
    _, root = generated
    text = read(root, f"{MAIN}/cases/OrderACase.java")
    for method in ("stageReview(CaseRuntime rt)", "stageReview2(CaseRuntime rt)"):
        assert f"private void {method}" in text
    assert 'case "PRIM2" -> stageReview2(rt);' in text
    assert "rt.parallel(parallel1);" in text
    assert re.search(r'if \(Boolean\.TRUE\.equals\(rt\.get\("rule_x"\)\)\) \{[^\n]*\n\s*parallel1\.add', text)
    assert re.search(r"if \(rt\.jumped\(\)\) \{\s*return;\s*\}", text)
    assert 'values.put("rows", new ArrayList<>());' in text and 'values.put("amount", 0);' in text
    # Two keys that give the same Java name get different classes.
    assert (root / MAIN / "cases/OrderA2Case.java").is_file()
    router = read(root, f"{MAIN}/runtime/CaseDefinition.java")
    assert router.index('rt.set("previousStage"') < router.index('rt.set("currentStage"') < router.index('rt.set("nextStage"')
    assert "stage.terminal() && stage.resolutionStatus() != null" in router
    # A task with its own status moves the case to it when the task is created.
    shared = read(root, f"{MAIN}/runtime/BaseCaseRuntime.java")
    assert shared.index("setStatus(task.status());") < shared.index("openTasks.put(")


def test_services_have_distinct_legal_method_names(generated):
    target, root = generated
    interface = read(root, f"{MAIN}/services/Services.java")
    methods = re.findall(r"Map<String, Object> (\w+)\(", interface)
    assert methods == ["new_", "wait_", "toString_", "x1", "x12", "slaEvent", "hashCode_", "evaluateOrgAppPick"]
    assert ('@ActivityInterface(namePrefix = "Service_")' in interface) == (target == "temporal")
    notifications = read(root, f"{MAIN}/services/Notifications.java")
    assert "sendAEMAIL(" in notifications and "sendAEMAIL2(" in notifications
    connectors = read(root, f"{MAIN}/services/Connectors.java")
    assert "callAB(" in connectors and "callAB2(" in connectors
    assert "// TODO" in read(root, f"{MAIN}/services/ServiceStubs.java")


def test_data_records(generated):
    _, root = generated
    record = read(root, f"{MAIN}/data/StringData.java")
    for component in ("String class_", "Long int_", "BigDecimal a,", "Boolean a2", "Map<String, Object> hashCode_", "List<Object> list"):
        assert component in record, component
    assert "public class Big {" in read(root, f"{MAIN}/data/Big.java")
    assert "public record Nothing()" in read(root, f"{MAIN}/data/Nothing.java")


def test_forms_are_indexed_with_short_distinct_files(generated):
    _, root = generated
    index = json.loads(read(root, "src/main/resources/forms/index.json"))
    assert set(index) == {"form_Order_A_ask", "form_Order_A_Ask", LONG_FORM}
    assert len({name.lower() for name in index.values()}) == 3 and max(map(len, index.values())) <= 70
    for form_id, name in index.items():
        assert json.loads(read(root, f"src/main/resources/forms/{name}"))["id"] == form_id


def test_answers_cover_actions_and_condition_values(generated):
    _, root = generated
    answers = json.loads(read(root, "src/test/resources/test-answers.json"))
    decide = answers["tasks"]["flow_Order_A_decide/Decide"]
    assert decide[0] == {"action_decide": "approve"}
    assert {"action_decide": "back"} in decide and {"action_decide": "skip"} in decide
    assert {"action_decide": "approve", "go": "JUMP"} in decide
    assert answers["ruleFlags"] == {"Order_A": {"rule_x": True}}
    assert answers["taskSlas"] == {"flow_Order_A_sub/Ask": ["goal", "deadline", "passed_deadline"]}
    lifecycle = read(root, f"{TEST}/CaseLifecycleTest.java")
    for method in ("runsOrderAToTheEnd", "runsOrderAToTheEndWithRuleFlagsSet", "runsOrderAToTheEnd2", "runsEmptyToTheEnd"):
        assert f"void {method}()" in lifecycle


def test_workflow_code_is_deterministic(tmp_path):
    temporal.generate(synthetic_model(), tmp_path)
    inside = [p for folder in ("runtime", "flows", "cases", "workflow") for p in (tmp_path / MAIN / folder).glob("*.java")]
    assert len(inside) > 20
    banned = re.compile(r"\bThread\b|currentTimeMillis|nanoTime|Instant\.now|\bRandom\b|randomUUID|CompletableFuture|ExecutorService|"
                        r"ConcurrentHashMap|\bHashMap<|HashSet<|\bfinally\b|\.sleep\((?!Duration)")
    for path in inside:
        code = "\n".join(l for l in path.read_text(encoding="utf-8").splitlines() if not l.lstrip().startswith(("*", "/", "import")))
        assert not banned.search(code), (path.name, banned.search(code).group())
    runtime = read(tmp_path, f"{MAIN}/workflow/TemporalCaseRuntime.java")
    for api in ("Async.procedure", "Promise.allOf", "Workflow.await", "Workflow.sleep", "newCancellationScope", "newActivityStub"):
        assert api in runtime
    contract = read(tmp_path, f"{MAIN}/workflow/CaseWorkflow.java")
    assert "@SignalMethod" in contract and "@UpdateMethod" in contract and contract.count("@QueryMethod") == 2
    # A case type called "Case" must not collide with the shared workflow interface.
    assert (tmp_path / MAIN / "workflow/Case2Workflow.java").is_file()


@pytest.mark.parametrize("target", sorted(TARGET_MODULES))
def test_no_services_forms_or_service_levels(target, tmp_path):
    only = line("flow_Plain_one", {"id": "Mark", "name": "Mark", "type": "set_status", "status": "Marked"})
    TARGET_MODULES[target].generate(bare_model([case("Plain", [stage("PRIM1", "One", [[("flow_Plain_one", None)]])], [only])]),
                                    tmp_path, target)
    base = "src/main/java/com/migrated/bare"
    services = read(tmp_path, f"{base}/services/Services.java")
    assert "ActivityInterface" not in services and "Map" not in services
    assert not (tmp_path / base / "services/Connectors.java").exists()
    assert not (tmp_path / "src/test/java/com/migrated/bare/SlaTimerTest.java").exists()
    assert json.loads(read(tmp_path, "src/main/resources/forms/index.json")) == {}
    if target == "temporal":
        assert "registerActivitiesImplementations(notifications);" in read(tmp_path, f"{base}/Workers.java")
        assert "new Services() {" in read(tmp_path, f"{base}/workflow/TemporalCaseRuntime.java")


@pytest.mark.parametrize("target", sorted(TARGET_MODULES))
def test_no_case_types(target, tmp_path):
    TARGET_MODULES[target].generate(bare_model([]), tmp_path, target)
    assert "List.of();" in read(tmp_path, "src/main/java/com/migrated/bare/cases/CaseCatalog.java")
    assert "void thereIsNoCaseType()" in read(tmp_path, "src/test/java/com/migrated/bare/CaseLifecycleTest.java")


def test_unknown_node_type_is_an_error(tmp_path):
    bad = line("flow_Plain_one", {"id": "X", "name": "X", "type": "mystery"})
    with pytest.raises(ValueError, match="mystery"):
        java_plain.generate(bare_model([case("Plain", [stage("PRIM1", "One")], [bad])]), tmp_path)


def test_names_are_unique_ignoring_case():
    unique = javacode.Unique(("index",))
    assert [unique("Ab", 10), unique("aB", 10), unique("Index"), unique("Abcdef", 3)] == ["Ab", "aB2", "Index2", "Abc"]
    assert javacode.comment("a */ b\n \\u0041") == "a * / b /u0041"
