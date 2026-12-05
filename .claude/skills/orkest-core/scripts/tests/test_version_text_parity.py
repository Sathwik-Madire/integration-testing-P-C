"""Version pins written in text (standards, skills, commands, docs, README, the form template) must agree with .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json.

The table is the one source. Text may state a concrete version where a reader needs it (a pom snippet, a table row), but a literal that disagrees with the table fails
here, so drift is caught. Fix the text (or point it at the table), or change the table first. Checks: Camunda 7 (`camunda7` row: id, springBoot, java,
templateEngineVersion) and Kogito (`kogito` block: kogito, quarkus, springBoot, java).
"""
import json
import re
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

REPO = Path(__file__).resolve().parents[5]
TABLE = json.loads((_SKILLS / "camunda-e2e-pipeline" / "scripts" / "camunda-versions.json").read_text(encoding="utf-8"))
C7 = TABLE["camunda7"]["versions"][0]
C7_DEFAULT = next(r for r in TABLE["camunda7"]["versions"] if r["id"] == TABLE["camunda7"]["default"])
KOGITO = TABLE["kogito"]

C7_FILES = [
    ".claude/standards/camunda7-implementation.md", ".claude/standards/camunda7-bpmn.md",
    ".claude/skills/camunda7-development/references/spring-boot-setup.md", ".claude/skills/camunda7-dmn-forms/references/forms-and-dmn.md",
    ".claude/skills/camunda7-e2e-pipeline/SKILL.md", ".claude/skills/camunda7-e2e-pipeline/references/stage-3-6-backend-and-database.md",
    ".claude/skills/camunda7-e2e-pipeline/references/stage-7-9-frontend-security-runtime.md", ".claude/skills/pega-camunda7-e2e-pipeline/SKILL.md",
    ".claude/commands/build-camunda7-e2e.md", ".claude/commands/build-pega-camunda7-e2e.md", ".claude/docs/env-c7run.md",
    "README.md", "docs/camunda7-upgrade-path.md", ".claude/skills/camunda7-dmn-forms/assets/form.template.form",
]
# The upgrade-path document is history: it names other Camunda 7 releases on purpose (7.23.0, 7.24.14 ...), so only its Spring Boot and platform-version literals are held to the table.
HISTORY = {"docs/camunda7-upgrade-path.md"}
# A literal that is a deliberate example of a different version (Studio's "installed 7.23.0, but this project needs 7.24.0" message), per file.
EXAMPLES = {".claude/docs/env-c7run.md": {"7.23.0"}}
KOGITO_FILES = [".claude/standards/kogito-implementation.md"] + sorted(str(p.relative_to(REPO)).replace("\\", "/") for p in (REPO / ".claude" / "skills").glob("kogito-*/references/spring-boot.md"))


def text(rel):
    return (REPO / rel).read_text(encoding="utf-8")


def found(pattern, body):
    return [m.group(1) for m in re.finditer(pattern, body)]


def disagreements(rel, body, rules):
    out = []
    for label, pattern, expected in rules:
        for value in found(pattern, body):
            if value != expected and value not in EXAMPLES.get(rel, set()):
                out.append(f"{rel}: {label} '{value}' but camunda-versions.json says '{expected}'")
    return out


def c7_rules(rel):
    rules = [
        ("Spring Boot", r"Spring Boot (\d+\.\d+\.\d+)", C7["springBoot"]),
        ("executionPlatformVersion", r"executionPlatformVersion\"?[=:]\s*\\?\"?(7\.\d+\.\d+)", C7_DEFAULT["templateEngineVersion"]),
        # a Java release written beside a Spring Boot patch version is a pin triple
        ("Java", r"Spring Boot \d+\.\d+\.\d+,? (?:and )?Java (\d+)", C7["java"]),
        ("Java", r"Java (\d+) on Spring Boot", C7["java"]),
    ]
    if rel not in HISTORY:
        rules.append(("Camunda 7 version", r"(?<![\d.])(7\.2\d\.0)(?![\d.])", C7_DEFAULT["id"]))
    return rules


def test_the_table_has_what_the_text_is_checked_against():
    assert C7_DEFAULT["templateEngineVersion"] and C7["springBoot"] and C7["java"]
    assert all(KOGITO.get(k) for k in ("kogito", "quarkus", "springBoot", "java"))


def test_camunda7_text_agrees_with_the_table():
    problems = []
    for rel in C7_FILES:
        problems += disagreements(rel, text(rel), c7_rules(rel))
    assert not problems, "Camunda 7 version text drifted from .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json:\n" + "\n".join(problems)


def test_kogito_text_agrees_with_the_table():
    rules = [
        ("Kogito", r"Kogito(?: / Apache KIE)?\s*\|\s*(\d+\.\d+\.\d+)", KOGITO["kogito"]),
        ("Kogito", r"Kogito (\d+\.\d+\.\d+)", KOGITO["kogito"]),
        ("Spring Boot", r"Spring Boot (\d+\.\d+\.\d+)", KOGITO["springBoot"]),
        ("Spring Boot", r"Spring Boot\s*\|\s*(\d+\.\d+\.\d+)", KOGITO["springBoot"]),
        ("Quarkus", r"Quarkus (\d+\.\d+\.\d+)", KOGITO["quarkus"]),
        ("Quarkus", r"Quarkus\s*\|\s*(\d+\.\d+\.\d+)", KOGITO["quarkus"]),
        ("JDK", r"JDK\s*\|\s*(\d+) minimum", KOGITO["java"]),
    ]
    problems = []
    for rel in KOGITO_FILES:
        problems += disagreements(rel, text(rel), rules)
    assert len(KOGITO_FILES) > 1, "no kogito spring-boot references were found"
    assert not problems, "Kogito version text drifted from .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json:\n" + "\n".join(problems)


def test_the_parity_check_catches_a_drifted_literal():
    drifted = "Camunda 7.23.0 on Spring Boot 3.4.1, Java 17; executionPlatformVersion: \"7.22.0\""
    assert len(disagreements("x.md", drifted, c7_rules("x.md"))) == 5  # Spring Boot, Java, two Camunda 7 releases and the platform version
    assert disagreements("x.md", "Spring Boot 3.5.5, Java 21 and Camunda 7.24.0", c7_rules("x.md")) == []
