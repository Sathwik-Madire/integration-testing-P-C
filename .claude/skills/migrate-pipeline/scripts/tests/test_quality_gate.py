import pytest

from mfixtures import run_tool


def _convert(ws):
    done = run_tool("convert_models.py", "--project", str(ws), "--converter", "builtin", "--force")
    assert done.returncode == 0, done.stdout + done.stderr


def test_gate_fails_without_stage2_fixes(workspace):
    _convert(workspace)
    gate = run_tool("migration_quality_gate.py", "--project", str(workspace))
    assert gate.returncode != 0
    assert gate.stdout.count("ERROR MESSAGE_SUBSCRIPTION") == 1
    assert gate.stdout.count("ERROR CONDITIONAL_FLOW") == 2


def test_gate_passes_after_fix_models(workspace):
    _convert(workspace)
    assert "1 gateway(s) inserted" in run_tool("fix_models.py", "--project", str(workspace), "insert-gateways").stdout
    fixed = run_tool("fix_models.py", "--project", str(workspace), "set-correlation",
                     "--message", "DocumentsReceived", "--key", "=businessKey")
    assert fixed.returncode == 0, fixed.stdout + fixed.stderr
    gate = run_tool("migration_quality_gate.py", "--project", str(workspace))
    assert gate.returncode == 0, gate.stdout
    assert "PASSED (0 error(s), 0 warning(s))" in gate.stdout


def _inject_juel(ws, expr):
    from lxml import etree
    bpmn = sorted((ws / "resources").glob("*.bpmn"))[0]
    tree = etree.parse(str(bpmn))
    flow = next(iter(tree.getroot().iter("{http://www.omg.org/spec/BPMN/20100524/MODEL}sequenceFlow")))
    cond = etree.SubElement(flow, "{http://www.omg.org/spec/BPMN/20100524/MODEL}conditionExpression")
    cond.text = expr
    tree.write(str(bpmn), xml_declaration=True, encoding="UTF-8")


@pytest.mark.parametrize("expr", ["#{amount > 100}", "${amount > 100}"])
def test_direction4_agrees_with_gate_on_juel_residue(workspace, expr):
    _convert(workspace)
    _inject_juel(workspace, expr)
    gate = run_tool("migration_quality_gate.py", "--project", str(workspace))
    assert "JUEL_RESIDUE" in gate.stdout, gate.stdout
    check = run_tool("migration_check.py", "--project", str(workspace), "--no-evidence")
    line = next(ln for ln in check.stdout.splitlines() if "NO C7 RESIDUE" in ln)
    assert " ERROR " in line and "JUEL" in line, line
