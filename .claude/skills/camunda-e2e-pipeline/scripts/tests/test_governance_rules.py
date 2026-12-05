"""The 50 governance rules live once, in the bpmnlint plugin .claude/skills/camunda-bpmn/scripts/lint/bpmnlint-plugin-orkest (its own tests, one valid and
one invalid BPMN per rule, run with `node --test`). These tests check what Python depends on: the rule table against the skill's
group files, the plugin tests themselves, the rc written from governance-config.json, and the generated provider chain through the
real runner."""
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

CAMUNDA = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_SKILLS / "camunda-agentic-ai-governance" / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import governance_lint as lint  # noqa: E402
import llm_chain  # noqa: E402

REPO = Path(__file__).resolve().parents[5]
LINT = _SKILLS / "camunda-bpmn" / "scripts" / "lint"
NODE = shutil.which("node")
PROVIDERS = [{"provider": "openai", "model": "gpt-4o", "secretName": "OPENAI_API_KEY"}, {"provider": "anthropic", "model": "claude-x", "secretName": "ANTHROPIC_API_KEY"}]


def run_chain(tmp_path, **kwargs):
    path = tmp_path / "chain.bpmn"
    path.write_text(llm_chain.build(PROVIDERS, **kwargs), encoding="utf-8")
    return lint.run_runner([path]), path


def test_the_table_has_50_rules_and_matches_the_group_files_in_order(gcheck):
    refs = REPO / ".claude" / "skills" / "camunda-agentic-ai-governance" / "references"
    rows = []
    for f in sorted(refs.glob("governance-rules-[0-9]-*.md")):
        rows += [[c.strip() for c in line.split("|")[1:3]] for line in f.read_text(encoding="utf-8").splitlines() if line.startswith("| ") and not line.startswith(("| Rule", "|---"))]
    table = lint.rule_table()
    assert len(table) == 50 and set(table) == {f"GOV-{i:03d}" for i in range(1, 51)} == gcheck.GOVERNANCE_RULE_IDS
    assert [[table[f"GOV-{i:03d}"]["name"], table[f"GOV-{i:03d}"]["severity"]] for i in range(1, 51)] == rows


def test_there_is_one_rule_file_per_row_and_no_second_python_implementation():
    table = lint.rule_table()
    structural = {"join-deadlock", "unreachable-element"}  # in the same plugin, not governance rules (lint/test/structure-rules.test.mjs)
    assert {p.stem for p in (LINT / "bpmnlint-plugin-orkest" / "rules").glob("*.js")} == {r["rule"] for r in table.values()} | structural
    assert not (CAMUNDA / "governance_rules.py").exists()


def test_the_plugin_tests_pass_for_all_50_rules():
    assert NODE, "node is required to test the lint plugin"
    result = subprocess.run([NODE, "--test", "bpmnlint-plugin-orkest/test/rules.test.js"], cwd=LINT, capture_output=True, text=True, timeout=300)
    assert result.returncode == 0, result.stdout[-3000:] + result.stderr[-1000:]
    assert "fail 0" in result.stdout


def test_the_rc_is_written_from_governance_config_json():
    assert NODE
    result = subprocess.run([NODE, "lint/sync-rc.mjs", "--check"], cwd=CAMUNDA.parent.parent / "camunda-bpmn" / "scripts", capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    rc = json.loads((REPO / ".bpmnlintrc").read_text(encoding="utf-8"))
    assert "plugin:orkest/recommended" in rc["extends"] and rc["rules"]["fake-join"] == "error"
    assert rc["rules"]["orkest/mandatory-boundary-error"] == "error" and rc["rules"]["orkest/model-version-locking"] == "warn"
    assert rc["rules"]["orkest/private-connector-enforcement"][1]["approvedConnectorTemplatePrefixes"]
    migrate = json.loads((_SKILLS / "c7-bpmn-conversion" / "scripts" / ".bpmnlintrc").read_text(encoding="utf-8"))
    assert "plugin:orkest/recommended" in migrate["extends"] and migrate["rules"]["fake-join"] == "error"


def test_the_runner_fails_instead_of_skipping_when_it_cannot_run(tmp_path, monkeypatch):
    path = tmp_path / "p.bpmn"
    path.write_text("<x/>", encoding="utf-8")
    with monkeypatch.context() as patch:
        patch.setattr(lint.shutil, "which", lambda name: None)
        with pytest.raises(lint.LintUnavailable):
            lint.run_runner([path])
    with pytest.raises(lint.LintUnavailable):
        lint.run_runner([path], rc=tmp_path / "missing-rc")


def test_the_generated_provider_chain_has_no_error_and_only_the_two_documented_warnings(tmp_path):
    result, _ = run_chain(tmp_path, max_wait_cycles=2)
    findings = result["files"][0]["findings"]
    assert not [f for f in findings if f["category"] == "error"], findings
    assert {(f["govId"], f["elementId"]) for f in findings} == {("GOV-039", "Task_Operator"), ("GOV-039", "Task_Review")}


@pytest.mark.parametrize("flaw,rule", [("literal_key", "GOV-025"), ("no_boundary", "GOV-016"), ("no_error_expression", "GOV-049"), ("error_end", "GOV-050"),
                                       ("no_timer", "GOV-050"), ("no_alert", "GOV-050"), ("alert_no_boundary", "GOV-016")])
def test_each_broken_chain_variant_is_caught_by_its_rule(tmp_path, flaw, rule):
    result, _ = run_chain(tmp_path, max_wait_cycles=2, flaws={flaw})
    assert rule in {f["govId"] for f in result["files"][0]["findings"]}, (flaw, rule)


def test_the_report_is_deterministic_and_lists_every_rule(tmp_path):
    result, path = run_chain(tmp_path, max_wait_cycles=2)
    one, two = lint.build_report([path], result), lint.build_report([path])
    assert json.dumps(one, sort_keys=True) == json.dumps(two, sort_keys=True)
    assert len(one["auditRules"]) == 50 and all(r["automation"] == "full" for r in one["auditRules"])
    assert one["generatedBy"] == "governance_audit.py" and one["toolVersion"] == lint.TOOL_VERSION
    assert one["auditedBpmnSha256"] == lint.files_sha256([path])
    assert set(one["passedRules"]).isdisjoint({v["ruleId"] for v in one["violations"]})
    assert one["summary"]["criticalCount"] == 0 and one["summary"]["highCount"] == 0 and one["summary"]["mediumCount"] == 2
