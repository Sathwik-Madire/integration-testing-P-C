"""Flow page tables (S/L sections), on records in the real PR7d framing (see synth.framed_record)."""
from __future__ import annotations

import struct

import pytest

import synth
from parsers import flow_pages
from parsers.instances_parser import build_record_index, parse_record_sections
from parsers.pega_rule_model import build_rule_model

S_TYPE = "@Z:sTN:"


def sections_of(record: bytes) -> dict[str, bytes]:
    return parse_record_sections(record, 0)["sections"]


def connector_page(connector_id, source, target, *, label="Go", cls="Data-MO-Connector-Transition"):
    return [
        ("pxObjClass", S_TYPE, cls), ("pyMOId", S_TYPE, connector_id), ("pyFrom", S_TYPE, source), ("pyTo", S_TYPE, target),
        ("pyMOName", S_TYPE, label), ("pyConditionType", S_TYPE, "Action"), ("pyExpression", S_TYPE, "Approve"),
        ("pyLikelihood", S_TYPE, "100"), ("pyConnectorType", S_TYPE, "Transition"),
    ]


def shape_page(shape_id, caption, *, x="10", with_coord=True, cls="Data-MO-Activity-Assignment"):
    page = [("pxObjClass", S_TYPE, cls), ("pyMOId", S_TYPE, shape_id), ("pyMOName", S_TYPE, caption), ("pyShapeDisplayName", S_TYPE, "Assignment")]
    if with_coord:
        page += [("pyCoordX", S_TYPE, x), ("pyCoordY", S_TYPE, "20")]
    return page


@pytest.fixture
def record_with_pages():
    pages = [
        [("pxObjClass", S_TYPE, "Rule-Obj-Flow"), ("pyRuleName", S_TYPE, "ORDERFLOW"), ("pxSubscript", S_TYPE, None)],
        shape_page("Assignment1", "Review order"),
        connector_page("Transition1", "Assignment1", "ENDNORMAL"),
    ]
    return synth.framed_record(synth.framed_flow_items("ORDERFLOW", "SHOP-WORK"), pages), pages


# ------------------------------------------------------------------------------------------------ the fixture itself
def test_the_synthetic_record_keeps_the_invariants_read_from_real_records(record_with_pages):
    record, _ = record_with_pages
    parsed = parse_record_sections(record, 0)
    secs = parsed["sections"]
    assert list(secs) == ["P", "S", "L", "M", "H"] or set(secs) == set("PSLMH")
    assert parsed["record_size"] == len(record)
    assert struct.unpack(">I", secs["L"][4:8])[0] == len(secs["L"])
    assert struct.unpack(">I", secs["S"][4:8])[0] == len(secs["S"])
    assert struct.unpack(">I", secs["S"][0:4])[0] == len(record) - len(secs["H"]) + 8
    assert secs["P"] == record[5:33], "P lies inside the section header table, as in real records"


def test_the_record_index_resolves_the_synthetic_record(record_with_pages):
    record, _ = record_with_pages
    index = build_record_index(b"\x00" * 7 + record + b"\x01" * 3)
    assert len(index) == 1
    assert index[0]["offset"] == 7 and index[0]["metadata"]["pyRuleName"] == "ORDERFLOW"
    assert index[0]["metadata"]["pxInsName"] == "SHOP-WORK!ORDERFLOW"


# ------------------------------------------------------------------------------------------------------ page tables
def test_decode_pages_round_trips_the_pages_the_builder_wrote(record_with_pages):
    record, pages = record_with_pages
    decoded = flow_pages.decode_pages(sections_of(record))
    assert decoded is not None and len(decoded) == len(pages)
    for page, entries in zip(decoded, pages):
        assert set(page["properties"]) == {key for key, _, _ in entries}
        for key, type_text, value in entries:
            prop = page["properties"][key]
            assert prop["kind"] == "s" and prop["type"] == type_text and prop["value"] == value


def test_a_repeated_text_is_stored_once_and_both_entries_read_it():
    pages = [[("pyA", S_TYPE, "same"), ("pyB", S_TYPE, "same")]]
    record = synth.framed_record(["pxObjClass", "Rule-Obj-Flow"], pages)
    l = sections_of(record)["L"]
    assert l.count("same".encode("utf-16-be")) == 1
    decoded = flow_pages.decode_pages(sections_of(record))
    assert decoded[0]["properties"]["pyA"]["value"] == decoded[0]["properties"]["pyB"]["value"] == "same"


