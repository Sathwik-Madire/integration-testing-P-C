"""The database stages skipped against the requirements (Camunda 8): a detective check that reads has.persistence from the requirements graph (never from bindings
capabilityOverrides) and the project's generation state."""
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-bpmn" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-e2e-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-forms" / "scripts"))
sys.path.insert(0, str(_SKILLS / "camunda-agentic-ai-governance" / "scripts"))

import graph_common as gc  # noqa: E402
import project_paths as pp  # noqa: E402


@pytest.fixture(scope="module")
def gcheck():
    spec = importlib.util.spec_from_file_location("camunda_graph_check_dbskip", TOOL / "graph_check.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def project(tmp_path, statuses):
    if statuses is not None:
        state = tmp_path / pp.STATE_DIR
        state.mkdir(parents=True)
        (state / "generation-state.json").write_text(json.dumps({"stages": {k: {"status": v} for k, v in statuses.items()}}), encoding="utf-8")
    (tmp_path / "db").mkdir(exist_ok=True)
    (tmp_path / "db" / "V1__init.sql").write_text("create table t(id int);", encoding="utf-8")
    return tmp_path


def _report(gcheck, graph, root):
    report = gcheck.Report("demo")
    gcheck.check_10b_database_stages(graph, str(root), report)
    return report


def run(gcheck, tmp_path, persistence, statuses, overrides=None):
    graph = {"nodes": [], "capabilityFlags": {"has.persistence": persistence}}
    root = project(tmp_path, statuses)
    return _report(gcheck, graph, root)


def messages(report):
    return [e["message"] for e in report.errors]


SKIPPED = {"db-design": "skipped", "db-implementation": "skipped"}


def test_persistence_required_and_db_design_skipped_is_an_error(gcheck, tmp_path):
    out = messages(run(gcheck, tmp_path, True, SKIPPED))
    assert any("database stages were skipped" in m and "needs their decision" in m for m in out)


def test_a_bindings_override_does_not_hide_the_skip(gcheck, tmp_path):
    out = messages(run(gcheck, tmp_path, True, SKIPPED, overrides={"has.persistence": False}))
    assert any("database stages were skipped" in m for m in out)


def test_not_required_and_skipped_is_ok(gcheck, tmp_path):
    assert not messages(run(gcheck, tmp_path, False, SKIPPED))


def test_required_and_approved_is_ok(gcheck, tmp_path):
    assert not messages(run(gcheck, tmp_path, True, {"db-design": "approved", "db-implementation": "approved"}))


def test_no_state_file_passes_quietly(gcheck, tmp_path):
    assert not messages(run(gcheck, tmp_path, True, None))
