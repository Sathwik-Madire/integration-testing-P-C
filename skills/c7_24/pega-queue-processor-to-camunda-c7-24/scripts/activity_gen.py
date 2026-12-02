"""Language-neutral core of the Pega activity converter (used by activity_py.py and activity_java.py).

`Gen(activities, renderer)` decides, step by step, what is converted, what is a hook and what is not converted; the renderer
(PyR or JavaR) writes the code of each decision. The decisions are therefore identical in both languages.
See activity_py.py for the list of what is converted.
"""
import json
import re


class ExprError(Exception):
    pass


FUNCTION_NAMES = ("string.equals", "string.equalsignorecase", "string.length", "string.trim", "string.touppercase",
                  "string.tolowercase", "string.contains")

TOKEN = re.compile(r"""
    (?P<ws>\s+)
  | (?P<str>"(?:[^"\\]|\\.)*")
  | (?P<num>\d+(?:\.\d+)?)
  | (?P<fn>@[A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)*\s*\()
  | (?P<path>(?:[A-Za-z_]\w*(?:\(\s*\d+\s*\))?)?(?:\.[A-Za-z_]\w*(?:\(\s*\d+\s*\))?)+)
  | (?P<call>[A-Za-z_]\w*\s*\()
  | (?P<word>[A-Za-z_]\w*)
  | (?P<op>&&|\|\||==|!=|<=|>=|[+\-*/<>!(),])
""", re.X)

PATH_FULL = re.compile(r"^(?:[A-Za-z_]\w*(?:\(\s*\d+\s*\))?)?(?:\.[A-Za-z_]\w*(?:\(\s*\d+\s*\))?)+$")


def tokenize(s):
    out, i = [], 0
    while i < len(s):
        m = TOKEN.match(s, i)
        if not m:
            raise ExprError("cannot read %r" % s[i:i + 20])
        i = m.end()
        if m.lastgroup != "ws":
            out.append((m.lastgroup, m.group(m.lastgroup)))
    return out


class Expr:
    """Recursive descent over Pega's Java-like expressions; the emitter E renders each node in the target language."""

    def __init__(self, text, step_page, E):
        self.t, self.i, self.sp, self.E = tokenize(text), 0, step_page, E

    def peek(self):
        return self.t[self.i] if self.i < len(self.t) else (None, None)

    def take(self):
        tok = self.peek()
        self.i += 1
        return tok

    def parse(self):
        r = self.or_()
        if self.i != len(self.t):
            raise ExprError("unexpected %r" % (self.peek()[1],))
        return r

    def or_(self):
        a = self.and_()
        while self.peek() == ("op", "||"):
            self.take()
            a = self.E.or_(a, self.and_())
        return a

    def and_(self):
        a = self.cmp()
        while self.peek() == ("op", "&&"):
            self.take()
            a = self.E.and_(a, self.cmp())
        return a

    def cmp(self):
        a = self.add()
        k, v = self.peek()
        if k == "op" and v in ("==", "!=", "<", ">", "<=", ">="):
            self.take()
            return self.E.compare(a, v, self.add())
        return a

    def add(self):
        a = self.mul()
        while self.peek()[0] == "op" and self.peek()[1] in ("+", "-"):
            op = self.take()[1]
            b = self.mul()
            a = self.E.plus(a, b) if op == "+" else self.E.arith(a, "-", b)
        return a

    def mul(self):
        a = self.unary()
        while self.peek()[0] == "op" and self.peek()[1] in ("*", "/"):
            op = self.take()[1]
            a = self.E.arith(a, op, self.unary())
        return a

    def unary(self):
        if self.peek() == ("op", "!"):
            self.take()
            return self.E.not_(self.unary())
        if self.peek() == ("op", "-"):
            self.take()
            return self.E.neg(self.unary())
        return self.primary()

    def args(self):
        out = []
        if self.peek() == ("op", ")"):
            self.take()
            return out
        while True:
            out.append(self.or_())
            k, v = self.take()
            if (k, v) == ("op", ")"):
                return out
            if (k, v) != ("op", ","):
                raise ExprError("expected , or )")

    def primary(self):
        k, v = self.take()
        if k == "str":
            return self.E.string(json.loads(v))
        if k == "num":
            return self.E.number(v)
        if k == "path":
            return self.E.path(re.sub(r"\s+", "", v), self.sp)
        if k == "word":
            if v.lower() in ("true", "false"):
                return self.E.boolean(v.lower() == "true")
            if v.lower() == "null":
                return self.E.null()
            raise ExprError("the name %s is not a property path, literal or function" % v)
        if k == "op" and v == "(":
            e = self.or_()
            if self.take() != ("op", ")"):
                raise ExprError("expected )")
            return self.E.paren(e)
        if k == "fn":
            name = re.sub(r"\s+", "", v[1:-1]).lower()
            args = self.args()
            if name not in FUNCTION_NAMES:
                raise ExprError("the function @%s is not converted" % v[1:-1].strip())
            return self.E.function(name, args)
        if k == "call":
            name = v[:-1].strip()
            args = self.args()
            if name.lower() == "pageexists" and len(args) == 1:
                return self.E.page_exists(args[0])
            raise ExprError("the function %s is not converted" % name)
        raise ExprError("unexpected %r" % (v,))


