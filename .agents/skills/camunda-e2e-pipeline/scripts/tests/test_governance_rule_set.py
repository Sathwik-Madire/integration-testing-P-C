"""The governance rule set, its group files and the ids check [9] expects stay one number."""
import re
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

REFS = _SKILLS / "camunda-agentic-ai-governance" / "references"
SKILL = REFS.parent / "SKILL.md"


def rule_rows():
    rows = []
    for f in sorted(REFS.glob("governance-rules-[0-9]-*.md")):
        rows += [line.split("|")[1].strip() for line in f.read_text(encoding="utf-8").splitlines() if line.startswith("| ") and not line.startswith(("| Rule", "|---"))]
    return rows


def test_the_group_files_hold_exactly_the_ids_check_9_expects(gcheck):
    assert len(rule_rows()) == len(gcheck.GOVERNANCE_RULE_IDS) == 50


def test_the_two_provider_fallback_rules_are_the_last_ids(gcheck):
    assert rule_rows()[-2:] == ["Provider Fallback Declared", "Exhausted State Non-Terminal"]
    assert {"GOV-049", "GOV-050"} <= gcheck.GOVERNANCE_RULE_IDS


def test_no_text_still_says_48():
    for f in [SKILL, REFS / "governance-rules.md", *REFS.glob("governance-rules-*.md")]:
        assert not re.search(r"\b48[- ]rule|\b48 (governance )?rules", f.read_text(encoding="utf-8")), f.name


def test_every_new_rule_is_in_the_quick_lookup():
    lookup = (REFS / "governance-quick-lookup.md").read_text(encoding="utf-8")
    assert "Provider Fallback Declared" in lookup and "Exhausted State Non-Terminal" in lookup


def test_the_three_adjusted_rules_mention_the_agent_host():
    text = " ".join(f.read_text(encoding="utf-8") for f in REFS.glob("governance-rules-*.md"))
    for name in ("Mandatory Boundary Error", "Dead Letter Queue Binding", "Job Retries Backoff", "Timeout Guardrail"):
        row = next(line for line in text.split("\n") if f"| {name} |" in line) if "\n" in text else ""
        assert "AI Agent" in row, name
