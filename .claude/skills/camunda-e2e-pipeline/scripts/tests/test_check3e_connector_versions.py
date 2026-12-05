"""Check [3e] and phase1-pending: a connector must declare that it works with the project's Camunda version. No network: templates are files made here."""
import json

import pytest

from camunda_check_support import messages

import connector_options as co

BPMN = """<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0">
  <bpmn:process id="demo"><bpmn:serviceTask id="Task_A" zeebe:modelerTemplate="vendor.alpha" zeebe:modelerTemplateVersion="{version}" /></bpmn:process>
</bpmn:definitions>
"""


def template(version, declared, template_id="vendor.alpha"):
    return {"id": template_id, "version": version, **({"engines": {"camunda": declared}} if declared else {})}


@pytest.fixture
def project(tmp_path, monkeypatch):
    """An 8.9 project, with an empty c8ctl cache and no copy of Studio's library until a test makes them."""
    root = tmp_path / "demo"
    (root / ".agents").mkdir(parents=True)
    (root / ".agents" / "generation-state.json").write_text(json.dumps({"engine": "camunda", "engineVersion": "8.9"}), encoding="utf-8")
    monkeypatch.setenv("C8CTL_DATA_DIR", str(tmp_path / "c8ctl"))
    return root


def cache(tmp_path, *templates):
    folder = tmp_path / "c8ctl" / "element-templates"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "templates.json").write_text(json.dumps(list(templates)), encoding="utf-8")


def run(gcheck, project, version=1, bindings=None):
    bpmn = project / "demo.bpmn"
    bpmn.write_text(BPMN.format(version=version), encoding="utf-8")
    report = gcheck.Report("demo")
    gcheck.check_3e_connector_versions(str(project), "demo", bindings or {}, [bpmn], report, project.parent / "library")
    return report


@pytest.mark.parametrize("declared,version,holds", [
    ("^8.9", "8.9", True), ("^8.9", "8.10", True), ("^8.10", "8.9", False), ("^8.6", "8.10", True), (">=8.6 <8.10", "8.9", True), (">=8.6 <8.10", "8.10", False),
    ("~8.8", "8.9", False), ("8.9", "8.9", True), ("8.x", "8.7", True), ("^8.8 || ^9.0", "8.8", True), (">= 8.9", "8.9", True), ("^8.9.3", "8.9", False),
    ("latest", "8.9", False), ("", "8.9", False), (None, "8.9", False),
])
def test_a_declared_range_is_read_as_studio_reads_it(declared, version, holds):
    assert co.engine_holds(declared, version) is holds


def test_an_810_only_template_is_refused_on_an_89_project(gcheck, project, tmp_path):
    cache(tmp_path, template(1, "^8.10"))
    report = run(gcheck, project)
    assert any("vendor.alpha version 1 is for Camunda ^8.10, not Camunda 8.9" in m for m in messages(report))


def test_a_template_that_fits_passes(gcheck, project, tmp_path):
    cache(tmp_path, template(1, "^8.9"), template(2, "^8.10"))
    report = run(gcheck, project)
    assert report.errors == [] and report.warnings == []


def test_a_template_that_declares_nothing_is_refused(gcheck, project, tmp_path):
    cache(tmp_path, template(1, None))
    assert any("declares no Camunda version" in m for m in messages(run(gcheck, project)))


def test_a_binding_not_yet_applied_is_checked_too(gcheck, project, tmp_path):
    cache(tmp_path, template(1, "^8.9"), template(4, "^8.10", "vendor.beta"))
    report = run(gcheck, project, bindings={"connectorBindings": [{"connectorNodeId": "C2", "templateId": "vendor.beta", "templateVersion": 4}]})
    assert [m for m in messages(report) if "vendor.beta version 4" in m]


@pytest.mark.parametrize("place", ["library", "own"])
def test_studios_copy_and_the_projects_own_templates_are_read_first(gcheck, project, tmp_path, place):
    cache(tmp_path, template(1, "^8.9"))
    folder = project.parent / "library" if place == "library" else project / "resources" / "element-templates"
    folder.mkdir(parents=True)
    (folder / "vendor.alpha.json").write_text(json.dumps(template(1, "^8.10")), encoding="utf-8")
    assert any("not Camunda 8.9" in m for m in messages(run(gcheck, project)))


def test_a_builtin_version_studio_listed_for_the_project_passes(gcheck, project):
    library = project.parent / "library"
    library.mkdir()
    (library / "_candidates.json").write_text(json.dumps({"builtin": [{"templateId": "vendor.alpha", "versions": [1]}]}), encoding="utf-8")
    report = run(gcheck, project)
    assert report.errors == [] and report.warnings == []


def test_a_template_found_nowhere_is_a_warning_not_a_guess(gcheck, project):
    report = run(gcheck, project)
    assert report.errors == []
    assert any("could not check vendor.alpha version 1" in m for m in messages(report, "warnings"))


PICK = {"decision": "user", "templateId": "vendor.alpha", "templateVersion": 1, "source": "orkest"}


def test_phase1_stops_on_a_recorded_choice_that_no_longer_fits(tmp_path, monkeypatch, capsys):
    import graph_common
    import graph_query

    library = tmp_path / "library"
    library.mkdir()
    graph = {"nodes": [{"id": "C1", "type": "connector"}]}
    monkeypatch.setattr(graph_common, "load_connector_choices", lambda *_: ({"required": True, "choices": {"C1": PICK}}, "ok"))
    query = lambda: graph_query.cmd_phase1_pending(graph, {"connectorBindings": [{"connectorNodeId": "C1"}]}, tmp_path / "choices.json", camunda="8.9", library=library)  # noqa: E731
    assert query() == 1
    assert "CHOICE-NOT-FOR-THIS-VERSION" in capsys.readouterr().out
    (library / "vendor.alpha.json").write_text(json.dumps(template(1, "^8.9")), encoding="utf-8")
    assert query() == 0
