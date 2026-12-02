"""Runtime used by the code that activity_py.py generates from Pega activities (standard library only).

The clipboard is a dict of pages. `primary` is the page the activity runs on (for a queue processor, the queued item).
Paths follow Pega's syntax: `.prop` (step page), `Param.X`, `Local.X`, `Primary.prop`, `<Page>.prop`, list items `name(1)`,
`pxResults(1).pzInsKey`. Page lists are Python lists, value lists too; indexes are 1-based like Pega.

Fail closed: anything the converter could not convert, or that needs something only you can provide (a connector, a
when rule, an out-of-the-box activity), raises NotConverted with the step number and the reason. Nothing is skipped silently.
"""
import copy
import json
import re
import sqlite3
import uuid


class NotConverted(RuntimeError):
    """A step that has no automatic conversion (or an unbound hook). The message says which step and what to do."""


class ActivityExit(Exception):
    """Pega 'exit activity' (precondition or transition code 1): the activity ends normally."""


_IDX = re.compile(r"^(?P<name>[^()]+?)(?:\((?P<i>[^)]*)\))?$")


def _split(path):
    return [p for p in re.split(r"\.(?![^(]*\))", path) if p != ""]


class Clipboard:
    def __init__(self, primary=None, primary_class=None, params=None, store=None, hooks=None):
        self.pages = {"Primary": primary if primary is not None else {}}
        self.classes = {"Primary": primary_class}
        self.params = dict(params or {})
        self.locals = {}
        self.store = store or Store()
        self.hooks = hooks or Hooks()
        self.status_fail = False

    # -- paths ---------------------------------------------------------------------------------------------------------
    def _page(self, name, create=False):
        for k in self.pages:
            if k.lower() == (name or "Primary").lower():
                return self.pages[k]
        if (name or "").lower() in ("pyworkpage", "primary", ""):
            return self.pages["Primary"]
        if create:
            self.pages[name] = {}
            return self.pages[name]
        raise KeyError("page %s does not exist" % name)

    def _walk(self, root, parts, create):
        cur = root
        for i, part in enumerate(parts):
            m = _IDX.match(part)
            name, idx = m.group("name"), m.group("i")
            last = i == len(parts) - 1
            if idx is None:
                if last:
                    return cur, name
                nxt = cur.get(name)
                if nxt is None:
                    if not create:
                        return None, name
                    nxt = cur[name] = {}
                cur = nxt
            else:
                lst = cur.get(name)
                if lst is None:
                    if not create:
                        return None, name
                    lst = cur[name] = []
                k = int(idx) - 1
                while create and len(lst) <= k:
                    lst.append({} if not last else None)
                if k >= len(lst):
                    return None, name
                if last:
                    return (lst, k), name
                cur = lst[k]
        return cur, None

    def _resolve(self, path, step_page, create=False):
        p = path.strip()
        low = p.lower()
        if low.startswith("param."):
            return self.params, [p[6:]]
        if low.startswith("local."):
            return self.locals, [p[6:]]
        if p.startswith("."):
            return self._page(step_page, create), _split(p)
        parts = _split(p)
        head = parts[0]
        hm = _IDX.match(head)
        if len(parts) == 1:  # a bare name: a page or a local
            return self.locals, parts
        if hm and hm.group("name").lower() in (k.lower() for k in self.pages):
            return self._page(hm.group("name")), parts[1:]
        return self._page(head, create), parts[1:]

    def get(self, path, step_page=None):
        root, parts = self._resolve(path, step_page)
        container, last = self._walk(root, parts, False)
        if container is None:
            return None
        if isinstance(container, tuple):
            lst, k = container
            return lst[k] if k < len(lst) else None
        return container.get(last)

    def set(self, path, value, step_page=None):
        root, parts = self._resolve(path, step_page, create=True)
        container, last = self._walk(root, parts, True)
        if isinstance(container, tuple):
            container[0][container[1]] = value
        else:
            container[last] = value

    def remove_property(self, path, step_page=None):
        root, parts = self._resolve(path, step_page)
        container, last = self._walk(root, parts, False)
        if isinstance(container, dict):
            container.pop(last, None)


    # -- values, calls and storage used by generated code --------------------------------------------------------------------
    _PATH = re.compile(r"^(?:[A-Za-z_]\w*(?:\(\s*\d+\s*\))?)?(?:\.[A-Za-z_]\w*(?:\(\s*\d+\s*\))?)+$")

    def ref_or_literal(self, text, step_page=None):
        """A call parameter is text or a reference; a path counts as a reference when it starts with .  Param.  Local.
        or the name of a page that exists, otherwise it is the literal text."""
        t = text.strip()
        head = t.split(".")[0].split("(")[0]
        if t.startswith(".") or head.lower() in ("param", "local", "primary") or any(head.lower() == k.lower() for k in self.pages):
            return self.get(t, step_page)
        return text

    def call(self, fn, step_page, params, pass_params):
        """Call another activity: own parameter page (the current one when passed), the step page becomes Primary."""
        saved = (self.params, self.locals, self.pages["Primary"], self.classes.get("Primary"))
        try:
            if pass_params:
                saved[0].update(params)  # Pega hands the current parameter page itself to the callee
                self.params = saved[0]
            else:
                self.params = dict(params)
            self.locals = {}
            if step_page:
                self.pages["Primary"] = self._page(step_page)
                self.classes["Primary"] = self.classes.get(step_page)
            try:
                fn(self)
            except ActivityExit:
                pass
        finally:
            self.params, self.locals, self.pages["Primary"], self.classes["Primary"] = saved

    def obj_open_by_handle(self, handle, step_page, lock, where):
        cls, body = self.store.open_by_handle(handle)
        if body is None:
            self.status_fail = True
            raise LookupError("%s: no instance with handle %r" % (where, handle))
        name = step_page or "Primary"
        if name.lower() == "primary" or name.lower() == "pyworkpage":
            name = "Primary"
        self.pages[name] = body
        self.classes[name] = cls

    def obj_browse(self, page_name, cls, max_records):
        rows = self.store.browse(cls, max_records)
        self.pages[page_name] = {"pxResults": [{"pzInsKey": r.get("pzInsKey"), **r} for r in rows]}
        self.classes[page_name] = None

    def obj_save(self, step_page, write_now, where):
        name = step_page or "Primary"
        page = self._page(name)
        cls = self.classes.get(name) or page.get("pxObjClass")
        if not cls:
            raise NotConverted("%s: the class of page %s is unknown; give the primary class when you build the Clipboard" % (where, name))
        self.store.save(cls, page, now=write_now)

    # -- pages ---------------------------------------------------------------------------------------------------------
    def page_new(self, name, cls=None):
        self.pages[name] = {}
        self.classes[name] = cls

    def page_remove(self, name):
        for k in list(self.pages):
            if k.lower() == name.lower() and k != "Primary":
                del self.pages[k]
                self.classes.pop(k, None)
                return
        if name.lower() in ("primary", "pyworkpage"):
            raise NotConverted("Page-Remove of the primary page is not supported")

    def page_copy(self, src, dest):
        value = copy.deepcopy(self.get_page_value(src))
        if "." in dest or "(" in dest:
            self.set(dest, value)
        else:
            self.pages[dest] = value
            self.classes[dest] = self.classes.get(src)

    def get_page_value(self, name):
        if "." in name or "(" in name:
            return self.get(name)
        return self._page(name)

    def page_exists(self, name):
        try:
            return self.get_page_value(name) is not None
        except KeyError:
            return False


