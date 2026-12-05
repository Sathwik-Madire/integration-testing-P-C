"""The quality gate, the audit script and graph_check [9] around the lint runner (bpmnlint plugin with the 50 governance rules)."""
import importlib.util
import json
import subprocess
import sys
from pathlib import Path
from xml.etree import ElementTree as ET
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

CAMUNDA = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_SKILLS / "camunda-bpmn" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-forms" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-agentic-ai-governance" / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import governance_lint as lint  # noqa: E402
import llm_chain  # noqa: E402

spec = importlib.util.spec_from_file_location("camunda_bpmn_quality_gate", _SKILLS / "camunda-bpmn" / "scripts" / "bpmn_quality_gate.py")
qg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qg)

PROVIDERS = [{"provider": "openai", "model": "gpt-4o", "secretName": "OPENAI_API_KEY"}, {"provider": "anthropic", "model": "claude-x", "secretName": "ANTHROPIC_API_KEY"}]
CHAIN = llm_chain.build(PROVIDERS, max_wait_cycles=2)
NS = ('xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" '
      'xmlns:modeler="http://camunda.org/schema/modeler/1.0" modeler:executionPlatform="Camunda Cloud" modeler:executionPlatformVersion="8.8.0"')


def wrap(body: str) -> str:
    return f'<?xml version="1.0"?><bpmn:definitions {NS} id="D" targetNamespace="x"><bpmn:process id="p" isExecutable="true">{body}</bpmn:process></bpmn:definitions>'


SERVICE_TASK = wrap('<bpmn:serviceTask id="S" name="Run work"><bpmn:extensionElements><zeebe:taskDefinition type="io.myorg:work" retries="3" /></bpmn:extensionElements></bpmn:serviceTask>')
UNLABELED_GATEWAY = wrap('<bpmn:exclusiveGateway id="G" name="Decide" /><bpmn:task id="A" name="Do a" /><bpmn:task id="B" name="Do b" />'
                         '<bpmn:sequenceFlow id="f1" sourceRef="G" targetRef="A" /><bpmn:sequenceFlow id="f2" sourceRef="G" targetRef="B" />')


def project(tmp_path, xml: str, slug="demo") -> Path:
    root = tmp_path / "projects" / slug
    (root / "resources").mkdir(parents=True)
    (root / "resources" / "p.bpmn").write_text(xml, encoding="utf-8")
    return root


def files_of(root: Path) -> list[Path]:
    return sorted((root / "resources").glob("*.bpmn"))


# ------------------------------------------------------------------ overview count
def overview_errors(extra_boundaries: int, nodes: int) -> list[str]:
    body = "".join(f'<bpmn:task id="T{i}" name="Do {i}" />' for i in range(nodes)) + "".join(f'<bpmn:boundaryEvent id="B{i}" attachedToRef="T0"><bpmn:timerEventDefinition /></bpmn:boundaryEvent>' for i in range(extra_boundaries))
    process = ET.fromstring(wrap(body))[0]
    gate = qg.Gate()
    qg.validate_overview(Path("p.bpmn"), process, gate, max_activities=99, max_elements=14)
    return gate.errors


def test_boundary_events_do_not_count_toward_the_overview_limit():
    assert not overview_errors(extra_boundaries=5, nodes=14)
    assert any("OVERVIEW_ELEMENT_COUNT" in e for e in overview_errors(extra_boundaries=0, nodes=15))


# ------------------------------------------------------------------ lint and governance in the gate
def test_the_gate_turns_error_findings_into_errors_and_warnings_into_warn_lines(tmp_path):
    gate = qg.Gate()
    qg.validate_lint(files_of(project(tmp_path, SERVICE_TASK)), gate)
    assert any(e.startswith("ERROR GOV-016") for e in gate.errors)  # Critical: no error boundary
    assert any(e.startswith("ERROR GOV-017") for e in gate.errors)  # High: no timer boundary
    assert any(w.startswith("WARN GOV-045") for w in gate.warnings)  # Medium
    assert any(e.startswith("ERROR BPMN_LINT") for e in gate.errors)  # bpmnlint:recommended runs in the same pass (no diagram data)
    assert all("Fix:" in line for line in gate.errors + gate.warnings if " GOV-" in line)


