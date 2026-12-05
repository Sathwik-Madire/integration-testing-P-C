"""Check [3b]: a connector the person chose is kept, as chosen. Each way of ignoring a choice must raise an error that names it."""
import json

import pytest

from camunda_check_support import messages


def binding(**over):
    base = {
        "connectorNodeId": "C1", "decision": "custom-template", "decisionReason": "the person chose it", "templateId": "notify.customer",
        "templateVersion": 2, "modelerTemplateVersion": 2, "confirmedAt": "2026-11-09T10:00:00Z", "bpmnElementId": "Task_Notify",
        "chosenBy": "user", "source": "orkest", "userChoice": "Use the Notify customer template from our library",
    }
    base.update(over)
    return base


@pytest.fixture
def library(tmp_path):
    """Studio's copy of the template library for a project: BRD/<slug>/organization/connectors/<id>.json."""
    folder = tmp_path / "organization" / "connectors"
    folder.mkdir(parents=True)
    (folder / "notify.customer.json").write_text(json.dumps({"id": "notify.customer", "name": "Notify customer", "version": 2}), encoding="utf-8")
    return folder


@pytest.fixture
def check3b(gcheck, library):
    def _run(*bindings, library_dir=library):
        report = gcheck.Report("demo")
        gcheck.check_3b_user_choices({"connectorBindings": list(bindings)}, "demo", report, library_dir)
        return report
    return _run


def test_nothing_to_enforce_when_the_agent_chose_everything(check3b):
    assert check3b(binding(chosenBy="agent", source=None)).errors == []
    assert check3b(binding(chosenBy=None)).errors == []
    assert check3b().errors == []


def test_a_complete_user_choice_in_the_library_passes(check3b):
    report = check3b(binding())
    assert report.errors == [] and report.warnings == []


@pytest.mark.parametrize("source", ["orkest", "hub", "marketplace"])
def test_every_library_source_is_checked_against_studios_copy(check3b, source):
    assert check3b(binding(source=source)).errors == []
    report = check3b(binding(source=source, templateId="not.in.library"))
    assert any("is not in Studio's library" in m for m in messages(report))


def test_a_hub_template_that_was_never_added_to_the_library_is_refused_with_the_way_forward(gcheck, library):
    report = gcheck.Report("demo")
    gcheck.check_3b_user_choices({"connectorBindings": [binding(source="hub", templateId="hub.only")]}, "demo", report, library)
    assert [e["detail"] for e in report.errors] == ["A template from the Hub catalog has to be added in Settings > Connectors first."]


def test_a_choice_must_say_what_the_person_chose_and_where_it_came_from(check3b):
    assert any("userChoice does not say" in m for m in messages(check3b(binding(userChoice=""))))
    assert any("userChoice does not say" in m for m in messages(check3b(binding(userChoice="   "))))
    assert any("needs a source" in m for m in messages(check3b(binding(source=None))))
    assert any("needs a source" in m for m in messages(check3b(binding(source="somewhere"))))


@pytest.mark.parametrize("field", ["templateVersion", "modelerTemplateVersion"])
def test_the_versions_must_be_the_version_in_studios_library(check3b, field):
    report = check3b(binding(**{field: 7}))
    assert any(f"{field} is 7" in m and "is version 2" in m for m in messages(report))


def test_another_template_bound_to_the_same_step_or_element_conflicts_with_the_choice(check3b):
    same_node = binding(templateId="other.template", chosenBy="agent", source="builtin", bpmnElementId="Task_Other")
    same_element = binding(connectorNodeId="C2", templateId="other.template", chosenBy="agent", source="builtin")
    assert any("conflicts with the person's choice" in m for m in messages(check3b(binding(), same_node)))
    assert any("conflicts with the person's choice" in m for m in messages(check3b(binding(), same_element)))
    # the same template twice is not a conflict
    assert check3b(binding(), binding(connectorNodeId="C2", chosenBy="agent")).errors == []


def test_a_builtin_choice_needs_no_library_file(check3b, tmp_path):
    report = check3b(binding(source="builtin", templateId="vendor.sample.alpha.v2"), library_dir=tmp_path / "missing")
    assert report.errors == [] and report.warnings == []


def test_a_missing_library_copy_is_a_warning_not_a_guess(check3b, tmp_path):
    report = check3b(binding(), library_dir=tmp_path / "missing")
    assert report.errors == []
    assert any("was not verified" in m for m in messages(report, "warnings"))


