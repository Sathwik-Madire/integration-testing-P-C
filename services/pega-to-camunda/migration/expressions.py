"""Classify a Pega expression/cell value and translate the simple cases to FEEL.

Only forms that translate exactly are translated; everything else is reported as
``needs_review`` with ``feel: None`` so nothing is ever guessed. ``source`` always
keeps the original text.
"""

from __future__ import annotations

import re

_STRING = re.compile(r'^"(?:[^"\\]|\\.)*"$')
_NUMBER = re.compile(r"^-?\d+(?:\.\d+)?$")
_BOOL = re.compile(r"^(true|false)$", re.IGNORECASE)
_PROPERTY = re.compile(r"^\.?[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$")
_CALL = re.compile(r"^@([A-Za-z]+)\((.*)\)$", re.DOTALL)
_COMPARE = re.compile(r"^(<=|>=|!=|<|>|=)\s*(.+)$", re.DOTALL)

# Pega function -> FEEL function (single argument)
_FUNCTIONS = {"toLowerCase": "lower case", "toUpperCase": "upper case", "length": "string length"}


def _result(kind: str, feel: str | None, source: str | None) -> dict:
    return {"kind": kind, "feel": feel, "source": source if source is not None else ""}


def _literal(text: str) -> str | None:
    if _STRING.match(text) or _NUMBER.match(text):
        return text
    if _BOOL.match(text):
        return text.lower()
    return None


def _value(text: str) -> str | None:
    """FEEL for a literal, property path or supported function call; None if not exactly translatable."""
    literal = _literal(text)
    if literal is not None:
        return literal
    if _PROPERTY.match(text) and (text.startswith(".") or "." in text):
        return text.lstrip(".")
    call = _CALL.match(text)
    if call and call.group(1) in _FUNCTIONS:
        inner = _value(call.group(2).strip())
        if inner is not None:
            return f"{_FUNCTIONS[call.group(1)]}({inner})"
    return None


def classify_value(text: str | None) -> dict:
    source = (text or "").strip()
    if not source:
        return _result("empty", "-", source)
    literal = _literal(source)
    if literal is not None:
        return _result("literal", literal, source)
    if _PROPERTY.match(source) and (source.startswith(".") or "." in source):
        return _result("property", source.lstrip("."), source)
    translated = _value(source)
    if translated is not None:
        return _result("expression", translated, source)
    compare = _COMPARE.match(source)
    if compare:
        operand = _value(compare.group(2).strip())
        if operand is not None:
            op = compare.group(1)
            feel = operand if op == "=" else f"not({operand})" if op == "!=" else f"{op}{'' if source[len(op)] != ' ' else ' '}{operand}"
            return _result("literal", feel, source)
    return _result("needs_review", None, source)


_CONDITION = re.compile(r"^\s*(\.[A-Za-z_][A-Za-z0-9_.]*)\s*(==|!=|<=|>=|<|>)\s*(.+?)\s*$", re.DOTALL)


def translate_condition(when: str | None) -> str | None:
    """FEEL for a flow-transition condition of the form ``.Property <op> literal``; None for anything else."""
    match = _CONDITION.match(when or "")
    if not match:
        return None
    prop, op, operand = match.groups()
    literal = _literal(operand.strip())
    if literal is None:
        return None
    return f"{prop.lstrip('.')} {'=' if op == '==' else op} {literal}"