def test_the_generated_provider_chain_has_no_gate_error(tmp_path):
    gate = qg.Gate()
    qg.validate_lint(files_of(project(tmp_path, CHAIN)), gate)
    assert not gate.errors, gate.errors
    assert len(gate.warnings) == 2 and all("GOV-039" in w for w in gate.warnings)


def test_the_gate_reports_two_rules_under_its_own_codes_but_the_report_still_has_them(tmp_path):
    root = project(tmp_path, UNLABELED_GATEWAY)
    gate = qg.Gate()
    result = qg.validate_lint(files_of(root), gate)
    assert not any(" GOV-027" in e for e in gate.errors)
    assert "GOV-027" in {v["ruleId"] for v in lint.build_report(files_of(root), result)["violations"]}


def test_no_governance_leaves_only_the_other_lint_findings(tmp_path):
    gate = qg.Gate()
    qg.validate_lint(files_of(project(tmp_path, SERVICE_TASK)), gate, governance=False)
    assert not any(" GOV-" in line for line in gate.errors + gate.warnings)


def test_the_gate_fails_instead_of_skipping_when_lint_cannot_run(tmp_path, monkeypatch):
    def broken(files, rc=None):
        raise lint.LintUnavailable("node is not installed")
    monkeypatch.setattr(lint, "run_runner", broken)
    gate = qg.Gate()
    assert qg.validate_lint(files_of(project(tmp_path, CHAIN)), gate) is None
    assert any("BPMN_LINT_UNAVAILABLE" in e for e in gate.errors)


