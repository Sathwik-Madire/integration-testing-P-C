import re

import pytest

from mfixtures import REPO_ROOT, run_tool

OFFICIAL_CLI = REPO_ROOT / ".tools" / "diagram-converter"


@pytest.mark.parametrize("converter", [
    pytest.param("official", marks=pytest.mark.skipif(
        not OFFICIAL_CLI.exists(), reason="official Diagram Converter CLI not downloaded in .tools/")),
    "builtin",
])
def test_field_injection_carried_into_io_mapping(workspace, converter):
    done = run_tool("convert_models.py", "--project", str(workspace), "--converter", converter, "--force")
    assert done.returncode == 0, done.stdout + done.stderr
    bpmn = (workspace / "resources" / "loan-origination.bpmn").read_text(encoding="utf8")
    sources = re.findall(r'<zeebe:input source="([^"]*)" target="notificationType"', bpmn)
    assert sorted(sources) == ["=&quot;APPROVED&quot;", "=&quot;DECLINED&quot;"]
    assert "camunda:field" not in bpmn