# ------------------------------------------------------------------------------------------------------- Python emitters
class PyE:
    def string(self, v): return repr(v)
    def number(self, v): return v
    def boolean(self, b): return "True" if b else "False"
    def null(self): return "None"
    def path(self, p, sp): return "clip.get(%r, %r)" % (p, sp)
    def paren(self, e): return "(%s)" % e
    def or_(self, a, b): return "(bool(%s) or bool(%s))" % (a, b)
    def and_(self, a, b): return "(bool(%s) and bool(%s))" % (a, b)
    def not_(self, a): return "(not bool(%s))" % a
    def neg(self, a): return "(-rt.num(%s))" % a
    def plus(self, a, b): return "rt.plus(%s, %s)" % (a, b)
    def arith(self, a, op, b): return "(rt.num(%s) %s rt.num(%s))" % (a, op, b)

    def compare(self, a, op, b):
        if op == "==":
            return "rt.eq(%s, %s)" % (a, b)
        if op == "!=":
            return "(not rt.eq(%s, %s))" % (a, b)
        return "(rt.num(%s) %s rt.num(%s))" % (a, op, b)

    def function(self, name, args): return "rt.FUNCTIONS[%r](%s)" % (name, ", ".join(args))
    def page_exists(self, a): return "clip.page_exists(%s)" % a


# --------------------------------------------------------------------------------------------------------- Java emitters
def jstr(v):
    return json.dumps(v if v is not None else "")


class JavaE:
    """Every expression is an Object (Boolean, Long, Double, String, Map, List or null); Pega.* does the Pega semantics."""
    def string(self, v): return jstr(v)
    def number(self, v): return "Pega.number(%s)" % jstr(v)
    def boolean(self, b): return "Boolean.valueOf(%s)" % ("true" if b else "false")
    def null(self): return "null"
    def path(self, p, sp): return "clip.get(%s, %s)" % (jstr(p), jstr(sp) if sp else "null")
    def paren(self, e): return "(%s)" % e
    def or_(self, a, b): return "Boolean.valueOf(Pega.truth(%s) || Pega.truth(%s))" % (a, b)
    def and_(self, a, b): return "Boolean.valueOf(Pega.truth(%s) && Pega.truth(%s))" % (a, b)
    def not_(self, a): return "Boolean.valueOf(!Pega.truth(%s))" % a
    def neg(self, a): return "Pega.arith(Long.valueOf(0), \"-\", %s)" % a
    def plus(self, a, b): return "Pega.plus(%s, %s)" % (a, b)
    def arith(self, a, op, b): return "Pega.arith(%s, %s, %s)" % (a, jstr(op), b)
    def compare(self, a, op, b): return "Pega.compare(%s, %s, %s)" % (a, jstr(op), b)
    def function(self, name, args): return "Pega.function(%s%s)" % (jstr(name), "".join(", " + x for x in args))
    def page_exists(self, a): return "Boolean.valueOf(clip.pageExists(Pega.str(%s)))" % a