# -- expressions ----------------------------------------------------------------------------------------------------------
def plus(a, b):
    if a is None:
        a = ""
    if b is None:
        b = ""
    if isinstance(a, str) or isinstance(b, str):
        return "%s%s" % (a, b)
    return a + b


def num(v):
    if isinstance(v, (int, float)):
        return v
    s = str(v).strip()
    try:
        return int(s)
    except ValueError:
        return float(s)


def eq(a, b):
    if isinstance(a, str) or isinstance(b, str):
        return ("" if a is None else str(a)) == ("" if b is None else str(b))
    return a == b


FUNCTIONS = {
    "string.equals": lambda a, b: ("" if a is None else str(a)) == ("" if b is None else str(b)),
    "string.equalsignorecase": lambda a, b: ("" if a is None else str(a)).lower() == ("" if b is None else str(b)).lower(),
    "string.length": lambda a: len("" if a is None else str(a)),
    "string.trim": lambda a: ("" if a is None else str(a)).strip(),
    "string.touppercase": lambda a: ("" if a is None else str(a)).upper(),
    "string.tolowercase": lambda a: ("" if a is None else str(a)).lower(),
    "string.contains": lambda a, b: ("" if b is None else str(b)) in ("" if a is None else str(a)),
}


# -- storage (Obj-Open / Obj-Save / Obj-Browse) ---------------------------------------------------------------------------
class Store:
    """Stand-in for the Pega database: one SQLite table of JSON documents keyed by class and pzInsKey. Not Pega's own
    schema (see sql_schema_gen.py for that): replace it with your repository by passing another object with the same
    methods (open_by_handle, save, browse, delete)."""

    def __init__(self, path=":memory:"):
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute("CREATE TABLE IF NOT EXISTS pega_obj (cls TEXT, ins_key TEXT, body TEXT, PRIMARY KEY (cls, ins_key))")
        self.pending = []

    def save(self, cls, page, now=True):
        cls = cls.upper()
        key = page.get("pzInsKey") or ("%s %s" % (cls, page.get("pyID") or uuid.uuid4().hex))
        page["pzInsKey"] = key
        self.pending.append((cls, key, json.dumps(page, default=str)))
        if now:
            self.commit()
        return key

    def commit(self):
        for cls, key, body in self.pending:
            self.db.execute("INSERT OR REPLACE INTO pega_obj VALUES (?,?,?)", (cls, key, body))
        self.db.commit()
        self.pending = []

    def open_by_handle(self, handle):
        r = self.db.execute("SELECT cls, body FROM pega_obj WHERE ins_key = ?", (handle,)).fetchone()
        return (r[0], json.loads(r[1])) if r else (None, None)

    def browse(self, cls, max_records=None):
        q = "SELECT body FROM pega_obj WHERE cls = ? ORDER BY ins_key"
        rows = [json.loads(r[0]) for r in self.db.execute(q, (cls.upper(),))]
        return rows[:max_records] if max_records else rows

    def delete(self, handle):
        self.db.execute("DELETE FROM pega_obj WHERE ins_key = ?", (handle,))
        self.db.commit()


