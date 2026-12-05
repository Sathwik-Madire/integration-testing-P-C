"""Pega conditions (when rules, skip expressions, connector expressions) -> a small neutral tree -> FEEL, JUEL or Java.

Tree forms: ``["or", [x, ...]]``, ``["and", [x, ...]]``, ``["not", x]``, ``["cmp", op, variable, literal, ignore_case]`` with op one of
``== != < <= > >=``, ``["flag", variable]`` and ``["true"]``. A literal is a str, int, float, bool or None.

A condition that cannot be translated exactly becomes ``["flag", "rule_<name>"]``: a boolean case variable a person or a worker sets,
reported in the migration report with its Pega source. Nothing is guessed.
"""

from __future__ import annotations

import json
import re

_STRING = re.compile(r'^"((?:[^"\\]|\\.)*)"$')
_NUMBER = re.compile(r"^-?\d+(?:\.\d+)?$")
_PROPERTY = re.compile(r"^\.([A-Za-z_][A-Za-z0-9_]*)$")
_FUNCTION = re.compile(r"^@(?:\([^)]*\)\.|[A-Za-z]+\.)?([A-Za-z]+)\((.*)\)$", re.DOTALL)
_TOKEN = re.compile(r'\s*(\|\||&&|==|!=|<=|>=|<|>|!|\(|\)|"(?:[^"\\]|\\.)*"|[^\s()|&=!<>"]+)')
_COMPARATORS = {"equals": ("==", False), "equalsignorecase": ("==", True), "notequals": ("!=", False), "notequalsignorecase": ("!=", True),
                "isnotequalto": ("!=", False), "isequalto": ("==", False), "stringequals": ("==", False), "stringnotequals": ("!=", False),
                "stringequalsignorecase": ("==", True), "stringnotequalsignorecase": ("!=", True),
                "isgreaterthan": (">", False), "islessthan": ("<", False)}


def _literal(text: str):
    """(True, value) for a literal, else (False, None)."""
    text = text.strip()
    match = _STRING.match(text)
    if match:
        return True, match.group(1).replace('\\"', '"')
    if _NUMBER.match(text):
        return True, float(text) if "." in text else int(text)
    if text.lower() in ("true", "false"):
        return True, text.lower() == "true"
    if text.lower() == "null":
        return True, None
    return False, None


def _compare(left: str, op: str, right: str, ignore_case: bool = False):
    prop = _PROPERTY.match(left.strip())
    ok, value = _literal(right)
    if prop and ok:
        return ["cmp", "==" if op == "=" else op, prop.group(1), value, ignore_case]
    return None


def _split_args(text: str) -> list[str]:
    args, depth, quoted, current = [], 0, False, ""
    for i, ch in enumerate(text):
        if ch == '"' and (i == 0 or text[i - 1] != "\\"):
            quoted = not quoted
        if not quoted:
            depth += ch == "("
            depth -= ch == ")"
            if ch == "," and depth == 0:
                args.append(current.strip())
                current = ""
                continue
        current += ch
    return args + [current.strip()]


def _function(text: str):
    match = _FUNCTION.match(text.strip())
    if not match:
        return None
    name, args = match.group(1).lower(), _split_args(match.group(2))
    if name == "comparetwostrings" and len(args) == 3:
        ok, comparator = _literal(args[1])
        found = _COMPARATORS.get(re.sub(r"[^a-z]", "", str(comparator).lower())) if ok else None
        return _compare(args[0], found[0], args[2], found[1]) if found else None
    if name in _COMPARATORS and len(args) == 2:
        op, ignore_case = _COMPARATORS[name]
        return _compare(args[0], op, args[1], ignore_case)
    return None


def parse_expression(text: str | None):
    """The tree of a Pega boolean expression such as ``.A=="x" || .B>5``, or ``None`` when any part is not understood."""
    source = (text or "").strip()
    if not source:
        return None
    whole = _function(source)
    if whole:
        return whole
    tokens, position = [], 0
    while position < len(source):
        match = _TOKEN.match(source, position)
        if not match:
            return None
        tokens.append(match.group(1))
        position = match.end()

    def peek():
        return tokens[0] if tokens else None

    def chain(operator, name, lower):
        parts = [lower()]
        while peek() == operator:
            tokens.pop(0)
            parts.append(lower())
        if any(p is None for p in parts):
            return None
        return parts[0] if len(parts) == 1 else [name, parts]

    def unary():
        if peek() == "!":
            tokens.pop(0)
            inner = unary()
            return ["not", inner] if inner else None
        if peek() == "(":
            tokens.pop(0)
            inner = disjunction()
            if peek() != ")":
                return None
            tokens.pop(0)
            return inner
        if len(tokens) >= 3 and tokens[1] in ("==", "!=", "<", "<=", ">", ">="):
            left, op, right = tokens.pop(0), tokens.pop(0), tokens.pop(0)
            return _compare(left, op, right)
        return None

    def conjunction():
        return chain("&&", "and", unary)

    def disjunction():
        return chain("||", "or", conjunction)

    tree = disjunction()
    return tree if tree and not tokens else None


def _leaf(condition: dict):
    expression = str(condition.get("expression") or "").strip()
    found = _function(expression)
    if found:
        return found
    operation, value = condition.get("operation"), condition.get("value")
    if value is not None and operation:
        return _compare(expression, operation, str(value))
    return parse_expression(expression)