def test_the_schema_accepts_the_three_new_fields(gcheck):
    from pathlib import Path
    schema = json.loads((Path(gcheck.__file__).parent / "graph_schema.json").read_text(encoding="utf-8"))

    def find(node):
        """The properties of connectorBindings items, wherever the schema keeps them."""
        if isinstance(node, dict):
            if "connectorBindings" in node.get("properties", {}):
                return node["properties"]["connectorBindings"]["items"]["properties"]
            for value in node.values():
                found = find(value)
                if found is not None:
                    return found
        elif isinstance(node, list):
            for value in node:
                found = find(value)
                if found is not None:
                    return found
        return None

    props = find(schema)
    assert props is not None and {"chosenBy", "source", "userChoice"} <= set(props)
    assert props["chosenBy"]["enum"] == ["user", "agent"]
    assert props["source"]["enum"] == ["orkest", "hub", "builtin", "marketplace"]


def _listed(library, builtin):
    (library / "_candidates.json").write_text(json.dumps({"orkest": [], "hub": [], "builtin": builtin}), encoding="utf-8")


def test_a_builtin_choice_must_be_one_studio_listed_for_the_camunda_version(check3b, library):
    _listed(library, [{"templateId": "vendor.sample.alpha.v2", "name": "Sample Alpha", "version": 18, "versions": [18, 17, 14]}])
    ok = binding(source="builtin", templateId="vendor.sample.alpha.v2", templateVersion=17, modelerTemplateVersion=17)
    assert check3b(ok).errors == []
    unknown = check3b(binding(source="builtin", templateId="io.camunda.connectors.Nothing.v1"))
    assert any("is not among the built-in connectors Studio listed" in m for m in messages(unknown))


@pytest.mark.parametrize("field", ["templateVersion", "modelerTemplateVersion"])
def test_a_builtin_version_that_does_not_work_with_the_camunda_version_is_refused(check3b, library, field):
    _listed(library, [{"templateId": "vendor.sample.alpha.v2", "name": "Sample Alpha", "version": 18, "versions": [18, 17, 14]}])
    fields = {"templateVersion": 17, "modelerTemplateVersion": 17, field: 9}
    report = check3b(binding(source="builtin", templateId="vendor.sample.alpha.v2", **fields))
    assert any(f"{field} is 9" in m and "18, 17, 14" in m for m in messages(report))


def test_a_builtin_choice_is_not_checked_when_studio_listed_no_built_in_connectors(check3b, library):
    _listed(library, [])
    assert check3b(binding(source="builtin", templateId="anything.at.all")).errors == []


# ---------------------------------------------------------------- Studio's own record of the person's choices (signed, written only by Studio)
import hashlib  # noqa: E402
import hmac  # noqa: E402
import sys  # noqa: E402
from pathlib import Path  # noqa: E402

KEY = "ab" * 32


