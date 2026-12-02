"""connector_map_jsp.py - exact translation of the JSP found in Pega correspondence into one FEEL expression
(Camunda 8). Whitelist only: a template with any JSP outside the grammar below is NOT converted (the caller keeps
it flagged), so a translated template always means the same thing as the Pega one.

Grammar (whitespace-insensitive):
  scriptlet statements   String NAME = VALUE;      if (COND) {      } else if (COND) {      } else {      }
  expression             <%= VALUE %>
  comment                <%-- ... --%>  (dropped)
  VALUE                  tools.getStepPage().getString("Prop") | tools.getPrimaryPage().getString("Prop")
                         | tools.getParamValue("Name") | NAME (declared above) | "string literal"
  COND                   ATOM (&& ATOM)* (|| ...)*  with ATOM one of
                         VALUE != null | VALUE == null | VALUE.equals("x") | !VALUE.equals("x") | "x".equals(VALUE)
                         | !"x".equals(VALUE) | VALUE.isEmpty() | !VALUE.isEmpty()
Semantics kept from Pega: getString / getParamValue return "" (never null) for a missing property, so a property
read becomes  (if P = null then "" else string(P)) ; the step page of a correspondence is the case, so
getStepPage().getString("X") reads case variable X. Text between JSP blocks is converted by
correspondence_to_feel (<pega:reference> -> null-safe FEEL), keeping its whitespace.
"""
import re

from connector_map_common import correspondence_to_feel, feel_str, pega_ref_to_feel

TOKEN = re.compile(r"<%(--.*?--|=?)(.*?)%>", re.S)
READ = re.compile(r'^tools\s*\.\s*get(?:StepPage|PrimaryPage)\s*\(\s*\)\s*\.\s*getString\s*\(\s*"([^"]+)"\s*\)$')
PARAM = re.compile(r'^tools\s*\.\s*getParamValue\s*\(\s*"([A-Za-z_]\w*)"\s*\)$')
LIT = re.compile(r'^"((?:[^"\\]|\\.)*)"$')
NAME = re.compile(r"^[A-Za-z_]\w*$")


class JspError(ValueError):
    pass


def _value(src, local):
    """FEEL for a VALUE (never null, like Pega's getString)."""
    s = src.strip()
    m = READ.match(s) or PARAM.match(s)
    if m:
        var = pega_ref_to_feel("." + m.group(1).lstrip("."))
        if not var:
            raise JspError("property name %r" % m.group(1))
        return '(if %s = null then "" else string(%s))' % (var, var), var
    m = LIT.match(s)
    if m:
        return feel_str(bytes(m.group(1), "utf-8").decode("unicode_escape")), None
    if NAME.match(s) and s in local:
        return local[s], None
    raise JspError("value %r" % src.strip())


def _atom(src, local, refs):
    s = src.strip()
    patterns = [
        (r"^(.+?)\s*!=\s*null$", lambda v: "%s != null" % v[0]),
        (r"^(.+?)\s*==\s*null$", lambda v: "%s = null" % v[0]),
        (r'^!\s*(.+?)\s*\.\s*equals\s*\(\s*("(?:[^"\\]|\\.)*")\s*\)$', lambda v: "%s != %s" % (v[0], v[1])),
        (r'^(.+?)\s*\.\s*equals\s*\(\s*("(?:[^"\\]|\\.)*")\s*\)$', lambda v: "%s = %s" % (v[0], v[1])),
        (r'^!\s*("(?:[^"\\]|\\.)*")\s*\.\s*equals\s*\(\s*(.+?)\s*\)$', lambda v: "%s != %s" % (v[1], v[0])),
        (r'^("(?:[^"\\]|\\.)*")\s*\.\s*equals\s*\(\s*(.+?)\s*\)$', lambda v: "%s = %s" % (v[1], v[0])),
        (r"^!\s*(.+?)\s*\.\s*isEmpty\s*\(\s*\)$", lambda v: '%s != ""' % v[0]),
        (r"^(.+?)\s*\.\s*isEmpty\s*\(\s*\)$", lambda v: '%s = ""' % v[0]),
    ]
    for rx, out in patterns:
        m = re.match(rx, s)
        if m:
            vals = []
            for g in m.groups():
                if LIT.match(g.strip()):
                    vals.append(_value(g, local)[0])
                else:
                    feel, ref = _value(g, local)
                    if ref:
                        refs.append(ref)
                    vals.append(feel)
            return out(vals)
    raise JspError("condition %r" % s)


