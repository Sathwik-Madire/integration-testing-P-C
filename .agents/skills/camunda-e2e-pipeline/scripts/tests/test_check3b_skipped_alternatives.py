"""Check [3b] and the Stage 2 gate with alternatives: two connector steps that are alternatives for one decision step (provider A or provider B) are chosen once in
Studio. The pick is recorded for one of them and the other is recorded as skipped: nothing may be bound for it, and the gate does not wait for it."""
import json
import sys
from pathlib import Path

import pytest

from camunda_check_support import messages
from test_check3b_user_choices import KEY, LEAVE, binding, library, write_signed  # noqa: F401  (the fixtures and helpers of the [3b] tests)

PICK = {"decision": "user", "templateId": "notify.customer", "templateVersion": 2, "source": "orkest", "chosenAt": "2026-11-09T10:00:00.000Z"}
SKIP = {"decision": "skip", "alternativeTo": "C2", "chosenAt": "2026-11-09T10:00:00.000Z"}


@pytest.fixture
def run3b(gcheck, library, tmp_path):
    def _run(choices, *bindings):
        path, key_file = write_signed(tmp_path, choices)
        report = gcheck.Report("demo")
        gcheck.check_3b_user_choices({"connectorBindings": list(bindings)}, "demo", report, library, path, key_file)
        return report
    return _run


def test_the_pick_is_bound_and_the_skipped_alternative_has_no_binding(run3b):
    assert run3b({"C2": PICK, "C3": SKIP}, binding(connectorNodeId="C2")).errors == []


def test_binding_the_alternative_the_person_did_not_pick_is_caught(run3b):
    other = binding(connectorNodeId="C3", bpmnElementId="Task_B", chosenBy="agent", source="builtin", templateId="vendor.sample.alpha.v2")
    report = run3b({"C2": PICK, "C3": SKIP}, binding(connectorNodeId="C2"), other)
    assert any("C3: the person chose another connector for this decision step" in m and "vendor.sample.alpha.v2" in m for m in messages(report))


def test_a_skipped_alternative_without_the_pick_being_bound_still_reports_the_pick_missing(run3b):
    report = run3b({"C2": PICK, "C3": SKIP})
    assert any("C2: the person's choice in Studio is not in connectorBindings" in m for m in messages(report))
    assert not any(m.startswith("C3:") for m in messages(report))


def test_the_agent_may_not_claim_a_person_choice_for_a_skipped_alternative(run3b):
    claimed = binding(connectorNodeId="C3", bpmnElementId="Task_B")
    report = run3b({"C2": PICK, "C3": SKIP}, binding(connectorNodeId="C2"), claimed)
    assert any("C3:" in m and "chosenBy is user" in m for m in messages(report))


@pytest.fixture
def gate(tmp_path):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import graph_query

    graph = {"nodes": [{"id": "C2", "type": "connector"}, {"id": "C3", "type": "connector"}, {"id": "C4", "type": "connector"}]}

    def _run(choices, bound):
        bindings = {"connectorBindings": [{"connectorNodeId": n} for n in bound], "workerBindings": []}
        path, key_file = write_signed(tmp_path, choices)
        return graph_query.cmd_phase1_pending(graph, bindings, path, key_file)
    return _run


def test_the_gate_does_not_wait_for_a_skipped_alternative_to_be_bound(gate):
    assert gate({"C2": PICK, "C3": SKIP, "C4": LEAVE}, ["C2", "C4"]) == 0


def test_the_gate_still_waits_for_a_step_with_no_choice_and_for_the_pick_to_be_bound(gate, capsys):
    assert gate({"C2": PICK, "C3": SKIP}, ["C2"]) == 1
    assert "AWAITING-CHOICE" in capsys.readouterr().out
    assert gate({"C2": PICK, "C3": SKIP, "C4": LEAVE}, ["C4"]) == 1
    assert "PHASE1-INCOMPLETE" in capsys.readouterr().out


def test_a_skip_is_only_trusted_when_studio_wrote_it(gate, tmp_path, capsys):
    path, key_file = write_signed(tmp_path, {"C2": PICK, "C4": LEAVE})
    data = json.loads(path.read_text(encoding="utf-8"))
    data["choices"]["C3"] = SKIP
    path.write_text(json.dumps(data), encoding="utf-8")
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import graph_query

    graph = {"nodes": [{"id": "C2", "type": "connector"}, {"id": "C3", "type": "connector"}, {"id": "C4", "type": "connector"}]}
    bindings = {"connectorBindings": [{"connectorNodeId": "C2"}, {"connectorNodeId": "C4"}], "workerBindings": []}
    assert graph_query.cmd_phase1_pending(graph, bindings, path, key_file) == 1
    assert "CHOICES-INVALID" in capsys.readouterr().out