def fake_join_process() -> str:
    """Start -> parallel split -> A and B -> T (two flows into a task with no join) -> End, with complete diagram data."""
    nodes = {"S": (100, 100, 36, 36, "startEvent"), "G": (200, 93, 50, 50, "parallelGateway"), "A": (320, 20, 100, 80, "task"), "B": (320, 140, 100, 80, "task"),
             "T": (520, 80, 100, 80, "task"), "E": (700, 102, 36, 36, "endEvent")}
    names = {"S": "Start", "A": "Do first part", "B": "Do second part", "T": "Do last part", "E": "End"}
    links = [("f1", "S", "G"), ("f2", "G", "A"), ("f3", "G", "B"), ("f4", "A", "T"), ("f5", "B", "T"), ("f6", "T", "E")]
    io = lambda i: "".join(f"<bpmn:incoming>{f}</bpmn:incoming>" for f, _, b in links if b == i) + "".join(f"<bpmn:outgoing>{f}</bpmn:outgoing>" for f, a, _ in links if a == i)
    body = "".join(f'<bpmn:{k} id="{i}"' + (f' name="{names[i]}"' if i in names else "") + f">{io(i)}</bpmn:{k}>" for i, (_, _, _, _, k) in nodes.items())
    body += "".join(f'<bpmn:sequenceFlow id="{f}" sourceRef="{a}" targetRef="{b}"/>' for f, a, b in links)
    di = "".join(f'<bpmndi:BPMNShape id="{i}_di" bpmnElement="{i}"><dc:Bounds x="{x}" y="{y}" width="{w}" height="{h}"/></bpmndi:BPMNShape>' for i, (x, y, w, h, _) in nodes.items())
    mid = lambda i: (nodes[i][0] + nodes[i][2] // 2, nodes[i][1] + nodes[i][3] // 2)
    di += "".join(f'<bpmndi:BPMNEdge id="{f}_di" bpmnElement="{f}"><di:waypoint x="{mid(a)[0]}" y="{mid(a)[1]}"/><di:waypoint x="{mid(b)[0]}" y="{mid(b)[1]}"/></bpmndi:BPMNEdge>' for f, a, b in links)
    return ('<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" '
            'xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:modeler="http://camunda.org/schema/modeler/1.0" '
            'id="D" targetNamespace="x" modeler:executionPlatform="Camunda Cloud" modeler:executionPlatformVersion="8.8.0">'
            f'<bpmn:process id="fj" isExecutable="true">{body}</bpmn:process><bpmndi:BPMNDiagram id="DI"><bpmndi:BPMNPlane id="P" bpmnElement="fj">{di}</bpmndi:BPMNPlane></bpmndi:BPMNDiagram></bpmn:definitions>')


def test_fake_join_fails_the_gate(tmp_path):
    broken = tmp_path / "fj.bpmn"
    broken.write_text(fake_join_process(), encoding="utf-8")
    gate = qg.Gate()
    qg.validate_lint([broken], gate)
    assert any("fake-join" in e for e in gate.errors), gate.errors


def test_fake_join_is_enabled_in_both_rule_files():
    root = Path(__file__).resolve().parents[5]
    for rc in (root / ".bpmnlintrc", root / ".claude" / "skills" / "c7-bpmn-conversion" / "scripts" / ".bpmnlintrc"):
        assert json.loads(rc.read_text(encoding="utf-8"))["rules"]["fake-join"] == "error", rc


# ------------------------------------------------------------------ the audit script and graph_check [9]
def audit(root: Path):
    return subprocess.run([sys.executable, str(_SKILLS / "camunda-agentic-ai-governance" / "scripts" / "governance_audit.py"), "--project", str(root)], capture_output=True, text=True)


def test_the_audit_script_writes_a_deterministic_report_and_exits_zero_on_a_clean_process(tmp_path):
    root = project(tmp_path, CHAIN)
    first = audit(root)
    assert first.returncode == 0, first.stdout + first.stderr
    path = root / "demo-governance-report.json"
    one = path.read_bytes()
    audit(root)
    assert path.read_bytes() == one
    report = json.loads(one)
    assert report["generatedBy"] == "governance_audit.py" and report["summary"]["criticalCount"] == 0 and report["summary"]["highCount"] == 0
    assert len(report["auditRules"]) == 50 and all(r["automation"] == "full" for r in report["auditRules"])


def test_the_audit_script_exits_one_when_a_critical_rule_fails(tmp_path):
    root = project(tmp_path, SERVICE_TASK)
    assert audit(root).returncode == 1
    assert (root / "demo-governance-report.json").exists()


def check9(gcheck, root: Path):
    report = gcheck.Report("demo")
    gcheck.check_9_governance_report({}, str(root), {"meta": {"slug": "demo"}, "nodes": []}, report, files_of(root))
    return [e["message"] for e in report.errors]


def test_check_9_runs_for_every_process_and_needs_the_report(gcheck, tmp_path):
    root = project(tmp_path, CHAIN)
    assert any("not found" in m for m in check9(gcheck, root))
    audit(root)
    assert check9(gcheck, root) == []


def test_check_9_refuses_a_hand_written_zero_report(gcheck, tmp_path):
    root = project(tmp_path, SERVICE_TASK)
    audit(root)
    path = root / "demo-governance-report.json"
    forged = json.loads(path.read_text(encoding="utf-8"))
    forged["violations"], forged["summary"] = [], {**forged["summary"], "criticalCount": 0, "highCount": 0, "mediumCount": 0}
    path.write_text(json.dumps(forged), encoding="utf-8")
    assert any("differ from the recomputed findings" in m for m in check9(gcheck, root))


def test_check_9_refuses_a_report_the_script_did_not_write_and_a_stale_one(gcheck, tmp_path):
    root = project(tmp_path, CHAIN)
    audit(root)
    path = root / "demo-governance-report.json"
    report = json.loads(path.read_text(encoding="utf-8"))
    report["generatedBy"] = "agent"
    path.write_text(json.dumps(report), encoding="utf-8")
    assert any("not generated by" in m for m in check9(gcheck, root))
    audit(root)
    (root / "resources" / "p.bpmn").write_text(CHAIN.replace("Ask openai", "Ask openai again"), encoding="utf-8")
    assert any("stale report" in m for m in check9(gcheck, root))


def test_check_9_reports_the_real_failures_even_with_a_matching_report(gcheck, tmp_path):
    root = project(tmp_path, SERVICE_TASK)
    audit(root)
    messages = check9(gcheck, root)
    assert any("GOV-016" in m for m in messages) and not any("differ" in m for m in messages)


def test_check_9_fails_when_the_rules_cannot_run(gcheck, tmp_path, monkeypatch):
    root = project(tmp_path, CHAIN)
    audit(root)

    def broken(files, result=None, rc=None):
        raise gcheck.gov.LintUnavailable("node is not installed")
    monkeypatch.setattr(gcheck.gov, "build_report", broken)
    assert any("could not run" in m for m in check9(gcheck, root))
