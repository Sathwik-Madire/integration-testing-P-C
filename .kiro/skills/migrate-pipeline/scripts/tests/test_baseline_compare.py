"""C7 baseline vs C8 run comparison (pure, no cluster)."""
from __future__ import annotations

from c7c8.baseline import compare, normalize
from runtime_smoke import check_against_baseline


def mk(ends=("End",), **variables):
    return {"endEvents": list(ends), "variables": variables}


def kinds(ms):
    return sorted(m.kind for m in ms)


def test_equal_results():
    assert compare(mk(a=1, b="x"), mk(a=1, b="x"), set()) == []


def test_end_event_order_irrelevant():
    assert compare(mk(("A", "B")), mk(("B", "A")), set()) == []


def test_end_event_set_differs():
    ms = compare(mk(("A",)), mk(("B",)), set())
    assert kinds(ms) == ["end-event"]


def test_missing_variable():
    ms = compare(mk(a=1, b=2), mk(a=1), set())
    assert kinds(ms) == ["missing-variable"] and ms[0].name == "b"


def test_extra_variable():
    ms = compare(mk(a=1), mk(a=1, z=9), set())
    assert kinds(ms) == ["extra-variable"] and ms[0].name == "z"


def test_ignore_both_directions():
    assert compare(mk(a=1, b=2), mk(a=1, z=9), {"b", "z"}) == []


def test_ignore_value_skips_value_but_requires_presence():
    assert compare(mk(t="2026-01-01T00:00:00Z"), mk(t="2026-02-02T00:00:00Z"), set(), {"t"}) == []
    missing = compare(mk(t="2026-01-01T00:00:00Z"), mk(), set(), {"t"})
    assert kinds(missing) == ["missing-variable"] and missing[0].name == "t"
    extra = compare(mk(), mk(t="x"), set(), {"t"})
    assert kinds(extra) == ["extra-variable"] and extra[0].name == "t"


def test_check_against_baseline_ignore_value():
    entry = mk(t="a")
    assert check_against_baseline(["End"], {"t": '"b"'}, entry, set(), {"t"}) == []
    assert check_against_baseline(["End"], {}, entry, set(), {"t"})


def test_int_float_equal_but_not_numeric_string():
    assert compare(mk(a=5), mk(a=5.0), set()) == []
    assert kinds(compare(mk(a=5), mk(a="5"), set())) == ["value"]


def test_bool_not_number():
    assert kinds(compare(mk(a=True), mk(a=1), set())) == ["value"]
    assert compare(mk(a=True), mk(a=True), set()) == []


def test_date_same_instant_equal():
    assert compare(mk(d="2026-10-22T10:00:00.000+0000"), mk(d="2026-10-22T10:00:00Z"), set()) == []
    assert compare(mk(d="2026-10-22T12:00:00+02:00"), mk(d="2026-10-22T10:00:00Z"), set()) == []


def test_date_different_instant_mismatch():
    assert kinds(compare(mk(d="2026-10-22T10:00:00Z"), mk(d="2026-10-22T11:00:00Z"), set())) == ["value"]


def test_epoch_millis_not_a_date():
    assert kinds(compare(mk(d=1792663200000), mk(d="2026-10-22T10:00:00Z"), set())) == ["value"]


def test_json_looking_string_is_not_an_object():
    # values are json-decoded on both sides before comparing; a STRING that looks like JSON stays a string
    assert kinds(compare(mk(o={"a": [1, 2]}), mk(o='{"a": [1, 2]}'), set())) == ["value"]
    assert kinds(compare(mk(o={"a": 1}), mk(o='{"a": 2}'), set())) == ["value"]
    assert compare(mk(o={"a": [1, 2]}), mk(o={"a": [1, 2]}), set()) == []


def test_c7_list_vs_c8_json_string_mismatch():
    assert kinds(compare(mk(l=[1, 2]), mk(l="[1,2]"), set())) == ["value"]


def test_whitespace_padded_date_not_equal_to_bare():
    assert kinds(compare(mk(d="2026-10-22T10:00:00Z"), mk(d=" 2026-10-22T10:00:00Z "), set())) == ["value"]


def test_normalize_plain_string_untouched():
    assert normalize("hello") == "hello"
    assert normalize("5") == "5"


def test_check_against_baseline_ok_and_mismatch():
    entry = mk(("End",), a=1, tech="x")
    assert check_against_baseline(["End"], {"a": 1}, entry, {"tech"}) == []
    msgs = check_against_baseline(["Other"], {"a": 2}, entry, {"tech"})
    assert len(msgs) == 2 and all(isinstance(m, str) for m in msgs)


def test_check_against_baseline_no_entry():
    msgs = check_against_baseline(["End"], {}, None, set())
    assert len(msgs) == 1 and "no baseline entry" in msgs[0]
