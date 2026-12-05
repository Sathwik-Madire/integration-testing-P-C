"""migration_query.py stage-skills: the skills of a stage come from the manifest and the flags, not from memory."""
import json
import subprocess
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

QUERY = _SKILLS / "c7-assessment" / "scripts" / "migration_query.py"


def run(tmp_path, flags, *args, overrides=None):
    inv = tmp_path / "inv.json"
    inv.write_text(json.dumps({"capabilityFlags": flags, "nodes": [], "findings": [], "summary": {}, "meta": {"slug": "x"}}), encoding="utf-8")
    cmd = [sys.executable, str(QUERY), "--inventory", str(inv)]
    if overrides is not None:
        b = tmp_path / "b.json"
        b.write_text(json.dumps({"capabilityOverrides": overrides}), encoding="utf-8")
        cmd += ["--bindings", str(b)]
    return subprocess.run(cmd + list(args), capture_output=True, text=True)


def test_dmn_skills_are_listed_when_the_project_has_decisions(tmp_path):
    out = run(tmp_path, {"has.dmn": True, "has.juel": False}, "stage-skills", "--stage", "models")
    assert out.returncode == 0
    assert "c7-dmn-conversion  (has.dmn = true)" in out.stdout
    assert "camunda-dmn  (has.dmn = true)" in out.stdout
    assert "not needed: juel-to-feel" in out.stdout
    assert "c7-bpmn-conversion  (required)" in out.stdout


def test_dmn_skills_are_off_without_decisions_and_overrides_win(tmp_path):
    assert "not needed: c7-dmn-conversion" in run(tmp_path, {"has.dmn": False}, "stage-skills", "--stage", "stage-2").stdout
    assert "c7-dmn-conversion  (has.dmn = true)" in run(tmp_path, {"has.dmn": False}, "stage-skills", "--stage", "models", overrides={"has.dmn": True}).stdout


def test_unknown_stage_fails_and_names_the_stages(tmp_path):
    out = run(tmp_path, {}, "stage-skills", "--stage", "nope")
    assert out.returncode == 2 and "models" in out.stderr


def test_receipt_is_written_under_the_project_and_lists_the_skills(tmp_path):
    (tmp_path / "proj" / "migration").mkdir(parents=True)
    out = run(tmp_path / "proj" / "migration", {"has.dmn": True}, "stage-skills", "--stage", "models", "--receipt")
    assert out.returncode == 0 and "Receipt written for 'models'" in out.stdout
    receipt = json.loads((tmp_path / "proj" / ".agents" / "skill-receipts" / "models.json").read_text(encoding="utf-8"))
    assert receipt["stage"] == "models"
    assert {"c7-dmn-conversion", "camunda-dmn", "c7-bpmn-conversion"} <= set(receipt["skills"])
    assert receipt["flags"]["has.dmn"] is True


def test_no_receipt_without_the_flag(tmp_path):
    (tmp_path / "proj" / "migration").mkdir(parents=True)
    run(tmp_path / "proj" / "migration", {"has.dmn": True}, "stage-skills", "--stage", "models")
    assert not (tmp_path / "proj" / ".agents").exists()


def test_manifest_stage_names_match_the_engine_and_every_receipt_stage_has_a_manifest_entry():
    root = Path(__file__).resolve().parents[5]
    out = subprocess.run(
        ["node", "-e", "const {ENGINES}=require('./.claude/skills/orkest-core/scripts/generation-state/engine.js');const m=ENGINES.migration;console.log(JSON.stringify({stages:m.stages.map(s=>s.id),receipts:m.skillReceipts}))"],
        cwd=root, capture_output=True, text=True, check=True)
    engine = json.loads(out.stdout)
    manifest = json.loads((root / ".claude" / "skill-manifest.json").read_text(encoding="utf-8"))["engines"]["migration"]["stages"]
    named = {v["name"] for v in manifest.values() if v.get("name")}
    assert set(engine["receipts"]) <= set(engine["stages"]), "a receipt is required for a stage the engine does not have"
    assert set(engine["receipts"]) <= named, "a stage needs a receipt but the manifest has no entry that stage-skills can resolve"
    assert named & set(engine["stages"]) == set(engine["stages"]), "every engine stage should have a manifest entry"
