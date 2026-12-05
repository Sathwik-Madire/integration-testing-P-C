import pytest

from c7c8 import juel


@pytest.mark.parametrize("expr, feel", [
    ("${approved}", "approved"),
    ("${not approved}", "not(approved)"),
    ('${loanAmount > 1000 && status == "OPEN"}', 'loanAmount > 1000 and status = "OPEN"'),
    ("${amount * 2}", "amount * 2"),
    ("#{x}", "x"),
])
def test_translates_to_feel(expr, feel):
    assert juel.is_juel(expr)
    assert juel.translate(expr).feel == feel


@pytest.mark.parametrize("expr", [
    '${execution.getVariable("a")}',
    "${dateTime().plusDays(3)}",
])
def test_untranslatable_returns_none(expr):
    assert juel.translate(expr).feel is None


def test_plain_text_is_not_juel():
    assert not juel.is_juel("plain")
    assert juel.translate("plain").feel is None
