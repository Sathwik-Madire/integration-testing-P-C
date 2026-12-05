"""The migration tools read every version from .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json; none is written in the tools."""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from mfixtures import MIGRATION_SKILLS, REPO_ROOT, _SKILLS, run_tool  # first: puts the migration skills' scripts on sys.path

from c7c8 import common, official, preflight

TABLE = json.loads((REPO_ROOT / ".claude" / "skills" / "camunda-e2e-pipeline" / "scripts" / "camunda-versions.json").read_text(encoding="utf-8"))
ROWS = {v["id"]: v for v in TABLE["versions"]}


def test_targets_come_from_the_rows_that_record_a_migration_stack():
    assert common.SUPPORTED_TARGETS == tuple(v["id"] for v in TABLE["versions"] if v["migration"])
    assert common.DEFAULT_TARGET == TABLE["default"] and common.DEFAULT_TARGET in common.SUPPORTED_TARGETS


def test_converter_version_is_the_rows():
    for target in common.SUPPORTED_TARGETS:
        assert official.converter_version(target) == ROWS[target]["migration"]["diagramConverter"]


def test_app_stack_uses_the_target_row_and_falls_back_to_the_default_row_where_it_has_none():
    default = ROWS[TABLE["default"]]["migration"]
    for target in common.SUPPORTED_TARGETS:
        stack = common.app_stack(target)
        for key in ("springBoot", "java", "starterVersion", "processTestVersion", "httpclient5", "httpcore5"):
            own = ROWS[target]["migration"][key]
            assert stack[key] == (own if own is not None else default[key])
        assert all(stack[k] for k in ("springBoot", "starterVersion", "processTestVersion"))


def test_an_unsupported_target_is_refused():
    with pytest.raises(SystemExit):
        common.app_stack("8.7")


def test_generated_pom_carries_the_table_versions_and_no_placeholder(workspace):
    assert run_tool("convert_models.py", "--project", str(workspace), "--converter", "builtin", "--force").returncode == 0
    done = run_tool("generate_app.py", "--project", str(workspace))
    assert done.returncode == 0, done.stdout + done.stderr
    pom = (workspace / "app" / "pom.xml").read_text(encoding="utf-8")
    stack = common.app_stack(common.DEFAULT_TARGET)
    assert f"<version>{stack['springBoot']}</version>" in pom
    assert f"<camunda.version>{stack['starterVersion']}</camunda.version>" in pom
    assert f"<java.version>{stack['java']}</java.version>" in pom
    assert f"<httpclient5.version>{stack['httpclient5']}</httpclient5.version>" in pom
    assert "{{" not in pom


def test_no_tool_or_template_hard_codes_a_camunda_version():
    literal = re.compile(r"\b8\.(?:8|9|10)\.\d+\b|\b4\.0\.8\b|\b0\.3\.10\b|\b5\.6\.5\b|\b5\.4\.4\b")
    offenders = []
    sources = [p for skill in MIGRATION_SKILLS for p in (_SKILLS / skill / "scripts").rglob("*.py") if "tests" not in p.parts and "samples" not in p.parts]
    sources.append(REPO_ROOT / ".claude" / "skills" / "c8-worker-app" / "references" / "pom-template.xml")
    for path in sources:
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if literal.search(line):
                offenders.append(f"{path.relative_to(REPO_ROOT).as_posix()}:{number}: {line.strip()[:100]}")
    assert not offenders, "versions must come from .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json:\n" + "\n".join(offenders)