def test_container_entries_carry_a_page_reference_not_text():
    pages = [
        [("pxCases", "@Z:G*NData-Case:", 1), ("pxList", "@Z:LNEmbed:", None)],
        [("pyName", S_TYPE, "child")],
    ]
    decoded = flow_pages.decode_pages(sections_of(synth.framed_record(["pxObjClass", "x"], pages)))
    assert decoded[0]["properties"]["pxCases"] == {"kind": "G", "type": "@Z:G*NData-Case:", "ref": 1}
    assert decoded[0]["properties"]["pxList"]["ref"] is None and decoded[0]["properties"]["pxList"]["kind"] == "L"
    assert decoded[1]["properties"]["pyName"]["value"] == "child"


def test_an_empty_scalar_value_reads_as_none():
    decoded = flow_pages.decode_pages(sections_of(synth.framed_record(["pxObjClass", "x"], [[("pyA", S_TYPE, None)]])))
    assert decoded[0]["properties"]["pyA"]["value"] is None


def test_reference_slots_list_keys_types_and_scalar_values_only():
    pages = [[("pxCases", "@Z:G*NData-Case:", 1), ("pyA", S_TYPE, "v")], [("pyName", S_TYPE, None)]]
    secs = sections_of(synth.framed_record(["pxObjClass", "x"], pages))
    slots = flow_pages.reference_slots(secs)
    # page 0: 2 keys + 2 types + 1 scalar value (the container value is a page index); page 1: key + type (value empty)
    assert len(slots) == 2 + 2 + 1 + 2
    assert all(flow_pages._item(secs["L"], ref + 12) for _, ref in slots)


def test_reference_slots_is_none_when_the_table_does_not_validate():
    assert flow_pages.reference_slots({"S": b"", "L": b""}) is None
    secs = sections_of(synth.framed_record(["pxObjClass", "x"], [[("pyA", S_TYPE, "v")]]))
    assert flow_pages.reference_slots({"S": secs["S"], "L": b""}) is None


@pytest.mark.parametrize("sections", [{}, {"S": b"\x00" * 100}, {"L": b"\x00" * 100}, {"S": b"\x00" * 20, "L": b"\x00" * 100}])
def test_decode_pages_needs_both_sections_and_enough_structure(sections):
    assert flow_pages.decode_pages(sections) is None


def _mutated(record, change):
    secs = sections_of(record)
    s = bytearray(secs["S"])
    change(s)
    return {"S": bytes(s), "L": secs["L"]}


def test_decode_pages_refuses_a_header_that_announces_the_wrong_number_of_pages(record_with_pages):
    record, pages = record_with_pages

    def lie(s):
        s[8:13] = (len(pages) + 1).to_bytes(5, "big")

    assert flow_pages.decode_pages(_mutated(record, lie)) is None


def test_decode_pages_refuses_a_page_without_the_page_start_pattern(record_with_pages):
    record, _ = record_with_pages
    start = 13 + 4 * 3

    def smash(s):
        s[start + 1] = 0x7F

    assert flow_pages.decode_pages(_mutated(record, smash)) is None


def test_decode_pages_refuses_an_absurd_entry_count(record_with_pages):
    record, _ = record_with_pages
    start = 13 + 4 * 3

    def huge(s):
        s[start + 6:start + 10] = struct.pack(">I", 9999)

    assert flow_pages.decode_pages(_mutated(record, huge)) is None


def test_decode_pages_skips_an_entry_whose_text_is_not_readable(record_with_pages):
    record, _ = record_with_pages
    start = 13 + 4 * 3 + 22

    def bad_type(s):
        s[start + 8:start + 12] = struct.pack(">I", 3)  # a type offset that is not an item start

    decoded = flow_pages.decode_pages(_mutated(record, bad_type))
    assert decoded is not None and "pxObjClass" not in decoded[0]["properties"]
    assert "pyRuleName" in decoded[0]["properties"]


