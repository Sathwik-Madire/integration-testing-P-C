"""JUEL -> FEEL translator.

Parses the JUEL subset used in Camunda 7 models (`${...}` / `#{...}`, optionally embedded in
literal text) and emits an equivalent FEEL expression *without* the leading '='.

    >>> translate("${amount > 1000 && approved}").feel
    'amount > 1000 and approved'

Untranslatable constructs (method calls on beans/execution, unknown functions) are classified
instead of guessed, so the caller can raise a TASK finding (standard §5.2).
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

EXECUTION_OBJECTS = {"execution", "task", "delegateTask", "externalTask", "variables", "processEngine",
                     "processEngineServices", "authenticatedUserId", "currentUser", "currentUserGroups"}

# Methods on values that have a safe FEEL equivalent: name -> (feel template, argc)
SAFE_METHODS = {
    "toUpperCase": ("upper case({0})", 0),
    "toLowerCase": ("lower case({0})", 0),
    "trim": ("trim({0})", 0),
    "length": ("string length({0})", 0),
    "size": ("count({0})", 0),
    "isEmpty": ("{0} = null or count({0}) = 0", 0),
    "contains": ("contains({0}, {1})", 1),
    "startsWith": ("starts with({0}, {1})", 1),
    "endsWith": ("ends with({0}, {1})", 1),
    "equals": ("{0} = {1}", 1),
    "equalsIgnoreCase": ("lower case({0}) = lower case({1})", 1),
    "toString": ("string({0})", 0),
}
SAFE_FUNCTIONS = {"now": "now()", "dateTime": "now()"}


@dataclass
class JuelResult:
    source: str
    feel: str | None
    classification: str  # literal | simple | method-call | execution-access | unparsable
    reason: str = ""
    review: bool = False  # translated but needs a human look (heuristic mapping)
    variables: list[str] = field(default_factory=list)

    @property
    def translated(self) -> bool:
        return self.feel is not None and self.classification in ("simple", "literal")


class JuelError(Exception):
    pass


class _Untranslatable(Exception):
    def __init__(self, classification: str, reason: str):
        super().__init__(reason)
        self.classification = classification
        self.reason = reason


_TOKEN = re.compile(r"""
    (?P<ws>\s+)
  | (?P<num>\d+\.\d*(?:[eE][+-]?\d+)?|\d*\.\d+(?:[eE][+-]?\d+)?|\d+(?:[eE][+-]?\d+)?)
  | (?P<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")
  | (?P<op>==|!=|<=|>=|&&|\|\||[-+*/%<>!?:.,\[\]()])
  | (?P<ident>[A-Za-z_$][A-Za-z0-9_$]*)
""", re.X)

_WORD_OPS = {"and", "or", "not", "eq", "ne", "lt", "gt", "le", "ge", "div", "mod", "empty",
             "true", "false", "null", "instanceof"}


def _tokenize(src: str) -> list[tuple[str, str]]:
    pos, out = 0, []
    while pos < len(src):
        m = _TOKEN.match(src, pos)
        if not m:
            raise JuelError(f"unexpected character {src[pos]!r} at {pos}")
        pos = m.end()
        kind = m.lastgroup
        if kind == "ws":
            continue
        val = m.group(kind)
        if kind == "ident" and val in _WORD_OPS:
            kind = "kw"
        out.append((kind, val))
    out.append(("eof", ""))
    return out


class _Parser:
    """Pratt-style recursive descent parser producing a small tuple AST."""

    def __init__(self, src: str):
        self.toks = _tokenize(src)
        self.i = 0

    def peek(self, k: int = 0):
        return self.toks[self.i + k]

    def take(self):
        tok = self.toks[self.i]
        self.i += 1
        return tok

    def accept(self, *vals):
        kind, val = self.peek()
        if val in vals and kind in ("op", "kw"):
            self.i += 1
            return val
        return None

    def expect(self, val):
        if not self.accept(val):
            raise JuelError(f"expected {val!r}, got {self.peek()[1]!r}")

    def parse(self):
        node = self.ternary()
        if self.peek()[0] != "eof":
            raise JuelError(f"unexpected token {self.peek()[1]!r}")
        return node

    def ternary(self):
        cond = self.or_()
        if self.accept("?"):
            a = self.ternary()
            self.expect(":")
            b = self.ternary()
            return ("if", cond, a, b)
        return cond

    def or_(self):
        node = self.and_()
        while self.accept("||", "or"):
            node = ("or", node, self.and_())
        return node

    def and_(self):
        node = self.eq()
        while self.accept("&&", "and"):
            node = ("and", node, self.eq())
        return node

    def eq(self):
        node = self.rel()
        while True:
            op = self.accept("==", "!=", "eq", "ne")
            if not op:
                return node
            node = ("cmp", "=" if op in ("==", "eq") else "!=", node, self.rel())

    def rel(self):
        node = self.add()
        while True:
            op = self.accept("<", ">", "<=", ">=", "lt", "gt", "le", "ge")
            if not op:
                return node
            op = {"lt": "<", "gt": ">", "le": "<=", "ge": ">="}.get(op, op)
            node = ("cmp", op, node, self.add())

    def add(self):
        node = self.mul()
        while True:
            op = self.accept("+", "-")
            if not op:
                return node
            node = ("arith", op, node, self.mul())

    def mul(self):
        node = self.unary()
        while True:
            op = self.accept("*", "/", "div", "%", "mod")
            if not op:
                return node
            node = ("mod", node, self.unary()) if op in ("%", "mod") else ("arith", "*" if op == "*" else "/", node, self.unary())

    def unary(self):
        if self.accept("!", "not"):
            return ("not", self.unary())
        if self.accept("-"):
            return ("neg", self.unary())
        if self.accept("empty"):
            return ("empty", self.unary())
        return self.postfix()

    def postfix(self):
        node = self.primary()
        while True:
            if self.accept("."):
                kind, name = self.take()
                if kind not in ("ident", "kw"):
                    raise JuelError(f"expected property name after '.', got {name!r}")
                if self.peek()[1] == "(":
                    self.take()
                    node = ("call", node, name, self.args())
                else:
                    node = ("prop", node, name)
            elif self.accept("["):
                idx = self.ternary()
                self.expect("]")
                node = ("index", node, idx)
            elif self.peek()[1] == "(" and node[0] == "var":
                self.take()
                node = ("fn", node[1], self.args())
            else:
                return node

    def args(self):
        args = []
        if self.accept(")"):
            return args
        while True:
            args.append(self.ternary())
            if self.accept(")"):
                return args
            self.expect(",")

    def primary(self):
        kind, val = self.take()
        if kind == "num":
            return ("num", val)
        if kind == "str":
            body = val[1:-1]
            body = re.sub(r"\\(.)", r"\1", body)
            return ("str", body)
        if kind == "kw" and val in ("true", "false", "null"):
            return ("lit", val)
        if kind == "ident":
            return ("var", val)
        if val == "(":
            node = self.ternary()
            self.expect(")")
            return ("paren", node)
        raise JuelError(f"unexpected token {val!r}")


_PREC = {"if": 0, "or": 1, "and": 2, "cmp": 3, "arith+": 4, "arith*": 5, "mod": 6, "not": 6, "neg": 6}


def _prec(node) -> int:
    kind = node[0]
    if kind == "arith":
        return _PREC["arith+"] if node[1] in "+-" else _PREC["arith*"]
    if kind == "paren":
        return _prec(node[1])
    return _PREC.get(kind, 9)


def _feel_string(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


class _Emitter:
    def __init__(self):
        self.vars: list[str] = []
        self.review = False

    def wrap(self, node, parent_prec: int) -> str:
        text = self.emit(node)
        return f"({text})" if _prec(node) < parent_prec else text

    def emit(self, node) -> str:
        kind = node[0]
        if kind == "num":
            return node[1]
        if kind == "str":
            return _feel_string(node[1])
        if kind == "lit":
            return node[1]
        if kind == "var":
            name = node[1]
            if name in EXECUTION_OBJECTS:
                raise _Untranslatable("execution-access", f"'{name}' is a Camunda 7 engine object with no FEEL equivalent")
            if name not in self.vars:
                self.vars.append(name)
            return name
        if kind == "paren":
            return self.emit(node[1])
        if kind == "if":
            return f"if {self.emit(node[1])} then {self.emit(node[2])} else {self.emit(node[3])}"
        if kind in ("or", "and"):
            p = _PREC[kind]
            return f"{self.wrap(node[1], p)} {kind} {self.wrap(node[2], p + 1)}"
        if kind == "cmp":
            p = _PREC["cmp"]
            return f"{self.wrap(node[2], p + 1)} {node[1]} {self.wrap(node[3], p + 1)}"
        if kind == "arith":
            op, left, right = node[1], node[2], node[3]
            p = _prec(node)
            if op == "+" and (left[0] == "str" or right[0] == "str"):
                # JUEL '+' is numeric; a string operand means concatenation was intended
                self.review = True
                return f"{self._as_string(left)} + {self._as_string(right)}"
            return f"{self.wrap(left, p)} {op} {self.wrap(right, p + 1)}"
        if kind == "mod":
            return f"modulo({self.emit(node[1])}, {self.emit(node[2])})"
        if kind == "not":
            return f"not({self.emit(node[1])})"
        if kind == "neg":
            return f"-{self.wrap(node[1], _PREC['neg'])}"
        if kind == "empty":
            x = self.wrap(node[1], 9)
            return (f"{x} = null or (if {x} instance of string then {x} = \"\" "
                    f"else if {x} instance of list then count({x}) = 0 else false)")
        if kind == "prop":
            base = node[1]
            if base[0] == "var" and base[1] in EXECUTION_OBJECTS:
                raise _Untranslatable("execution-access",
                                      f"'{base[1]}.{node[2]}' reads Camunda 7 engine state; pass it as a variable instead")
            return f"{self.wrap(base, 9)}.{node[2]}"
        if kind == "index":
            base, idx = node[1], node[2]
            if idx[0] == "num" and re.fullmatch(r"\d+", idx[1]):
                return f"{self.wrap(base, 9)}[{int(idx[1]) + 1}]"
            if idx[0] == "str":
                return f"{self.wrap(base, 9)}.{idx[1]}" if re.fullmatch(r"[A-Za-z_]\w*", idx[1]) \
                    else f"get value({self.emit(base)}, {_feel_string(idx[1])})"
            self.review = True
            return f"{self.wrap(base, 9)}[{self.wrap(idx, 4)} + 1]"
        if kind == "call":
            base, name, args = node[1], node[2], node[3]
            root = base
            while root[0] in ("prop", "call", "index"):
                root = root[1]
            if root[0] == "var" and root[1] in EXECUTION_OBJECTS:
                raise _Untranslatable("execution-access",
                                      f"'{root[1]}...{name}()' calls the Camunda 7 engine API")
            if name in SAFE_METHODS and len(args) == SAFE_METHODS[name][1]:
                self.review = True
                template = SAFE_METHODS[name][0]
                rendered = template.format(self.wrap(base, 9), *[self.emit(a) for a in args])
                return f"({rendered})" if " = " in rendered or " or " in rendered else rendered
            target = self._describe(base)
            raise _Untranslatable("method-call", f"method call '{target}.{name}(...)' has no FEEL equivalent")
        if kind == "fn":
            name, args = node[1], node[2]
            if name in SAFE_FUNCTIONS and not args:
                self.review = True
                return SAFE_FUNCTIONS[name]
            raise _Untranslatable("method-call", f"function '{name}(...)' has no FEEL equivalent")
        raise JuelError(f"unhandled node {kind}")

    def _as_string(self, node) -> str:
        if node[0] == "str":
            return _feel_string(node[1])
        if node[0] == "arith" and node[1] == "+":
            return self.emit(node)
        return f"string({self.emit(node)})"

    def _describe(self, node) -> str:
        if node[0] == "var":
            return node[1]
        if node[0] == "prop":
            return f"{self._describe(node[1])}.{node[2]}"
        return "<expr>"


_SEGMENT = re.compile(r"[$#]\{")


def _split_segments(text: str):
    """Split literal text with embedded ${...}/#{...} into [('lit', s) | ('expr', s)]."""
    out, pos = [], 0
    while True:
        m = _SEGMENT.search(text, pos)
        if not m:
            if pos < len(text):
                out.append(("lit", text[pos:]))
            return out
        if m.start() > pos:
            out.append(("lit", text[pos:m.start()]))
        depth, i, quote = 1, m.end(), None
        while i < len(text) and depth:
            ch = text[i]
            if quote:
                if ch == "\\":
                    i += 1
                elif ch == quote:
                    quote = None
            elif ch in "'\"":
                quote = ch
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
            i += 1
        if depth:
            raise JuelError("unterminated ${...}")
        out.append(("expr", text[m.end():i - 1]))
        pos = i


def is_juel(text: str | None) -> bool:
    return bool(text) and bool(_SEGMENT.search(text))


def translate(text: str | None) -> JuelResult:
    """Translate a C7 attribute/element value. Returns FEEL without the '=' prefix."""
    src = text or ""
    if not is_juel(src):
        return JuelResult(src, None, "literal")
    try:
        segments = _split_segments(src.strip())
        emitter = _Emitter()
        parts = []
        for kind, value in segments:
            if kind == "lit":
                parts.append(("lit", _feel_string(value)))
            else:
                ast = _Parser(value).parse()
                parts.append(("expr", emitter.emit(ast), ast))
        if len(parts) == 1 and parts[0][0] == "expr":
            feel = parts[0][1]
        else:
            rendered = []
            for p in parts:
                if p[0] == "lit":
                    rendered.append(p[1])
                else:
                    rendered.append(p[1] if p[2][0] == "str" else f"string({p[1]})")
            feel = " + ".join(rendered)
        return JuelResult(src, feel, "simple", review=emitter.review, variables=emitter.vars)
    except _Untranslatable as u:
        return JuelResult(src, None, u.classification, u.reason)
    except JuelError as e:
        return JuelResult(src, None, "unparsable", str(e))