def write_signed(folder, choices, required=True, key=KEY):
    """What Studio writes: the choices, signed with its key. Returns (choices file, key file)."""
    key_file = folder / "choice-key"
    key_file.write_text(key, encoding="utf-8")
    body = {"schemaVersion": 1, "required": required, "choices": choices}
    signature = hmac.new(bytes.fromhex(key), json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii"), hashlib.sha256).hexdigest()
    path = folder / "demo-connector-choices.json"
    path.write_text(json.dumps({**body, "signature": signature}), encoding="utf-8")
    return path, key_file


PICK = {"decision": "user", "templateId": "notify.customer", "templateVersion": 2, "source": "orkest", "chosenAt": "2026-11-09T10:00:00.000Z"}
LEAVE = {"decision": "agent", "chosenAt": "2026-11-09T10:00:00.000Z"}


@pytest.fixture
def studio(gcheck, library, tmp_path):
    def _run(choices, *bindings, required=True, tamper=None, key=KEY, with_key=True):
        path, key_file = write_signed(tmp_path, choices, required, key)
        if tamper:
            data = json.loads(path.read_text(encoding="utf-8"))
            tamper(data)
            path.write_text(json.dumps(data), encoding="utf-8")
        if not with_key:
            key_file.unlink()
        report = gcheck.Report("demo")
        gcheck.check_3b_user_choices({"connectorBindings": list(bindings)}, "demo", report, library, path, key_file)
        return report
    return _run


def test_the_agent_binding_exactly_what_the_person_chose_in_studio_passes(studio):
    assert studio({"C1": PICK}, binding()).errors == []


def test_a_choice_in_studio_with_no_binding_is_caught(studio):
    report = studio({"C1": PICK, "C2": PICK}, binding())
    assert any("C2: the person's choice in Studio is not in connectorBindings" in m for m in messages(report))


def test_a_different_template_than_the_person_chose_is_caught_even_when_it_claims_to_be_the_persons(studio):
    other = binding(templateId="vendor.sample.alpha.v2", source="builtin")
    report = studio({"C1": PICK}, other)
    assert any("the person chose notify.customer v2 (orkest) in Studio, but connectorBindings holds vendor.sample.alpha.v2" in m for m in messages(report))


@pytest.mark.parametrize("field,value", [("templateVersion", 3), ("source", "hub"), ("chosenBy", "agent")])
def test_a_binding_that_differs_from_the_pick_in_version_source_or_who_chose_is_caught(studio, field, value):
    report = studio({"C1": PICK}, binding(**{field: value}))
    assert any("in Studio, but connectorBindings holds" in m for m in messages(report))


def test_leaving_the_step_to_the_agent_needs_the_agents_own_reason_and_may_not_claim_the_persons_choice(studio):
    assert studio({"C1": LEAVE}, binding(chosenBy="agent", source="builtin", templateId="x.y", templateVersion=1, modelerTemplateVersion=1, userChoice=None)).errors == []
    claimed = studio({"C1": LEAVE}, binding())
    assert any("the person left this step to the agent" in m for m in messages(claimed))
    no_reason = studio({"C1": LEAVE}, binding(chosenBy="agent", source="builtin", decisionReason="  "))
    assert any("decisionReason must say why" in m for m in messages(no_reason))


def test_the_agent_may_not_claim_a_choice_studio_never_recorded(studio):
    report = studio({}, binding())
    assert any("Studio recorded no such choice by the person" in m for m in messages(report))


@pytest.mark.parametrize("how", ["edited", "other_key", "no_key"])
def test_a_choices_file_not_written_by_studio_is_not_trusted(studio, how):
    if how == "edited":
        report = studio({"C1": PICK}, binding(), tamper=lambda d: d["choices"]["C1"].update(templateId="forged.template"))
    elif how == "other_key":
        report = studio({"C1": PICK}, binding(), tamper=lambda d: d.update(signature="00" * 32))
    else:
        report = studio({"C1": PICK}, binding(), with_key=False)
    assert any("only Studio may write it" in m for m in messages(report))


def test_without_studios_record_the_check_behaves_as_before(gcheck, library, tmp_path):
    report = gcheck.Report("demo")
    gcheck.check_3b_user_choices({"connectorBindings": [binding()]}, "demo", report, library, tmp_path / "none.json", tmp_path / "choice-key")
    assert report.errors == []


# ---------------------------------------------------------------- the gate at Stage 2: the agent cannot finish the connector step before the person chose
@pytest.fixture
def gate(tmp_path):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import graph_query

    graph = {"nodes": [{"id": "C1", "type": "connector"}, {"id": "C2", "type": "connector"}, {"id": "S1", "type": "step"}]}

    def _run(choices=None, bound=("C1", "C2"), required=True, **kw):
        bindings = {"connectorBindings": [{"connectorNodeId": n} for n in bound], "workerBindings": []}
        if choices is None:
            return graph_query.cmd_phase1_pending(graph, bindings, None)
        path, key_file = write_signed(tmp_path, choices, required, **kw)
        return graph_query.cmd_phase1_pending(graph, bindings, path, key_file)
    return _run


def test_the_gate_waits_for_the_person_while_a_connector_step_has_no_recorded_choice(gate, capsys):
    assert gate({"C1": PICK}) == 1
    out = capsys.readouterr().out
    assert "AWAITING-CHOICE" in out and "C2" in out and "C1" not in out.split("AWAITING-CHOICE")[1].split("\n", 1)[1]


def test_the_gate_opens_when_every_connector_step_has_a_choice_either_way(gate):
    assert gate({"C1": PICK, "C2": LEAVE}) == 0


def test_the_gate_does_not_ask_when_studio_asked_nothing(gate):
    assert gate(None) == 0


def test_the_gate_ignores_the_choices_file_when_it_is_not_required(gate):
    assert gate({}, required=False) == 0


def test_the_gate_refuses_a_choices_file_the_agent_edited_or_that_cannot_be_checked(tmp_path, capsys):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import graph_query

    graph = {"nodes": [{"id": "C1", "type": "connector"}]}
    bindings = {"connectorBindings": [{"connectorNodeId": "C1"}], "workerBindings": []}
    path, key_file = write_signed(tmp_path, {})
    # the agent adds its own entry to the person's file to get past the gate
    data = json.loads(path.read_text(encoding="utf-8"))
    data["choices"]["C1"] = LEAVE
    path.write_text(json.dumps(data), encoding="utf-8")
    assert graph_query.cmd_phase1_pending(graph, bindings, path, key_file) == 1
    assert "CHOICES-INVALID" in capsys.readouterr().out
    # and a file whose key is not here cannot be trusted either
    path2, key2 = write_signed(tmp_path, {"C1": LEAVE})
    key2.unlink()
    assert graph_query.cmd_phase1_pending(graph, bindings, path2, key2) == 1
    assert "CHOICES-INVALID" in capsys.readouterr().out