def _cond(src, local, refs):
    if "(" in re.sub(r'"(?:[^"\\]|\\.)*"|\w+\s*\(|\(\s*\)', "", src):  # grouping parentheses: not in the grammar
        raise JspError("condition with parentheses %r" % src.strip())
    ors = []
    for part in re.split(r"\|\|", src):
        ands = [_atom(a, local, refs) for a in re.split(r"&&", part)]
        ors.append(" and ".join("(%s)" % a for a in ands))
    return " or ".join("(%s)" % o for o in ors)


def _statements(code):
    """Split a scriptlet into statements: declarations end with ';', braces are their own statements."""
    out, buf, q = [], "", False
    for ch in code:
        if ch == '"' and not buf.endswith("\\"):
            q = not q
        buf += ch
        if not q and (ch == ";" or ch == "{" or ch == "}"):
            out.append(buf.strip())
            buf = ""
    if buf.strip():
        out.append(buf.strip())
    # "}" followed by "else {" / "else if (...) {" belong together
    merged = []
    for s in out:
        if merged and merged[-1] == "}" and s.startswith("else"):
            merged[-1] = "} " + s
        else:
            merged.append(s)
    return merged


def template_to_feel(html):
    """(FEEL expression with leading '=', referenced variables, problems). Without JSP this is exactly
    correspondence_to_feel. With JSP outside the grammar: problems lists it and the expression is the
    plain conversion (JSP left as text), so callers must treat problems as unresolved."""
    if "<%" not in html:
        return correspondence_to_feel(html)
    try:
        return _translate(html)
    except JspError as e:
        expr, refs, bad = correspondence_to_feel(html)
        return expr, refs, bad + ["JSP not in the translatable subset (%s)" % e]


def _translate(html):
    local, refs = {}, []
    root = []
    stack = [("root", root, None)]  # (kind, current branch list, if-node)
    pos = 0

    def text(s):
        if s:
            stack[-1][1].append(("text", s))

    for m in TOKEN.finditer(html):
        text(html[pos:m.start()])
        pos = m.end()
        kind, body = m.group(1), m.group(2)
        if kind.startswith("--"):
            continue
        if kind == "=":
            feel, ref = _value(body, local)
            if ref:
                refs.append(ref)
            stack[-1][1].append(("expr", feel))
            continue
        for st in _statements(body):
            mm = re.match(r"^String\s+([A-Za-z_]\w*)\s*=\s*(.+);$", st, re.S)
            if mm:
                feel, ref = _value(mm.group(2), local)
                if ref:
                    refs.append(ref)
                local[mm.group(1)] = feel
                continue
            mm = re.match(r"^if\s*\((.+)\)\s*\{$", st, re.S)
            if mm:
                node = ["if", [(_cond(mm.group(1), local, refs), [])], None]
                stack[-1][1].append(node)
                stack.append(("if", node[1][0][1], node))
                continue
            mm = re.match(r"^\}\s*else\s+if\s*\((.+)\)\s*\{$", st, re.S)
            if mm and stack[-1][0] == "if":
                node = stack.pop()[2]
                node[1].append((_cond(mm.group(1), local, refs), []))
                stack.append(("if", node[1][-1][1], node))
                continue
            if re.match(r"^\}\s*else\s*\{$", st) and stack[-1][0] == "if":
                node = stack.pop()[2]
                node[2] = []
                stack.append(("else", node[2], node))
                continue
            if st == "}" and stack[-1][0] in ("if", "else"):
                stack.pop()
                continue
            raise JspError("statement %r" % st)
    text(html[pos:])
    if len(stack) != 1:
        raise JspError("unbalanced braces")
    bad = []

    def render(nodes):
        parts = []
        for n in nodes:
            if n[0] == "text":
                e, r, b = correspondence_to_feel(n[1], strip=False)
                refs.extend(r)
                bad.extend(b)
                if e != '=""':
                    parts.append(e[1:])
            elif n[0] == "expr":
                parts.append(n[1])
            else:
                _, branches, els = n
                out = render(els) if els is not None else '""'
                for cond, body in reversed(branches):
                    out = "(if %s then %s else %s)" % (cond, render(body), out)
                parts.append(out)
        return " + ".join(parts) if parts else '""'

    return "=" + render(root), sorted(set(refs)), bad