# -------------------------------------------------------------------------------------------------------------- renderers
def ident(s):
    return re.sub(r"\W+", "_", s).strip("_")


class PyR:
    E = PyE()
    ind = "    "

    def cond_expr(self, e): return e
    def lit(self, v): return repr(v)

    def header(self):
        return ('"""Generated from the Pega activities of the archive by tools/activity_py.py - regenerate, do not edit.\n'
                'Steps marked NotConverted raise at run time; steps marked hook need a callable registered in pega_runtime.Hooks."""\n'
                "import pega_runtime as _rt\nfrom pega_runtime import ActivityExit, NotConverted  # noqa: F401\n")

    def function(self, name, doc, body):
        return "\n\ndef %s(clip):\n    \"\"\"%s\"\"\"\n    rt = _rt\n%s" % (name, doc, "\n".join("    " + l for l in body) or "    pass")

    def registry(self, items): return "\n\nACTIVITIES = {\n%s\n}\n" % "\n".join("    %r: %s," % (k, v) for k, v in items)
    def comment(self, t): return "# " + t
    def set(self, target, expr, sp): return ["clip.set(%r, %s, %r)" % (target, expr, sp)]
    def page_new(self, name, cls): return ["clip.page_new(%r, %r)" % (name, cls)]
    def page_remove(self, name): return ["clip.page_remove(%r)" % name]
    def page_copy(self, a, b): return ["clip.page_copy(%r, %r)" % (a, b)]
    def open_handle(self, handle, sp, lock, where): return ["clip.obj_open_by_handle(%s, %r, %r, %r)" % (handle, sp, lock, where)]
    def browse(self, page, cls, mx): return ["clip.obj_browse(%r, %s, %s)" % (page, cls, repr(mx) if mx is not None else "None")]
    def save(self, sp, now, where): return ["clip.obj_save(%r, %r, %r)" % (sp, now, where)]
    def commit(self): return ["clip.store.commit()"]
    def clear_status(self): return ["clip.status_fail = False"]
    def empty(self): return ["pass  # empty step"]
    def ref(self, text, sp): return "clip.ref_or_literal(%r, %r)" % (text.strip(), sp)
    def params(self, items): return "{%s}" % ", ".join("%r: %s" % (k, v) for k, v in items)
    def call(self, fn, sp, params, pp): return ["clip.call(%s, %r, %s, %s)" % (fn, sp, params, "True" if pp else "False")]
    def external(self, name, params, where): return ["clip.hooks.call_external(%r, %s, clip, %r)" % (name, params, where)]
    def connect(self, m, params, where): return ["clip.hooks.connect(%r, %s, clip, %r)" % (m, params, where)]
    def enqueue(self, params, where): return ["clip.hooks.enqueue(%s, clip, %r)" % (params, where)]
    def when_hook(self, name, where): return "clip.hooks.when(%r, clip, %r)" % (name, where)

    def not_converted(self, where, method, reason, detail=None):
        return ["rt.not_converted(%r, %r, %r%s)" % (where, method, reason, ", %r" % detail if detail else "")]

    def guard(self, cond, body, negate=False):
        return ["if %s(%s):" % ("not " if negate else "", cond)] + ["    " + l for l in body]

    def exit_if(self, cond, negate=False):
        return ["if %s(%s):" % ("not " if negate else "", cond), "    raise ActivityExit()"]


