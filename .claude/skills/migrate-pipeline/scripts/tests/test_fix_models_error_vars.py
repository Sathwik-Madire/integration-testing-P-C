from mfixtures import run_tool
from lxml import etree

NS = {"b": "http://www.omg.org/spec/BPMN/20100524/MODEL", "z": "http://camunda.org/schema/zeebe/1.0"}


def _prepare(ws):
    assert run_tool("convert_models.py", "--project", str(ws), "--converter", "builtin", "--force").returncode == 0
    assert run_tool("fix_models.py", "--project", str(ws), "insert-gateways").returncode == 0
    assert run_tool("fix_models.py", "--project", str(ws), "set-correlation",
                    "--message", "DocumentsReceived", "--key", "=businessKey").returncode == 0


def _outputs(ws):
    result = {}
    for f in (ws / "resources").glob("*.bpmn"):
        root = etree.parse(str(f)).getroot()
        errors = {e.get("id"): e.get("errorCode") for e in root.iter("{%s}error" % NS["b"])}
        for ev in root.iter("{%s}boundaryEvent" % NS["b"]):
            d = ev.find("b:errorEventDefinition", NS)
            if d is not None and errors.get(d.get("errorRef")) == "LOAN_REJECTED":
                result[ev.get("id")] = [o.get("target") for o in ev.findall("b:extensionElements/z:ioMapping/z:output", NS)]
    return result


def _map(ws, error="LOAN_REJECTED"):
    return run_tool("fix_models.py", "--project", str(ws), "map-error-variables",
                    "--error", error, "--vars", "creditScore,reviewSla")


def test_boundary_gets_outputs_and_gate_passes(workspace):
    _prepare(workspace)
    done = _map(workspace)
    assert done.returncode == 0, done.stdout + done.stderr
    assert _outputs(workspace) == {"Event_LoanRejected": ["creditScore", "reviewSla"]}
    gate = run_tool("migration_quality_gate.py", "--project", str(workspace))
    assert gate.returncode == 0, gate.stdout


def test_idempotent(workspace):
    _prepare(workspace)
    _map(workspace)
    again = _map(workspace)
    assert again.returncode == 0
    assert _outputs(workspace) == {"Event_LoanRejected": ["creditScore", "reviewSla"]}


def test_unknown_error_code_fails(workspace):
    _prepare(workspace)
    done = _map(workspace, "NO_SUCH_ERROR")
    assert done.returncode != 0
    assert "NO_SUCH_ERROR" in done.stderr
