"""Fixtures for the Camunda Stage 8 test check: a tiny process with one gateway and two end events, written to a
temp folder, and a loader for graph_check.py under a module name that cannot clash with the other engines' copies."""
import hashlib
import importlib.util
import json
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

CAMUNDA = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))

from camunda_check_support import BPMN, HASH_ME, SLUG, graph, messages, results_file, scenario, two_scenarios  # noqa: F401 (re-exported)


@pytest.fixture(scope="session")
def gcheck():
    sys.path.insert(0, str(_SKILLS / "camunda-bpmn" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "camunda-forms" / "scripts"))
    sys.path.insert(0, str(_SKILLS / "camunda-agentic-ai-governance" / "scripts"))
    spec = importlib.util.spec_from_file_location("camunda_graph_check", CAMUNDA / "graph_check.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def check8(gcheck, tmp_path):
    """check8(scenarios, graph, results=None, hash_resources=True) -> Report after check 8 ran on a temp project."""
    def _check8(scenarios, graph_doc, results=None, hash_resources=True):
        root = tmp_path / "projects" / SLUG
        (root / "resources").mkdir(parents=True, exist_ok=True)
        bpmn = root / "resources" / "demo.bpmn"
        bpmn.write_text(BPMN, encoding="utf-8")
        if results is not None:
            if hash_resources and results.get("run", {}).get("resources") == HASH_ME:
                results["run"]["resources"] = {"demo.bpmn": hashlib.sha256(bpmn.read_bytes()).hexdigest()}
            (root / f"{SLUG}-test-results.json").write_text(json.dumps(results), encoding="utf-8")
        report = gcheck.Report(SLUG)
        gcheck.check_8_test_coverage({"testScenarios": scenarios}, [bpmn], graph_doc, report, str(root))
        return report
    return _check8
