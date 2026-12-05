"""Fixtures for the Camunda 7 tool tests. The backends are copies of the three real projects under projects/ (never modified);
the graph, bindings, scenarios and surefire reports are derived from the copied BPMN, so they agree with it by construction and a
test breaks one thing at a time."""
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

C7 = Path(__file__).resolve().parents[1]
C7_BPMN = _SKILLS / "camunda7-bpmn" / "scripts"  # camunda-tool, the BPMN quality gate
C7_BPMN_ASSETS = _SKILLS / "camunda7-bpmn" / "assets"  # the element templates
C7_PEGA = _SKILLS / "pega-camunda7-e2e-pipeline" / "scripts"  # pega_coverage.py
REPO = Path(__file__).resolve().parents[5]
sys.path.insert(0, str(C7))
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))

import c7_project as cp  # noqa: E402

REAL = ("employee-leave-management-system", "enterprise-loan-lifecycle-management-platform", "it-asset-procurement-workflow")
STEP_KINDS = ("userTask", "serviceTask", "businessRuleTask", "scriptTask", "sendTask", "callActivity")
SRC = {"ref": "S1", "page": None, "line": None, "bbox": None, "fragment": "fixture", "confidence": 0.9,
       "extractionModel": "m", "extractionModelVersion": "m", "promptVersion": "p"}


def real_present():
    return all((REPO / "projects" / n / "backend").is_dir() for n in REAL)


def copy_backend(name, tmp_path):
    """tmp/projects/<name>/backend, a copy of the real backend without build output."""
    dest = tmp_path / "projects" / name
    shutil.copytree(REPO / "projects" / name / "backend", dest / "backend",
                    ignore=shutil.ignore_patterns("target", "node_modules", ".git", "*.db", "data"))
    return dest


def _test_method(be):
    """(fully qualified class, method) of the first JUnit test of the project."""
    for path, text in sorted(be.test_java.items()):
        m = re.search(r"@Test\b[^{;]*?\bvoid\s+(\w+)\s*\(", text, re.S)
        pkg = re.search(r"^\s*package\s+([\w.]+)\s*;", text, re.M)
        if m and pkg:
            return f"{pkg.group(1)}.{path.stem}", m.group(1)
    raise AssertionError("the project has no JUnit test")


def write_surefire(be, cls, method, status="passed"):
    body = {"passed": "", "failed": '<failure message="boom"/>', "skipped": "<skipped/>"}[status]
    folder = be.root / "target" / "surefire-reports"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"TEST-{cls}.xml").write_text(
        f'<?xml version="1.0"?><testsuite name="{cls}" tests="1"><testcase classname="{cls}" name="{method}">{body}</testcase></testsuite>',
        encoding="utf-8")


def build_artifacts(project: Path, slug=None, write_results=True):
    """Writes req-graph, bindings, a BRD source, one scenario covering the whole BPMN and a passing surefire report.
    Returns (graph_path, bindings_path)."""
    slug = slug or project.name
    be = cp.Backend(project)
    req = project / "requirements"
    req.mkdir(exist_ok=True)
    brd = project / "brd.md"
    brd.write_text("fixture requirements", encoding="utf-8")
    sha = hashlib.sha256(brd.read_bytes()).hexdigest()
    steps, workers, decisions, step_ids, elements, flows = [], [], [], [], [], []
    for b in be.valid_bpmn():
        for _, el in b.elements():
            tag = cp.local(el)
            if tag == "sequenceFlow":
                flows.append(el.get("id"))
            elif cp.element_kind(el) in STEP_KINDS or (tag in cp.ACTIVITY_TAGS and cp.element_kind(el)):
                n = len(steps) + 1
                sid = f"R{n}"
                steps.append({"id": sid, "type": "step", "seq": n, "summary": el.get("name") or el.get("id"), "actors": [], "rules": [],
                              "openItems": [], "sources": [SRC], "aiTier": "none", "aiTierRationale": "", "relationship": "clean",
                              "relatedNodes": [], "resolutionStatus": "clean"})
                step_ids.append((sid, el))
            if el.get("id"):
                elements.append(el.get("id"))
    step_bindings = [{"stepNodeId": sid, "implementationType": cp.element_kind(el), "bpmnElementIds": [el.get("id")], "status": "bound"} for sid, el in step_ids]
    decisions_index = be.decisions()
    for sid, el in step_ids:
        impl = cp.implementation(el)
        if cp.local(el) in ("serviceTask", "sendTask") and impl and impl[0] != "class":
            workers.append({"stepNodeId": sid, "decision": impl[0], "decisionReason": "fixture", "workerType": impl[1], "bpmnElementId": el.get("id")})
        if cp.local(el) == "businessRuleTask":
            ref = cp.cam(el, "decisionRef")
            decisions.append({"decisionNodeId": f"D{len(decisions) + 1}", "classification": "required",
                              "dmnFile": decisions_index[ref][0].name if ref in decisions_index else "missing.dmn", "bpmnElementId": el.get("id")})
    cls, method = _test_method(be)
    if write_results:
        write_surefire(be, cls, method)
    scenario = {"scenarioId": "T1", "description": "everything", "coveredStepNodeIds": [sid for sid, _ in step_ids], "coveredBpmnElementIds": elements,
                "coveredSequenceFlowIds": flows, "inputVariables": {}, "expectedOutcome": "done", "testClass": cls, "testMethod": method}
    graph = {"meta": {"schemaVersion": "1.2", "slug": slug, "sources": [{"id": "S1", "file": str(brd), "sha256": sha, "extractedAt": "2026-01-01T00:00:00+00:00",
                                                                           "extractionModel": "m", "extractionModelVersion": "m", "promptVersion": "p"}],
                       "graphVersion": 1, "lastModified": "2026-01-01T00:00:00+00:00"},
             "nodes": steps, "edges": [], "aiHints": {"tier": "none", "rationale": "", "evidenceNodes": []},
             "capabilityFlags": {k: k == "has.serviceWorkers" for k in _flags()}}
    bindings = {"meta": {"schemaVersion": "1.2", "slug": slug, "reqGraphVersion": 1, "lastModified": "2026-01-01T00:00:00+00:00"},
                "stepBindings": step_bindings, "connectorBindings": [], "workerBindings": workers, "decisionBindings": decisions,
                "openQuestionResolutions": [], "capabilityOverrides": {}, "testScenarios": [scenario]}
    g, b = req / f"{slug}-req-graph.json", req / f"{slug}-design-bindings.json"
    g.write_text(json.dumps(graph), encoding="utf-8")
    b.write_text(json.dumps(bindings), encoding="utf-8")
    return g, b


def _flags():
    schema = json.loads((C7 / "graph_schema.json").read_text(encoding="utf-8"))
    return schema["definitions"]["capabilityFlags"]["required"]


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def save(path, data):
    Path(path).write_text(json.dumps(data), encoding="utf-8")


def rewrite(path, old, new, count=1):
    text = Path(path).read_text(encoding="utf-8")
    assert old in text, f"{old!r} not in {path}"
    Path(path).write_text(text.replace(old, new, count), encoding="utf-8")
