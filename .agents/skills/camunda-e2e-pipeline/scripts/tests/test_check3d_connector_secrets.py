"""Stage 8 check 3d of .claude/skills/camunda-e2e-pipeline/scripts/graph_check.py: every {{secrets.NAME}} in a project's BPMN is declared in its required settings file, or Studio
cannot ask the person for it and Camunda 8 Run is started without it. Names only: no value appears anywhere."""
import json

import pytest

XML = """<?xml version="1.0"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0">
  <!-- {{secrets.ONLY_IN_A_COMMENT}} -->
  <bpmn:process id="p"><bpmn:serviceTask id="t">
    <bpmn:documentation>Uses {{secrets.ONLY_IN_DOCUMENTATION}} some day.</bpmn:documentation>
    <bpmn:extensionElements><zeebe:ioMapping>
      <zeebe:input source="{{secrets.DECLARED_TOKEN}}" target="a" />
      <zeebe:input source="=&quot;Bearer &quot; + &quot;{{ secrets.OTHER_TOKEN }}&quot;" target="b" />
    </zeebe:ioMapping></bpmn:extensionElements>
  </bpmn:serviceTask></bpmn:process>
</bpmn:definitions>"""


@pytest.fixture
def run(gcheck, tmp_path):
    def _run(declared, xml=XML):
        root = tmp_path / "demo"
        (root / "resources").mkdir(parents=True, exist_ok=True)
        (root / "requirements").mkdir(exist_ok=True)
        bpmn = root / "resources" / "demo.bpmn"
        bpmn.write_text(xml, encoding="utf-8")
        if declared is not None:
            (root / "requirements" / "demo-required-env.json").write_text(json.dumps({"variables": [{"name": n, "purpose": "test setting"} for n in declared]}), encoding="utf-8")
        report = gcheck.Report("demo")
        gcheck.check_3d_connector_secrets(str(root), [bpmn], report)
        return report
    return _run


def test_a_secret_the_process_uses_and_the_project_did_not_declare_is_an_error(run):
    report = run(["DECLARED_TOKEN"])
    assert [e["check"] for e in report.errors] == ["3d"]
    assert "OTHER_TOKEN" in report.errors[0]["message"] and "demo-required-env.json" in report.errors[0]["message"]


def test_every_used_secret_declared_passes_and_comments_and_documentation_do_not_count(run):
    assert run(["DECLARED_TOKEN", "OTHER_TOKEN"]).errors == []


def test_with_no_required_settings_file_every_used_secret_is_missing(run):
    assert len(run(None).errors) == 2


def test_a_process_without_secrets_needs_no_file(run):
    assert run(None, XML.replace("secrets.", "variable.")).errors == []


def test_the_complete_check_runs_it(gcheck):
    import inspect

    assert "check_3d_connector_secrets(args.project, bpmn_files, report)" in inspect.getsource(gcheck.main)