class JavaR:
    E = JavaE()

    def cond_expr(self, e): return "Pega.truth(%s)" % e
    def lit(self, v): return jstr(v)

    def header(self): return ""

    def function(self, name, doc, body):
        return "\n    /** %s */\n    public static void %s(PegaClipboard clip) {\n%s\n    }\n" % (
            doc.replace("*/", "* /"), name, "\n".join("        " + l for l in body))

    def registry(self, items): return ""
    def comment(self, t): return "// " + t.replace("\n", " ")
    def set(self, target, expr, sp): return ["clip.set(%s, %s, %s);" % (jstr(target), expr, jstr(sp) if sp else "null")]
    def page_new(self, name, cls): return ["clip.pageNew(%s, %s);" % (jstr(name), jstr(cls) if cls else "null")]
    def page_remove(self, name): return ["clip.pageRemove(%s);" % jstr(name)]
    def page_copy(self, a, b): return ["clip.pageCopy(%s, %s);" % (jstr(a), jstr(b))]

    def open_handle(self, handle, sp, lock, where):
        return ["clip.objOpenByHandle(Pega.str(%s), %s, %s);" % (handle, jstr(sp) if sp else "null", jstr(where))]

    def browse(self, page, cls, mx):
        return ["clip.objBrowse(%s, Pega.str(%s), %s);" % (jstr(page), cls, ("Integer.valueOf(%d)" % mx) if mx is not None else "null")]

    def save(self, sp, now, where): return ["clip.objSave(%s, %s, %s);" % (jstr(sp) if sp else "null", "true" if now else "false", jstr(where))]
    def commit(self): return ["clip.store.commit();"]
    def clear_status(self): return ["clip.statusFail = false;"]
    def empty(self): return ["// empty step"]
    def ref(self, text, sp): return "clip.refOrLiteral(%s, %s)" % (jstr(text.strip()), jstr(sp) if sp else "null")
    def params(self, items): return "Pega.map(%s)" % ", ".join("%s, %s" % (jstr(k), v) for k, v in items)
    def call(self, fn, sp, params, pp): return ["clip.call(Activities::%s, %s, %s, %s);" % (fn, jstr(sp) if sp else "null", params, "true" if pp else "false")]
    def external(self, name, params, where): return ["clip.hooks.callExternal(%s, %s, clip, %s);" % (jstr(name), params, jstr(where))]
    def connect(self, m, params, where): return ["clip.hooks.connect(%s, %s, clip, %s);" % (jstr(m), params, jstr(where))]
    def enqueue(self, params, where): return ["clip.hooks.enqueue(%s, clip, %s);" % (params, jstr(where))]
    def when_hook(self, name, where): return "Boolean.valueOf(clip.hooks.when(%s, clip, %s))" % (jstr(name), jstr(where))

    def not_converted(self, where, method, reason, detail=None):
        return ["Pega.notConverted(%s, %s, %s, %s);" % (jstr(where), jstr(method), jstr(reason), jstr(detail) if detail else "null")]

    def guard(self, cond, body, negate=False):
        return ["if (%sPega.truth(%s)) {" % ("!" if negate else "", cond)] + ["    " + l for l in body] + ["}"]

    def exit_if(self, cond, negate=False):
        return ["if (%sPega.truth(%s)) {" % ("!" if negate else "", cond), "    throw new ActivityExit();", "}"]


