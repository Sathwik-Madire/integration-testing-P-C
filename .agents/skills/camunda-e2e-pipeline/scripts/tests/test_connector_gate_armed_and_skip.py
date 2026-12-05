"""Studio writes the empty signed choices file for every build, and "Do not build this step" is a signed skip that names no alternative: the Stage 2 gate
lets a project with no connector step through, does not wait for a skipped step, and nothing may be bound for one."""
from test_check3b_user_choices import LEAVE, binding, messages, write_signed

SKIP = {"decision": "skip", "chosenAt": "2026-11-28T10:00:00.000Z"}


def query():
    import sys
    from pathlib import Path

    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import graph_query

    return graph_query


def test_an_armed_file_does_not_hold_a_project_with_no_connector_step(gcheck, tmp_path):
    path, key = write_signed(tmp_path, {})
    graph = {"nodes": [{"id": "S1", "type": "step"}]}
    assert query().cmd_phase1_pending(graph, {}, path, key) == 0
    report = gcheck.Report("demo")
    gcheck.check_3b_user_choices({}, "demo", report, tmp_path, path, key)
    assert report.errors == []


def test_an_armed_file_holds_the_connector_step_until_the_person_answers(tmp_path, capsys):
    path, key = write_signed(tmp_path, {})
    assert query().cmd_phase1_pending({"nodes": [{"id": "C1", "type": "connector"}]}, {}, path, key) == 1
    assert "AWAITING-CHOICE" in capsys.readouterr().out


def test_a_step_the_person_chose_not_to_build_needs_no_binding(tmp_path):
    path, key = write_signed(tmp_path, {"C1": SKIP, "C2": LEAVE})
    graph = {"nodes": [{"id": "C1", "type": "connector"}, {"id": "C2", "type": "connector"}]}
    assert query().cmd_phase1_pending(graph, {"connectorBindings": [{"connectorNodeId": "C2"}]}, path, key) == 0


def test_anything_bound_for_it_is_refused_in_those_words(gcheck, tmp_path):
    path, key = write_signed(tmp_path, {"C1": SKIP})
    report = gcheck.Report("demo")
    bindings = {"connectorBindings": [binding(chosenBy="agent")], "workerBindings": [{"connectorNodeId": "C1", "workerType": "send-it"}]}
    gcheck.check_3b_user_choices(bindings, "demo", report, tmp_path, path, key)
    found = [m for m in messages(report) if "chose in Studio not to build this step" in m]
    assert len(found) == 2 and any("send-it" in m for m in found)
