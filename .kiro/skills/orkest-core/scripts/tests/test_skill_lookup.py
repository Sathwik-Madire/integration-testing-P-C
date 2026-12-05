"""skill_lookup.py: the engine-keyed lookup over .claude/skill-manifest.json."""
import json
import subprocess
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

ROOT = Path(__file__).resolve().parents[5]
TOOL = _SKILLS / "orkest-core" / "scripts" / "skill_lookup.py"
ENGINES = json.loads((ROOT / ".claude" / "skill-manifest.json").read_text(encoding="utf-8"))["engines"]


def run(*args):
    return subprocess.run([sys.executable, "-I", str(TOOL), *args], capture_output=True, text=True, encoding="utf-8")


def test_every_manifest_skill_is_indexed_and_has_a_file():
    sys.path.insert(0, str(TOOL.parent))
    import skill_lookup as sl
    for engine, block in ENGINES.items():
        index = sl.build_index(block["stages"])
        assert index, engine
        for name in index:
            assert "no SKILL.md" not in sl.skill_file(name), (engine, name)
    assert run("--engine", "camunda", "list").returncode == 0


def test_capability_gating_is_reported():
    r = run("--engine", "camunda", "skill", "camunda-dmn")
    assert r.returncode == 0 and "has.dmn = true" in r.stdout and "required in: no stage" in r.stdout


def test_unknown_skill_suggests_and_names_other_engines():
    r = run("--engine", "camunda", "skill", "camunda-dnm")
    assert r.returncode == 1 and "camunda-dmn" in r.stdout
    r = run("--engine", "camunda", "skill", "c7-assessment")
    assert r.returncode == 1 and "migration" in r.stdout


def test_engine_comes_from_project_state(tmp_path):
    (tmp_path / ".agents").mkdir()
    (tmp_path / ".agents" / "generation-state.json").write_text(json.dumps({"engine": "camunda7"}), encoding="utf-8")
    r = run("--project", str(tmp_path), "skill", "camunda7-bpmn")
    assert r.returncode == 0 and "engine camunda7" in r.stdout


def test_engine_without_manifest_block_is_reported():
    r = run("--engine", "kogito", "list")
    assert r.returncode == 1 and "no block" in r.stderr