# --------------------------------------------------------------------------------------------------------------------- Gen
class Gen:
    def __init__(self, activities, R):
        self.acts, self.R = activities, R
        self.by_name = {}
        for a in activities:
            self.by_name.setdefault((a["name"] or "").upper(), []).append(a)
        self.fn = {}
        for key, lst in self.by_name.items():
            for a in lst:
                self.fn[id(a)] = "activity_" + ident(a["name"]) + ("" if len(lst) == 1 else "__" + ident(a.get("class") or ""))

    def resolve(self, target, cls):
        lst = self.by_name.get((target or "").upper(), [])
        same = [a for a in lst if (a.get("class") or "").upper() == (cls or "").upper()]
        pick = same or lst
        return pick[0] if len(pick) == 1 else None

    def expr(self, text, sp):
        return Expr(text, sp, self.R.E).parse()

    def ref_or_lit(self, text, sp):
        if text is None:
            return self.R.E.null()
        if PATH_FULL.match(text.strip()):
            return self.R.ref(text, sp)
        return self.R.lit(text)

    def nc(self, where, method, reason, detail=None):
        return self.R.not_converted(where, method, reason, detail), "not_converted", reason

    def step_body(self, act, st, where):
        R = self.R
        m, sp, p = st["method"], st["page"], st["params"]
        if st["children"]:
            return self.nc(where, m, "the step holds a block of sub-steps")
        if st["repeat"]:
            return self.nc(where, m, "the step repeats over %s (for each): not converted" % (st["repeat"].get("property") or st["repeat"].get("kind")))
        if st["java"]:
            return self.nc(where, m, "Java step: port it by hand", st["java"])
        if m is None:
            return R.empty(), "converted", None
        low = m.lower()
        if low == "property-set":
            if not st["assign"]:
                return self.nc(where, m, "no property assignments in the step")
            lines = []
            try:
                for target, value in st["assign"]:
                    lines += R.set(target.strip(), self.expr(value, sp), sp)
            except ExprError as e:
                return self.nc(where, m, "expression not converted: %s" % e, " ; ".join("%s = %s" % tuple(t) for t in st["assign"]))
            return lines, "converted", None
        if low == "page-new":
            return (R.page_new(sp, p.get("NewClass")), "converted", None) if sp else self.nc(where, m, "no step page name")
        if low == "page-remove":
            return (R.page_remove(sp), "converted", None) if sp else self.nc(where, m, "no step page name")
        if low == "page-copy":
            if not (p.get("CopyFrom") and p.get("CopyInto")):
                return self.nc(where, m, "CopyFrom / CopyInto missing")
            return R.page_copy(p["CopyFrom"], p["CopyInto"]), "converted", None
        if low == "obj-open-by-handle":
            if "InstanceHandle" not in p:
                return self.nc(where, m, "InstanceHandle missing")
            return R.open_handle(self.ref_or_lit(p["InstanceHandle"], sp), sp, p.get("Lock"), where), "converted", None
        if low == "obj-browse":
            if not (p.get("PageName") and p.get("ObjClass")):
                return self.nc(where, m, "PageName / ObjClass missing")
            mx = int(p["MaxRecords"]) if str(p.get("MaxRecords", "")).isdigit() else None
            return R.browse(p["PageName"], self.ref_or_lit(p["ObjClass"], sp), mx), "converted", None
        if low == "obj-save":
            return R.save(sp, str(p.get("WriteNow", "")).lower() == "true", where), "converted", None
        if low == "commit":
            return R.commit(), "converted", None
        if low == "activity-clear-status":
            return R.clear_status(), "converted", None
        if low == "obj-open":
            return self.nc(where, m, "Obj-Open needs the key properties of class %s from the step page; use Obj-Open-By-Handle with the key or write the lookup" % p.get("OpenClass"))
        if low == "property-remove":
            return self.nc(where, m, "the property to remove is not stored in the step (read it from the rule form)")
        if low == "property-set-stream":
            return self.nc(where, m, "correspondence streams (Rule-Obj-Corr) are not converted")
        params = R.params([(k, self.ref_or_lit(v, sp)) for k, v in sorted(p.items())])
        if low.startswith("call "):
            target = m[5:].strip()
            callee = self.resolve(target, act.get("class"))
            if callee is not None:
                return R.call(self.fn[id(callee)], sp, params, st["pass_params"]), "converted", None
            if target.upper() in self.by_name:
                return self.nc(where, m, "several activities named %s: pick one by class" % target)
            return R.external(target, params, where), "hook", "activity %s is not in the archive: register hooks.externals" % target
        if re.match(r"^connect-", low):
            return R.connect(m, params, where), "hook", "register hooks.connectors[%r]" % m
        if low.startswith("queue-for-processing"):
            return R.enqueue(params, where), "hook", "register hooks.queue"
        return self.nc(where, m, "method %s has no conversion" % m)

    def guarded(self, act, st, where, body):
        R, w = self.R, st["when"]
        if not w:
            return body, None
        if w.get("unresolved"):
            return self.nc(where, st["method"], w["unresolved"])[0], "not_converted"
        expr = w["expr"].strip()
        try:
            cond = R.when_hook(expr, where) if re.fullmatch(r"[A-Za-z_]\w*", expr) and expr.lower() not in ("true", "false") \
                else self.expr(expr, st["page"])
        except ExprError as e:
            return self.nc(where, st["method"], "precondition not converted: %s" % e, expr)[0], "not_converted"
        t, f = (w.get("true") or "2"), (w.get("false") or "2")
        if (t, f) == ("2", "2"):
            return body, None
        if (t, f) == ("2", "3"):
            return R.guard(cond, body), None
        if (t, f) == ("3", "2"):
            return R.guard(cond, body, negate=True), None
        if (t, f) == ("1", "2"):
            return R.exit_if(cond) + body, None
        if (t, f) == ("2", "1"):
            return R.exit_if(cond, negate=True) + body, None
        return self.nc(where, st["method"], "precondition actions (%s / %s) are not converted" % (t, f))[0], "not_converted"

    @staticmethod
    def transition_ok(st):
        t = st["transition"]
        if not t:
            return True, None
        if (t.get("when") or "") == "StepStatusFail" and t.get("true") == "1":
            return True, None
        if str(t.get("enabled")).lower() in ("false", "0") and not t.get("when"):
            return True, None
        return False, "transition (%s -> %s / %s) is not converted" % (t.get("when"), t.get("true"), t.get("false"))

    def activity(self, act):
        R = self.R
        body, rep = [], {"activity": act["name"], "class": act.get("class"), "function": self.fn[id(act)], "steps": []}
        for st in act["steps"]:
            where = "activity %s step %d" % (act["name"], st["n"])
            body.append(R.comment("step %d: %s%s%s" % (st["n"], st["method"], " on %s" % st["page"] if st["page"] else "",
                                                       " - " + st["description"].replace("\n", " ") if st["description"] else "")))
            lines, status, note = self.step_body(act, st, where)
            ok, why = self.transition_ok(st)
            if not ok:
                lines, status, note = self.nc(where, st["method"], why)
            lines, w_status = self.guarded(act, st, where, lines)
            if w_status == "not_converted":
                status, note = "not_converted", (note or "precondition not converted")
            body.extend(lines)
            rep["steps"].append({"n": st["n"], "method": st["method"], "status": status, "note": note})
        doc = "Pega activity %s on %s (ruleset %s)." % (act["name"], act.get("class"), act.get("ruleset"))
        return R.function(self.fn[id(act)], doc, body), rep


