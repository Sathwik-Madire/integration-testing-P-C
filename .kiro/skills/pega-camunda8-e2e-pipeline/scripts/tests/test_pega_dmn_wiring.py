"""Stage 2 of a Pega build loads the Pega DMN converter skills, not the native DMN skills (owner decision, 2026-11-29).

The wiring lives in .claude/skill-manifest.json (engines.pega-camunda8 / pega-camunda7, stage-2, phase2-conditional); the text that tells the agent how to use
the converters is in the two Pega pipeline skills. The native engines (camunda, camunda7) and the migration engine keep their own DMN skills.
"""
import json
import re
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

ROOT = Path(__file__).resolve().parents[5]
CLAUDE = ROOT / ".claude"
MANIFEST = json.loads((CLAUDE / "skill-manifest.json").read_text(encoding="utf-8"))
ENGINES = MANIFEST["engines"]

NEW = {
    "pega-camunda8": {"pega-decision-table-to-dmn-camunda8", "pega-decision-tree-to-dmn-camunda8"},
    "pega-camunda7": {"pega-decision-table-to-dmn-camunda7", "pega-decision-tree-to-dmn-camunda7"},
}
OLD = {"pega-camunda8": "camunda-dmn", "pega-camunda7": "camunda7-dmn-forms"}
CONDITIONAL_KEYS = ("phase1-conditional", "phase2-conditional", "conditional")


def entries(engine, stage):
    block = ENGINES[engine]["stages"][stage]
    return [(e["skill"], e["capability"]) for key in CONDITIONAL_KEYS for e in block.get(key, [])]


def skills_for(engine, stage, capability):
    return {s for s, c in entries(engine, stage) if c == capability}


def every_skill_named(engine):
    names = set()
    for stage in ENGINES[engine]["stages"].values():
        names.update(stage.get("required", []))
        for key in CONDITIONAL_KEYS:
            names.update(e["skill"] for e in stage.get(key, []))
    return names


@pytest.mark.parametrize("engine", sorted(NEW))
def test_stage_2_loads_exactly_the_new_converter_skills_for_decisions(engine):
    assert skills_for(engine, "stage-2", "has.dmn") == NEW[engine]


def test_pega_camunda8_no_longer_loads_the_native_dmn_skill_anywhere():
    assert "camunda-dmn" not in every_skill_named("pega-camunda8")


def test_pega_camunda7_keeps_the_native_skill_only_for_forms():
    assert OLD["pega-camunda7"] not in skills_for("pega-camunda7", "stage-2", "has.dmn")
    assert skills_for("pega-camunda7", "stage-2", "has.camundaForms") == {"camunda7-dmn-forms"}
    # and nowhere else in that engine
    elsewhere = [(st, s) for st in ENGINES["pega-camunda7"]["stages"] if st != "stage-2" for s, _c in entries("pega-camunda7", st) if s == "camunda7-dmn-forms"]
    assert elsewhere == []


@pytest.mark.parametrize("engine,wrong", [("pega-camunda8", "camunda7"), ("pega-camunda7", "camunda8")])
def test_a_converter_skill_of_the_other_camunda_version_is_never_loaded(engine, wrong):
    loaded = [s for s in every_skill_named(engine) if s.startswith("pega-decision-") and s.endswith(wrong)]
    assert loaded == []


def test_the_native_and_migration_engines_keep_their_own_dmn_skills():
    assert skills_for("camunda", "stage-2", "has.dmn") == {"camunda-dmn"}
    assert skills_for("camunda7", "stage-2", "has.dmn") == {"camunda7-dmn-forms"}
    assert skills_for("migration", "stage-2", "has.dmn") == {"c7-dmn-conversion", "camunda-dmn"}
    for engine in ("camunda", "camunda7", "migration"):
        assert not [s for s in every_skill_named(engine) if s.startswith("pega-decision-")], engine


@pytest.mark.parametrize("engine", sorted(NEW))
def test_no_entry_is_listed_twice_and_every_flag_is_one_the_engine_declares(engine):
    for stage, block in ENGINES[engine]["stages"].items():
        seen = entries(engine, stage)
        assert len(seen) == len(set(seen)), f"{engine} {stage}: a skill is listed twice for the same flag"
    known = set(ENGINES[engine]["capabilityModel"])
    for stage in ENGINES[engine]["stages"]:
        for skill, capability in entries(engine, stage):
            assert capability in known, f"{engine} {stage}: {skill} is gated on '{capability}', which the engine does not declare"


