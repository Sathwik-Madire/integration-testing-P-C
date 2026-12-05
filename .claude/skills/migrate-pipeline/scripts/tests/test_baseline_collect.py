"""C8 variable collection/decoding for the baseline check (pure, synthetic pages)."""
from __future__ import annotations

import pytest
from runtime_smoke import check_against_baseline, check_expected_variables, collect_variables


def mk(ends=("End",), **variables):
    return {"endEvents": list(ends), "variables": variables}


def test_decodes_c8_encoded_values():
    entry = mk(score=786, decision="DECLINED", ok=True, obj={"a": 1})
    c8 = {"score": "786", "decision": '"DECLINED"', "ok": "true", "obj": '{"a": 1}'}
    assert check_against_baseline(["End"], c8, entry, set()) == []


def test_no_false_equals_for_encoded_values():
    # C8 number 5 ("5") must not equal baseline string "5"; C8 true must not equal baseline "true"
    assert check_against_baseline(["End"], {"n": "5"}, mk(n="5"), set())
    assert check_against_baseline(["End"], {"b": "true"}, mk(b="true"), set())


def test_undecodable_value_is_mismatch():
    msgs = check_against_baseline(["End"], {"n": "not json{"}, mk(n=1), set())
    assert len(msgs) == 1 and "undecodable" in msgs[0]


def test_malformed_baseline_entry():
    msgs = check_against_baseline(["End"], {}, {"endEvents": "x"}, set())
    assert len(msgs) == 1 and "must be" in msgs[0]


def _pager(total, dup_at=None):
    items = [{"name": f"v{i}", "variableKey": str(i), "scopeKey": "S", "value": str(i), "isTruncated": False}
             for i in range(total)]
    if dup_at is not None:
        items[dup_at]["name"] = "v0"
        items[dup_at]["scopeKey"] = "OTHER"

    def fetch(after):
        start = int(after) if after else 0
        chunk = items[start:start + 100]
        return {"page": {"endCursor": str(start + len(chunk))}, "items": chunk}
    return fetch


def test_paginates_past_100():
    raw, problems = collect_variables(_pager(250), lambda k: {})
    assert len(raw) == 250 and problems == []


def test_exact_page_boundary():
    raw, problems = collect_variables(_pager(100), lambda k: {})
    assert len(raw) == 100 and problems == []


def test_page_cap_fails():
    _, problems = collect_variables(_pager(250), lambda k: {}, max_pages=2)
    assert any("not fully collected" in p for p in problems)


def test_duplicate_name_across_scopes_reported():
    _, problems = collect_variables(_pager(5, dup_at=3), lambda k: {})
    assert any("several scopes" in p for p in problems)


def _trunc_page():
    return {"page": {"endCursor": "1"}, "items": [
        {"name": "big", "variableKey": "9", "scopeKey": "S", "value": "\"abc", "isTruncated": True}]}


def test_truncated_fetches_full_value():
    raw, problems = collect_variables(lambda a: _trunc_page(), lambda k: {"value": "\"abcdef\""})
    assert raw == {"big": "\"abcdef\""} and problems == []


def test_truncated_unfetchable_fails():
    def boom(k):
        raise RuntimeError("404")
    _, problems = collect_variables(lambda a: _trunc_page(), boom)
    assert any("truncated" in p for p in problems)


def _scoped_page():
    return {"page": {"endCursor": "3"}, "items": [
        {"name": "a", "variableKey": "1", "scopeKey": "PI", "value": "1", "isTruncated": False},
        {"name": "notificationType", "variableKey": "2", "scopeKey": "EI", "value": '"X"', "isTruncated": False},
        {"name": "a", "variableKey": "3", "scopeKey": "EI2", "value": "9", "isTruncated": True}]}


def test_local_scope_variables_excluded_when_instance_key_given():
    local = []
    raw, problems = collect_variables(lambda a: _scoped_page(), lambda k: (_ for _ in ()).throw(RuntimeError("no")),
                                      instance_key="PI", local_out=local)
    assert raw == {"a": "1"} and problems == []
    assert local == ["notificationType", "a"]
    assert check_against_baseline(["End"], raw, mk(a=1), set()) == []


def test_full_page_without_end_cursor_is_a_problem():
    items = [{"name": f"v{i}", "variableKey": str(i), "scopeKey": "S", "value": "1", "isTruncated": False}
             for i in range(100)]
    _, problems = collect_variables(lambda a: {"page": {}, "items": items}, lambda k: {})
    assert any("cannot confirm" in p for p in problems)


# --- non-baseline expectedVariables: same semantics as the baseline path (json-decode, normalize) ---
def test_expected_variables_happy_path():
    found = {"n": "786", "b": "true", "s": '"abc"', "z": "null", "m": '{"a": [1, 2]}'}
    assert check_expected_variables({"n": 786, "b": True, "s": "abc", "z": None, "m": {"a": [1, 2]}}, found) == []


@pytest.mark.parametrize("expected,raw", [
    ("786", "786"),       # expected string vs C8 number
    ("true", "true"),     # expected string vs C8 boolean
    (1, "true"),          # expected number vs C8 boolean
    (786, '"786"'),       # expected number vs C8 string
])
def test_expected_variables_type_confusion_is_a_failure(expected, raw):
    assert check_expected_variables({"k": expected}, {"k": raw})


@pytest.mark.parametrize("expected", [None, 0, "x"])
def test_expected_variables_absent_variable_is_missing(expected):
    msgs = check_expected_variables({"k": expected}, {})
    assert len(msgs) == 1 and "missing" in msgs[0]


def test_expected_variables_undecodable_is_a_failure():
    assert check_expected_variables({"k": "abc"}, {"k": "abc"})