def translate_when(rule: dict):
    """The tree of a when rule from its numbered conditions and its logic (``(1 OR 2) AND 3``); ``None`` when not fully understood."""
    leaves = {str(c.get("label")): _leaf(c) for c in rule.get("conditions") or [] if c.get("label")}
    logic = str(rule.get("logic") or "").strip() or " AND ".join(leaves)
    tokens = re.findall(r"\(|\)|AND|OR|NOT|\w+", logic, re.IGNORECASE)

    def chain(word, name, lower):
        parts = [lower()]
        while tokens and tokens[0].upper() == word:
            tokens.pop(0)
            parts.append(lower())
        if any(p is None for p in parts):
            return None
        return parts[0] if len(parts) == 1 else [name, parts]

    def unary():
        if not tokens:
            return None
        token = tokens.pop(0)
        if token.upper() == "NOT":
            inner = unary()
            return ["not", inner] if inner else None
        if token == "(":
            inner = disjunction()
            if not tokens or tokens.pop(0) != ")":
                return None
            return inner
        return leaves.get(token)

    def conjunction():
        return chain("AND", "and", unary)

    def disjunction():
        return chain("OR", "or", conjunction)

    tree = disjunction()
    return tree if tree and not tokens else None


def variables_of(tree) -> list[tuple[str, object]]:
    """Every (variable, compared literal) the tree reads; a flag reads a boolean."""
    if not tree:
        return []
    if tree[0] in ("and", "or"):
        return [v for part in tree[1] for v in variables_of(part)]
    if tree[0] == "not":
        return variables_of(tree[1])
    if tree[0] == "cmp":
        return [(tree[2], tree[3])]
    if tree[0] == "flag":
        return [(tree[1], False)]
    return []


def _quote(value) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    return str(value)


_FEEL_RESERVED = frozenset("for return if then else some every satisfies instance of in function external or and between not null true false".split())


def _feel_name(name: str) -> str:
    return f"`{name}`" if name in _FEEL_RESERVED else name


def to_feel(tree) -> str:
    """FEEL (Camunda 8), without the leading ``=``."""
    kind = tree[0]
    if kind in ("and", "or"):
        return f" {kind} ".join(f"({to_feel(p)})" for p in tree[1])
    if kind == "not":
        return f"not({to_feel(tree[1])})"
    if kind == "flag":
        return f"{_feel_name(tree[1])} = true"
    if kind == "true":
        return "true"
    _, op, name, value, ignore_case = tree
    name = _feel_name(name)
    left, right = name, _quote(value)
    if ignore_case and isinstance(value, str):
        left, right = f"lower case({name})", f"lower case({right})"
    return f"{left} {'=' if op == '==' else op} {right}"


def _juel(tree) -> str:
    kind = tree[0]
    if kind in ("and", "or"):
        return (" && " if kind == "and" else " || ").join(f"({_juel(p)})" for p in tree[1])
    if kind == "not":
        return f"!({_juel(tree[1])})"
    if kind == "flag":
        return f"execution.getVariable('{tree[1]}') == true"
    if kind == "true":
        return "true"
    _, op, name, value, ignore_case = tree
    read = f"execution.getVariable('{name}')"
    literal = "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'" if isinstance(value, str) else _quote(value)
    if ignore_case and isinstance(value, str):
        same = f"({read} != null && {read}.toString().equalsIgnoreCase({literal}))"
        return same if op == "==" else f"!{same}"
    if op in ("==", "!="):
        return f"{read} {op} {literal}"
    return f"({read} != null && {read} {op} {literal})"


def to_juel(tree) -> str:
    """JUEL (Camunda 7), including ``${...}``."""
    return "${" + _juel(tree) + "}"


def to_java(tree, read: str = 'vars.get("%s")') -> str:
    """A Java boolean expression. ``read`` is how a variable is read (``%s`` is its name); needs ``java.util.Objects`` and a ``num`` helper:
    ``static double num(Object o)`` returning the number value of ``o`` or ``Double.NaN``."""
    kind = tree[0]
    if kind in ("and", "or"):
        return (" && " if kind == "and" else " || ").join(f"({to_java(p, read)})" for p in tree[1])
    if kind == "not":
        return f"!({to_java(tree[1], read)})"
    if kind == "flag":
        return f"Boolean.TRUE.equals({read % tree[1]})"
    if kind == "true":
        return "true"
    _, op, name, value, ignore_case = tree
    got = read % name
    if op in ("==", "!="):
        if value is None:
            return f"{got} {op} null"
        if isinstance(value, str):
            text = json.dumps(value)
            same = f"{text}.equalsIgnoreCase(String.valueOf({got}))" if ignore_case else f"{text}.equals({got})"
        elif isinstance(value, bool):
            same = f"Boolean.{'TRUE' if value else 'FALSE'}.equals({got})"
        else:
            same = f"num({got}) == {float(value)!r}"
        return same if op == "==" else f"!({same})"
    if value is None or isinstance(value, bool):
        return "false"  # nothing is ordered against null or a boolean
    if isinstance(value, str):
        return f"String.valueOf({got}).compareTo({json.dumps(value)}) {op} 0"
    return f"num({got}) {op} {float(value)!r}"