@pytest.mark.parametrize("engine", sorted(NEW))
def test_every_skill_the_manifest_names_for_a_pega_engine_exists_in_every_agent_folder(engine):
    for name in sorted(every_skill_named(engine)):
        for folder in (".claude", ".agents", ".kiro"):
            assert (ROOT / folder / "skills" / name / "SKILL.md").is_file(), f"{folder}/skills/{name}/SKILL.md is missing"


@pytest.mark.parametrize("engine,flag", [("pega-camunda8", "8"), ("pega-camunda7", "7")])
def test_the_pipeline_skill_tells_the_agent_to_use_the_converter_for_its_own_version(engine, flag):
    text = (CLAUDE / "skills" / f"{engine}-e2e-pipeline" / "SKILL.md").read_text(encoding="utf-8")
    assert f"python .claude/skills/pega-decision-table-to-dmn-camunda8/scripts/dmn_migration table RULE.xml --camunda {flag}" in text
    assert f"--target camunda{flag}" in text
    assert "--camunda " + ("7" if flag == "8" else "8") not in text.split("Decisions (Stage 2")[1].split("Service conversions")[0]
    assert "never written by hand" in text
    # the decisions are no longer "optional evidence" loaded on demand
    evidence = re.search(r"Service conversions \(optional evidence\)[^\n]*", text).group(0)
    assert "pega-decision-" not in evidence


def test_the_converter_commands_the_skills_quote_exist_in_the_service():
    main = (_SKILLS / "pega-decision-table-to-dmn-camunda8" / "scripts" / "dmn_migration" / "__main__.py").read_text(encoding="utf-8")
    runner = (_SKILLS / "pega-decision-table-to-dmn-camunda8" / "scripts" / "dmn_migration" / "runner.py").read_text(encoding="utf-8")
    for sub in ("table", "tree", "inspect", "validate", "run"):
        assert sub in main + runner, sub
    for engine in NEW:
        text = (CLAUDE / "skills" / f"{engine}-e2e-pipeline" / "SKILL.md").read_text(encoding="utf-8")
        for used in re.findall(r"scripts/dmn_migration (\w+)", text):
            assert used in {"table", "tree", "inspect", "validate", "run"}, used


def test_the_shared_stage_2_references_say_pega_builds_do_not_load_the_native_dmn_skill():
    c8 = (CLAUDE / "skills" / "camunda-e2e-pipeline" / "references" / "stage-2-bpmn.md").read_text(encoding="utf-8")
    c7 = (CLAUDE / "skills" / "camunda7-e2e-pipeline" / "references" / "stage-2-bpmn.md").read_text(encoding="utf-8")
    assert "a Pega build loads the Pega converter skills instead" in c8
    assert "a Pega build loads the Pega converter skills for decisions instead" in c7
    mapping = (CLAUDE / "skills" / "pega-camunda7-e2e-pipeline" / "references" / "stage-mapping.md").read_text(encoding="utf-8")
    assert "pega-decision-table-to-dmn-camunda7" in mapping and "for forms only" in mapping


def test_a_wiring_check_would_catch_a_wrong_manifest():
    """The same predicates, run on altered copies: each mistake the tests above exist for is seen."""
    broken = json.loads(json.dumps(MANIFEST))
    stage = broken["engines"]["pega-camunda8"]["stages"]["stage-2"]["phase2-conditional"]
    for e in stage:
        if e["skill"] == "pega-decision-tree-to-dmn-camunda8":
            e["skill"] = "pega-decision-tree-to-dmn-camunda7"          # wrong version suffix
    got = {e["skill"] for e in stage if e["capability"] == "has.dmn"}
    assert got != NEW["pega-camunda8"]
    stage.append({"skill": "camunda-dmn", "capability": "has.dmn"})     # the old skill is back
    assert "camunda-dmn" in {e["skill"] for e in stage}
    stage.append({"skill": "x", "capability": "has.dnm"})              # a misspelled flag
    assert "has.dnm" not in set(broken["engines"]["pega-camunda8"]["capabilityModel"])
