"""Generated agent files against each tool's documented format (Kiro skills, Codex custom agents).

Kiro (https://kiro.dev/docs/skills/): name must match the folder, lowercase letters, digits and hyphens, at most 64
characters; description at most 1024. Codex custom agents (.codex/agents/*.toml) must parse as TOML and carry
name, description and developer_instructions. Checked offline; the CLIs themselves were probed by hand.
"""
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[5]


def _frontmatter(path: Path) -> dict:
    text = path.read_text(encoding="utf-8")
    block = re.match(r"---\r?\n(.*?)\r?\n---", text, re.S)
    assert block, path
    out = {}
    for m in re.finditer(r"^(name|description):[ \t]*(.*)$", block.group(1), re.M):
        out[m.group(1)] = m.group(2).strip()
    return out


def test_generated_skills_follow_the_kiro_and_agent_skills_rules():
    for sub in (".kiro/skills", ".agents/skills"):
        files = sorted((ROOT / sub).glob("*/SKILL.md"))
        assert files, sub
        for f in files:
            fm = _frontmatter(f)
            folder = f.parent.name
            assert fm.get("name") == folder, f
            assert re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", folder) and len(folder) <= 64, f
            assert 0 < len(fm.get("description", "")) <= 1024, f


def test_codex_custom_agents_parse_and_have_the_required_keys():
    files = sorted((ROOT / ".codex" / "agents").glob("*.toml"))
    assert {f.stem for f in files} >= {"brickwright", "plumbline"}
    for f in files:
        data = tomllib.loads(f.read_text(encoding="utf-8"))
        assert data["name"] == f.stem
        assert data["description"] and data["developer_instructions"]
