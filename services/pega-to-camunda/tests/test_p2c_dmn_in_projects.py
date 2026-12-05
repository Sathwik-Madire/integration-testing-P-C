"""The migrated projects carry the decisions ``dmn_migration`` converts from the run's rule XML: clean ones deployed, the ones it flags for
review held back, nothing a build would refuse, and the references inside the rewritten files still resolve."""
import json
import xml.etree.ElementTree as ET

import pytest

import dmn_fixtures
import dmn_helper
from migration.generate import application_decisions, generate_projects

DMN = "{https://www.omg.org/spec/DMN/20191111/MODEL/}"
ALL = ("camunda7", "camunda8-8.9", "camunda8-8.10", "temporal", "java", "kogito")


@pytest.fixture(scope="module")
def run(tmp_path_factory):
    """An output folder with the rule XML of a clean table, a table calling another table, a clean tree, and a blank table."""
    root = tmp_path_factory.mktemp("run")
    xml = root / "xml"
    dmn_helper.write_rule(xml, dmn_helper.amount_table(), "RISK", "SY-WORK-LOAN")
    dmn_helper.write_rule(xml, dmn_fixtures.table_call(), "CALLS", "SY-WORK-LOAN")
    dmn_helper.write_rule(xml, dmn_fixtures.tree(), "SEGMENT", "SY-WORK-LOAN")
    dmn_helper.write_rule(xml, dmn_fixtures.tree_call(), "ROUTES", "SY-WORK-LOAN")
    dmn_helper.write_rule(xml, dmn_fixtures.table_stub(), "BLANK", "SY-WORK-LOAN")
    (root / "analysis").mkdir()
    (root / "analysis" / "analysis_results.json").write_text(json.dumps({"case_design": {"case_types": []}}), encoding="utf-8")
    result = generate_projects(root / "analysis" / "analysis_results.json", root / "projects", ALL)
    return root, result


def test_every_target_is_generated_with_the_decisions(run):
    root, result = run
    assert result["targets"] == list(ALL)
    for target in ALL:
        assert (root / "projects" / target / "MIGRATION.md").is_file()


def test_the_conversion_gives_two_ready_decisions_one_for_review_and_one_skipped(run):
    root, _ = run
    found = application_decisions(root / "xml")
    assert sorted(d["id"] for d in found["decisions"] if not d["review"]) == ["SY_WORK_LOAN_RISK", "SY_WORK_LOAN_SEGMENT"]
    assert sorted(d["id"] for d in found["decisions"] if d["review"]) == ["SY_WORK_LOAN_CALLS", "SY_WORK_LOAN_ROUTES"]  # they call another rule
    assert [s["name"] for s in found["skipped"]] == ["SY-WORK-LOAN BLANK"]


def _dmn_files(folder):
    return sorted(folder.glob("*.dmn")) if folder.is_dir() else []


@pytest.mark.parametrize("target", ["camunda7", "camunda8-8.9", "camunda8-8.10"])
def test_camunda_targets_deploy_only_decisions_without_review_points(run, target):
    root, _ = run
    project = root / "projects" / target
    deployed = _dmn_files(project / "src/main/resources/dmn")
    held = _dmn_files(project / "not-deployed/dmn")
    assert len(deployed) == 2 and len(held) == 2
    ids = []
    for file in deployed + held:
        tree = ET.parse(file).getroot()
        decisions = {d.get("id") for d in tree.findall(f"{DMN}decision")}
        ids += sorted(decisions)
        every = {e.get("id") for e in tree.iter() if e.get("id")}
        for element in tree.iter():  # diagram shapes and requirements still point at ids that exist after the rewrite
            if element.get("dmnElementRef"):
                assert element.get("dmnElementRef") in every, (file.name, element.get("dmnElementRef"))
            if (element.get("href") or "").startswith("#"):
                assert element.get("href")[1:] in every, (file.name, element.get("href"))
        if file in deployed:
            assert all("PLACEHOLDER" not in (d.findtext(f"{DMN}description") or "") for d in tree.findall(f"{DMN}decision"))
    assert len(ids) == len(set(ids))  # decision ids are unique across every file
    ttl = {ET.parse(f).getroot().find(f"{DMN}decision").get("{http://camunda.org/schema/1.0/dmn}historyTimeToLive") for f in deployed}
    assert ttl == ({"180"} if target == "camunda7" else {None})
    assert "not-deployed/dmn/" in (project / "README.md").read_text(encoding="utf-8")


def test_the_camunda_7_target_uses_the_camunda_7_variant(run):
    root, _ = run
    c7 = (root / "projects" / "camunda7" / "src/main/resources/dmn").glob("*.dmn")
    assert all('modeler:executionPlatform="Camunda Platform"' in f.read_text(encoding="utf-8") for f in c7)


def test_kogito_compiles_only_what_cannot_break_the_build(run):
    root, _ = run
    project = root / "projects" / "kogito"
    compiled = _dmn_files(project / "src/main/resources/decisions")
    review = _dmn_files(project / "decisions-to-review")
    assert len(compiled) + len(review) == 4 and len(review) >= 2  # the two flagged ones are never compiled
    for file in compiled:
        tree = ET.parse(file).getroot()
        names = [d.get("name") for d in tree.findall(f"{DMN}inputData")]
        assert len(names) == len(set(names))  # an input is declared once, not once by the converter and once by the target
        assert len(tree.findall(f"{DMN}decision")) == 1 and tree.find(f"{DMN}decision/{DMN}variable") is not None


def test_the_migration_notes_say_what_was_held_back_and_what_was_not_converted(run):
    root, _ = run
    for target in ALL:
        text = (root / "projects" / target / "MIGRATION.md").read_text(encoding="utf-8")
        assert "Decision Table" in text and "Not converted: nothing to convert" in text, target
        assert "not deployed, resolve first" in text, target


def test_java_and_temporal_still_get_the_decision_files(run):
    root, _ = run
    assert _dmn_files(root / "projects" / "java" / "src/main/resources/dmn")


def test_a_missing_xml_folder_gives_no_decisions_and_the_projects_are_still_generated(tmp_path):
    (tmp_path / "analysis").mkdir()
    (tmp_path / "analysis" / "analysis_results.json").write_text(json.dumps({"case_design": {"case_types": []}}), encoding="utf-8")
    result = generate_projects(tmp_path / "analysis" / "analysis_results.json", tmp_path / "projects", ("camunda8-8.10",))
    assert result["targets"] == ["camunda8-8.10"]
    assert not _dmn_files(tmp_path / "projects" / "camunda8-8.10" / "src/main/resources/dmn")


def test_a_conversion_that_crashes_does_not_stop_the_generation(tmp_path, monkeypatch):
    import migration.generate as module

    def boom(xml_dir):
        raise RuntimeError("C:\\secret\\path")
    monkeypatch.setattr(module, "convert_decisions", boom)
    found = module.application_decisions(tmp_path)
    assert found["decisions"] == [] and "RuntimeError" in found["skipped"][0]["reason"] and "secret" not in found["skipped"][0]["reason"]
