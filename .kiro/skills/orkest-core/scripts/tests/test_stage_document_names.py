"""A stage document is written once, under the engine's own name docs/<slug>-<stage>-vN.md.

A skill that names another file for a stage (for example `<slug>-pega-mapping-vN.md` for stage `mapping`) makes the agent
write a second copy, and Studio then lists the same version twice. This reads the engine's stage ids and the skills' text.
"""
import json
import re
import subprocess
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

ROOT = Path(__file__).resolve().parents[5]
ENGINE = _SKILLS / "orkest-core" / "scripts" / "generation-state" / "engine.js"
SKILLS = ROOT / ".claude" / "skills"

# Documents that are not a stage's version document (their own reports and plans, named by their own tools).
NOT_STAGE_DOCUMENTS = {"verification-report", "data-migration-plan", "security-review", "remediation-plan", "secrets-manifest"}

NAME = re.compile(r"docs/(?:<slug>|<project-slug>|SLUG)-([a-z0-9-]+)-v(?:N|<N>|\d+)\.md")


def document_stage_ids() -> set[str]:
    script = (
        "const {ENGINES}=require(process.argv[1]);"
        "const ids=new Set();for(const e of Object.values(ENGINES))for(const s of e.stages)if(s.kind==='document')ids.add(s.id);"
        "console.log(JSON.stringify([...ids]));"
    )
    out = subprocess.run(["node", "-e", script, str(ENGINE)], capture_output=True, text=True, check=True).stdout
    return set(json.loads(out))


def test_skills_name_stage_documents_the_way_the_engine_stores_them():
    stages = document_stage_ids()
    assert "mapping" in stages  # the engine whose skill once named a different file
    wrong = []
    for md in SKILLS.rglob("*.md"):
        for found in NAME.finditer(md.read_text(encoding="utf-8", errors="replace")):
            name = found.group(1)
            if name not in stages and name not in NOT_STAGE_DOCUMENTS:
                wrong.append(f"{md.relative_to(ROOT).as_posix()}: {found.group(0)}")
    assert not wrong, "document names that are no stage id (the engine stores docs/<slug>-<stage>-vN.md):\n" + "\n".join(wrong)