def generate_with(activities, R):
    g = Gen(activities, R)
    parts, report = [], []
    for a in activities:
        code, rep = g.activity(a)
        parts.append(code)
        report.append(rep)
    return parts, report, g


def load(extract, names=None):
    cats = extract.get("categories", extract)
    acts = [a["summary"] for a in cats.get("activity_logic", [])]
    if names:
        up = {n.upper() for n in names}
        acts = [a for a in acts if (a["name"] or "").upper() in up]
    return acts


def closure(acts, roots):
    """Activities reachable from `roots` through Call steps (so a handler carries everything it needs)."""
    by = {}
    for a in acts:
        by.setdefault((a["name"] or "").upper(), []).append(a)
    seen, todo, out = set(), [r.upper() for r in roots], []

    def walk(steps, cls):
        for st in steps:
            m = st["method"] or ""
            if m.lower().startswith("call "):
                yield m[5:].strip(), cls
            yield from walk(st["children"], cls)
    while todo:
        n = todo.pop()
        for a in by.get(n, []):
            if id(a) in seen:
                continue
            seen.add(id(a))
            out.append(a)
            for t, c in walk(a["steps"], a.get("class")):
                todo.append(t.upper())
    return out


def summarize(report):
    steps = [s for r in report for s in r["steps"]]
    return {"activities": len(report), "steps": len(steps),
            "converted": sum(1 for s in steps if s["status"] == "converted"),
            "need_a_hook": sum(1 for s in steps if s["status"] == "hook"),
            "not_converted": sum(1 for s in steps if s["status"] == "not_converted")}