class Hooks:
    """What only you can provide. Register callables by name:
         hooks.externals["SendSimpleEmail"] = fn(params: dict, clip) -> None     out-of-the-box and external activities
         hooks.connectors["Connect-REST"]   = fn(params: dict, clip) -> None     connector calls (step page = result page)
         hooks.whens["Valid"]               = fn(clip) -> bool                   When rules
         hooks.queue                        = fn(params: dict, clip)              Queue-For-Processing
    An unregistered name raises NotConverted."""

    def __init__(self):
        self.externals, self.connectors, self.whens, self.queue = {}, {}, {}, None

    def enqueue(self, params, clip, where):
        if self.queue is None:
            raise NotConverted("%s: Queue-For-Processing needs hooks.queue (the queue worker registers it)" % where)
        return self.queue(params, clip)

    def call_external(self, name, params, clip, where):
        fn = next((f for k, f in self.externals.items() if k.lower() == name.lower()), None)
        if fn is None:
            raise NotConverted("%s: the activity %s has no conversion; register hooks.externals[%r]" % (where, name, name))
        return fn(params, clip)

    def connect(self, method, params, clip, where):
        fn = next((f for k, f in self.connectors.items() if k.lower() == method.lower()), None)
        if fn is None:
            raise NotConverted("%s: %s needs a connector; register hooks.connectors[%r]" % (where, method, method))
        return fn(params, clip)

    def when(self, name, clip, where):
        fn = next((f for k, f in self.whens.items() if k.lower() == name.lower()), None)
        if fn is None:
            raise NotConverted("%s: the when rule %s is not converted; register hooks.whens[%r]" % (where, name, name))
        return bool(fn(clip))


def not_converted(where, method, reason, detail=None):
    raise NotConverted("%s (%s) is not converted: %s%s" % (where, method, reason, "\n" + detail if detail else ""))


def run(fn, clip):
    """Run a generated activity function: exit-activity ends it normally."""
    try:
        fn(clip)
    except ActivityExit:
        pass
    return clip