def test_decode_pages_resynchronises_over_a_few_extra_bytes_between_pages(record_with_pages):
    record, pages = record_with_pages
    secs = sections_of(record)
    s = secs["S"]
    first = 13 + 4 * len(pages)
    size0 = 22 + 16 * (len(pages[0]) - 1) + 12
    widened = s[:first + size0] + b"\x01\x02\x03" + s[first + size0:]
    decoded = flow_pages.decode_pages({"S": widened, "L": secs["L"]})
    assert decoded is not None and len(decoded) == 3 and "pyMOId" in decoded[1]["properties"]


def test_decode_pages_pads_a_last_page_cut_short_by_four_bytes_and_drops_only_the_cut_entry():
    pages = [[("pyA", S_TYPE, "v")], [("pyB", S_TYPE, "w"), ("pyC", S_TYPE, "x")]]
    secs = sections_of(synth.framed_record(["pxObjClass", "x"], pages))
    cut = {"S": secs["S"][:-4], "L": secs["L"]}
    decoded = flow_pages.decode_pages(cut)
    assert decoded is not None and len(decoded) == 2
    assert decoded[1]["properties"]["pyB"]["value"] == "w" and "pyC" not in decoded[1]["properties"]


def test_decode_pages_accepts_an_empty_last_container_page():
    pages = [[("pyA", S_TYPE, "v")], []]
    secs = sections_of(synth.framed_record(["pxObjClass", "x"], pages))
    decoded = flow_pages.decode_pages(secs)
    assert decoded is not None and decoded[1]["properties"] == {}


# ------------------------------------------------------------------------------------------------------ flow model
def test_flow_page_model_reads_shapes_and_connectors(record_with_pages):
    record, _ = record_with_pages
    model = flow_pages.flow_page_model(flow_pages.decode_pages(sections_of(record)))
    assert [s["id"] for s in model["shapes"]] == ["Assignment1"]
    assert model["shapes"][0]["label"] == "Review order" and model["shapes"][0]["x"] == "10"
    assert model["shapes"][0]["properties"]["pyShapeDisplayName"] == "Assignment"
    assert model["connectors"] == [{
        "id": "Transition1", "from": "Assignment1", "to": "ENDNORMAL", "label": "Go", "condition_type": "Action",
        "expression": "Approve", "likelihood": "100", "connector_type": "Transition",
        "object_class": "Data-MO-Connector-Transition",
    }]


def test_flow_page_model_ignores_shapes_without_coordinates_and_connectors_without_ends():
    pages = [shape_page("A", "x", with_coord=False), connector_page("T", "A", ""), connector_page("T2", "", "B")]
    model = flow_pages.flow_page_model(flow_pages.decode_pages(sections_of(synth.framed_record(["pxObjClass", "x"], pages))))
    assert model == {"shapes": [], "connectors": []}


def test_flow_page_model_of_nothing_is_empty():
    assert flow_pages.flow_page_model(None) == {"shapes": [], "connectors": []}


def test_build_rule_model_carries_the_page_model_only_when_the_table_validated(record_with_pages):
    record, _ = record_with_pages
    model = build_rule_model(sections_of(record))
    assert [c["from"] for c in model["page_model"]["connectors"]] == ["Assignment1"]
    plain = build_rule_model(sections_of(synth.framed_record(synth.framed_flow_items("F", "C"))))
    assert "page_model" not in plain


def test_build_rule_model_survives_a_damaged_page_table(record_with_pages):
    record, _ = record_with_pages
    secs = sections_of(record)
    secs["S"] = secs["S"][:50]
    assert "page_model" not in build_rule_model(secs)


# ------------------------------------------------------------------------------------- the heuristic quirks, decided
"""Quirks left alone in an earlier pass, and what was decided.

* ``extract_properties`` picked ``pxObjClass`` from a later string: a BUG (a class such as ``Rule-Obj-Flow`` looks like
  control text, so the scan skipped it and read the next property's value). Fixed; the test below pins it.
* ``entities.rules`` / ``rule_count`` counting only RULE-OBJ-* rules: NOT a bug. Those are the rule kinds the analyzers
  model one by one; every other rule kind is counted in the inventory (``total_rule_count``) and listed under its own
  entity group, so the two numbers answer different questions. (Code lives in ``graph/graph_builder.py`` and
  ``analyzers/``, owned by another change; nothing was altered there.)
"""


def test_extract_properties_reads_the_class_that_follows_pxobjclass_even_when_it_looks_like_control_text():
    from parsers.instances_parser import extract_properties

    strings = ["pxObjClass", "Rule-Obj-Flow", "pxInsName", "SHOP-WORK!ORDERFLOW", "pyRuleName", "ORDERFLOW", "pyLabel", "Order handling"]
    props = extract_properties(strings)
    assert props["pxObjClass"] == "Rule-Obj-Flow"
    assert props["pxInsName"] == "SHOP-WORK!ORDERFLOW" and props["pyRuleName"] == "ORDERFLOW"


def test_extract_properties_gives_no_class_when_the_next_string_is_another_property():
    from parsers.instances_parser import extract_properties

    assert "pxObjClass" not in extract_properties(["pxObjClass", "pxInsName", "A!B", "pyLabel", "x"])
    assert extract_properties(["pxObjClass"]) == {}


# ------------------------------------------------------------------ a service-level rule record in the real framing
def service_level_record() -> bytes:
    main = [
        ("pxObjClass", S_TYPE, "Rule-Obj-ServiceLevel"), ("pyCalculateTimesFrom", S_TYPE, "Assignment create time"),
        ("pyGoalDefaultDays", S_TYPE, "1"), ("pyGoalDefaultHours", S_TYPE, "2"), ("pyGoalDefaultMinutes", S_TYPE, "0"),
        ("pyDeadlineDefaultDays", S_TYPE, "3"), ("pyDeadlineDefaultHours", S_TYPE, "0"),
        ("pyLateDefaultMinutes", S_TYPE, "30"), ("pyDeadlineInBusinessDays", S_TYPE, "true"),
        ("pyUrgencySLA", S_TYPE, "10"), ("pyUrgencySLAGoal", S_TYPE, "20"), ("pyUrgencySLADeadline", S_TYPE, "30"),
    ]
    escalation = [("pxObjClass", S_TYPE, "Embed-SLEscalation"), ("pyDays", S_TYPE, "4"), ("pyHours", S_TYPE, "0"),
                  ("pyMinutes", S_TYPE, "0"), ("pyEscalationUrgency", S_TYPE, "50"), ("pyDeadlineMessageType", S_TYPE, "Email")]
    action = [("pxObjClass", S_TYPE, "Embed-EscalationAction"), ("pyActionSelect", S_TYPE, "Notify"), ("pyActionWhen", S_TYPE, "Late")]
    items = ["pxObjClass", "Rule-Obj-ServiceLevel", "pxInsName", "SHOP-WORK!SLA1", "pyRuleName", "SLA1"]
    return synth.framed_record(items, [main, escalation, action])


def test_decode_service_level_reads_a_real_framed_service_level_record():
    from parsers.operations import decode_service_level, rule_sla_facts

    secs = sections_of(service_level_record())
    pages = flow_pages.decode_pages(secs)
    assert pages is not None
    sla = decode_service_level(pages)
    assert sla["calculateTimesFrom"] == "Assignment create time"
    assert sla["goal"]["iso"] == "P1DT2H" and sla["deadline"]["iso"] == "P3D" and sla["passedDeadline"]["iso"] == "PT30M"
    assert sla["deadline"]["businessDays"] == "true"
    assert sla["urgency"] == {"initial": 10, "goal": 20, "deadline": 30, "passedDeadline": 0}
    assert sla["escalations"] == [{"stage": None, "after": {"days": 4, "hours": 0, "minutes": 0, "seconds": 0, "iso": "P4D"}, "urgency": 50,
                                   "messageTypeOf": ["deadline"], "notifyCreator": None, "notifyParty": None, "property": None}]
    assert sla["escalationActions"] == [{"pyActionSelect": "Notify", "pyActionWhen": "Late"}]
    facts = rule_sla_facts({}, rule_name="SLA1", service_level=sla)
    assert facts["status"] == "configured" and facts["goal"] == "P1DT2H" and facts["confidence"] == 1.0


def test_a_flow_record_has_no_service_level_and_survives_the_decoder():
    from parsers.operations import decode_service_level

    assert decode_service_level(flow_pages.decode_pages(sections_of(synth.framed_record(
        synth.framed_flow_items("F", "C"), [[("pxObjClass", S_TYPE, "Rule-Obj-Flow")]])))) is None
    assert decode_service_level(None) is None
