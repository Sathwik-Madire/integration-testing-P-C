"""connector_map_common.py - shared pieces of the Pega -> Camunda 8 connector mapping (used by map_connectors.py).

Holds: FEEL/secret/name helpers, the Task model that writes a BPMN service task, and MapContext, which owns
the parser output, the connector catalog and the list of mapped items. The per-connector mappers live in
connector_map_<type>.py and only call MapContext / Task methods, so every mapping follows the same rules:

* an input binding the target template version does not define is never written (Task.inp drops it and the
  item reports it);
* a value the archive does not contain is recorded with MapContext.unresolved (item complete=false and a TODO
  comment in the BPMN), never guessed;
* secrets are referenced by name ({{secrets.NAME}}), never read or written.
Standard library only. Python 3.9+.
"""
import math
import os
import re
import threading
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_CATALOG = os.path.join(HERE, "c8_9-connector-catalog.json")
DEFAULT_VERSION = "8.9"

NS = {"bpmn": "http://www.omg.org/spec/BPMN/20100524/MODEL", "bpmndi": "http://www.omg.org/spec/BPMN/20100524/DI",
      "dc": "http://www.omg.org/spec/DD/20100524/DC", "di": "http://www.omg.org/spec/DD/20100524/DI",
      "zeebe": "http://camunda.org/schema/zeebe/1.0", "modeler": "http://camunda.org/schema/modeler/1.0"}
for _p, _u in NS.items():
    ET.register_namespace(_p, _u)


_NS_LOCK = threading.Lock()


def tostring(el):
    """Serialize with this module's prefixes. ElementTree's namespace registry is process-wide and other BPMN/DMN writers in the same
    process register the same URIs under other prefixes (``""`` for BPMN), so the prefixes are registered again right here."""
    with _NS_LOCK:
        for _p, _u in NS.items():
            ET.register_namespace(_p, _u)
        return ET.tostring(el, encoding="unicode")


def q(prefix, tag):
    return "{%s}%s" % (NS[prefix], tag)


# ------------------------------------------------------------------------------------------------
# Names, secrets, FEEL
# ------------------------------------------------------------------------------------------------
def ident(s):
    """A BPMN-id / FEEL-name safe identifier."""
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def camel(s):
    parts = [p if not p.isupper() else p.lower() for p in re.split(r"[^A-Za-z0-9]+", str(s)) if p]  # POSTXML -> postxml
    if not parts:
        return "value"
    out = parts[0][0].lower() + parts[0][1:] + "".join(p[0].upper() + p[1:] for p in parts[1:])
    return out if not out[0].isdigit() else "v" + out


def secret_name(*parts):
    return re.sub(r"_+", "_", "_".join(re.sub(r"[^A-Za-z0-9]", "_", str(p)).upper() for p in parts if p)).strip("_")


def secret(*parts):
    return "{{secrets.%s}}" % secret_name(*parts)


def feel_str(s):
    """A FEEL string literal."""
    return '"%s"' % str(s).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "")


FEEL_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$")


def pega_ref_to_feel(ref):
    """'Param.Email' -> 'Email', '.Customer.Email' -> 'Customer.Email', 'Primary.X' -> 'X'; None if not a reference."""
    r = str(ref).strip()
    for pre in ("Param.", "param.", "Primary.", "pyWorkPage.", "."):
        if r.startswith(pre):
            r = r[len(pre):]
            break
    else:
        return None
    r = re.sub(r"\(\d+\)", "", r)  # page-list subscripts are not mapped
    return r if FEEL_NAME.match(r) else None


def value_to_feel(v):
    """A Pega step parameter (reference or literal) as a FEEL expression (with leading '='), plus how it was read."""
    ref = pega_ref_to_feel(v)
    if ref:
        return "=" + ref, "reference"
    s = str(v)
    if len(s) >= 2 and s[0] == s[-1] == '"':
        s = s[1:-1]
    return "=" + feel_str(s), "literal"


REF_RE = re.compile(r"<pega:reference\s+name=[\"']([^\"']+)[\"'][^>]*?(?:/>|>\s*</pega:reference>)", re.I)


def correspondence_to_feel(html, strip=True):
    """Pega correspondence HTML -> FEEL string expression. Each <pega:reference name=".X"> becomes a null-safe
    string(X). Line breaks are insignificant in HTML and become spaces. strip=False keeps edge whitespace (used
    for the text pieces between JSP blocks). Returns (expression, referenced variables, unconverted tags)."""
    html = re.sub(r"\s*\r?\n\s*", " ", html)
    html = html.strip() if strip else html
    pieces, refs, bad, pos = [], [], [], 0
    for m in REF_RE.finditer(html):
        if m.start() > pos:
            pieces.append(feel_str(html[pos:m.start()]))
        var = pega_ref_to_feel(m.group(1)) or pega_ref_to_feel("." + m.group(1))  # ".X", "Param.X", "pyWorkPage.X" or "X"
        if var:
            refs.append(var)
            pieces.append('(if %s = null then "" else string(%s))' % (var, var))
        else:
            bad.append(m.group(1))
            pieces.append(feel_str(m.group(0)))
        pos = m.end()
    if pos < len(html):
        pieces.append(feel_str(html[pos:]))
    rest = REF_RE.sub("", html)
    leftover = re.findall(r"<pega:[a-z]+[^>]*>", rest, re.I) + \
        ["JSP scriptlet " + m[:60] for m in re.findall(r"<%.*?%>", rest, re.S)]
    return ("=" + " + ".join(pieces) if pieces else '=""'), sorted(set(refs)), bad + leftover


INCLUDE_RE = re.compile(r"<pega:include\s+name=[\"']([^\"'.]+)(?:\.[^\"']*)?[\"'][^>]*?type=[\"']Rule-Corr-Fragment[\"'][^>]*?"
                        r"(?:/>|>\s*</pega:include>)", re.I)


def inline_fragments(html, fragments, depth=0):
    """Replace <pega:include ... type="Rule-Corr-Fragment"> with the fragment's body (recursively). Returns (html,
    included fragment names, missing fragment names). `fragments`: {NAME: fragment item}."""
    used, missing = [], []

    def sub(m):
        name = m.group(1)
        frag = fragments.get(name.upper())
        if frag is None or depth > 5:
            missing.append(name)
            return m.group(0)
        used.append(name)
        inner, u, mi = inline_fragments(str(frag["properties"].get("pySourceStream") or ""), fragments, depth + 1)
        used.extend(u)
        missing.extend(mi)
        return inner
    return INCLUDE_RE.sub(sub, html), used, missing


def unquote(v):
    """A Pega string literal used as a rule name ('"WelcomeLetter"' set by Property-Set) -> WelcomeLetter."""
    s = str(v).strip() if v is not None else ""
    return s[1:-1] if len(s) >= 2 and s[0] == s[-1] == '"' else (s or None)


def timeout_seconds(ms):
    """Pega milliseconds -> whole seconds, rounded up (None if not a number)."""
    try:
        return max(1, math.ceil(int(ms) / 1000))
    except (TypeError, ValueError):
        return None


def short_name(item):
    return item["name"].split(" ")[-1]


def first(props, *names):
    """(property name, value) of the first non-empty candidate property."""
    for n in names:
        v = props.get(n)
        if v not in (None, "", [], {}):
            return n, v
    return None, None


# ------------------------------------------------------------------------------------------------
# Task model
# ------------------------------------------------------------------------------------------------
class Task:
    """One BPMN service task bound to a connector element template (or a plain job-worker task)."""

    def __init__(self, info, element_id, name):
        self.info, self.id, self.name = info, element_id, name
        self.inputs, self.headers, self.comments, self.dropped = [], {}, [], []
        self.open, self.defaults = set(), []  # bindings left open on purpose / filled with template defaults
        self.job_type = info["job_type"] if info else None
        self.retries = "3"
        self.loop = None  # (inputCollection FEEL, inputElement, sequential) -> multi-instance

    def inp(self, binding, value):
        if value is None:
            return
        if self.info and binding not in self.info["inputs"]:
            self.dropped.append(binding)
            return
        self.inputs.append((binding, str(value)))

    def element(self):
        attrs = {"id": self.id, "name": self.name}
        if self.info:
            attrs[q("zeebe", "modelerTemplate")] = self.info["template_id"]
            attrs[q("zeebe", "modelerTemplateVersion")] = str(self.info["template_version"])
        el = ET.Element(q("bpmn", "serviceTask"), attrs)
        ext = ET.SubElement(el, q("bpmn", "extensionElements"))
        for c in self.comments:
            ext.append(ET.Comment(" %s " % c.replace("--", "- -")))
        ET.SubElement(ext, q("zeebe", "taskDefinition"), {"type": self.job_type, "retries": self.retries})
        if self.inputs:
            io = ET.SubElement(ext, q("zeebe", "ioMapping"))
            for k, v in self.inputs:
                ET.SubElement(io, q("zeebe", "input"), {"source": v, "target": k})
        hdrs = dict(self.headers)
        if self.info:
            hdrs = {"elementTemplateVersion": str(self.info["template_version"]),
                    "elementTemplateId": self.info["template_id"], **hdrs}
        if hdrs:
            th = ET.SubElement(ext, q("zeebe", "taskHeaders"))
            for k, v in hdrs.items():
                ET.SubElement(th, q("zeebe", "header"), {"key": k, "value": v})
        if self.loop:
            mi = ET.SubElement(el, q("bpmn", "multiInstanceLoopCharacteristics"),
                               {"isSequential": "true" if self.loop[2] else "false"})
            ET.SubElement(ET.SubElement(mi, q("bpmn", "extensionElements")), q("zeebe", "loopCharacteristics"),
                          {"inputCollection": self.loop[0], "inputElement": self.loop[1]})
        return el


def fragment(el):
    ET.indent(el, space="  ")
    return tostring(el)


# ------------------------------------------------------------------------------------------------
# Mapping context
# ------------------------------------------------------------------------------------------------
class MapContext:
    def __init__(self, cats, catalog, version, matcher=None):
        self.cats, self.catalog, self.version, self.matcher = cats, catalog, version, matcher
        self.items, self.ids = [], set()
        self.corr = {}
        for c in cats.get("correspondence", []):
            stream = (c["summary"].get("stream_name") or c["name"].split(" ")[-1].split("!")[0]).upper()
            self.corr.setdefault(stream, []).append(c)
        self.fragments = {}  # Rule-Corr-Fragment by name, for <pega:include>
        for c in cats.get("correspondence_fragments", []):
            stream = (c["summary"].get("stream_name") or c["name"].split(" ")[0]).upper()
            self.fragments.setdefault(stream, c)
        self.accounts = {(a["summary"].get("account_name") or a["name"].split("!")[0]).upper(): a
                         for a in cats.get("email_accounts", [])}
        self.auth_profiles = {short_name(p).upper(): p for p in cats.get("auth_profiles", [])}

    # catalog ----------------------------------------------------------------------------------------
    def info(self, key):
        """Template facts of connector `key`: the hand-written catalog first, else the discovery index (connector_match)."""
        hand = ((self.catalog["connectors"].get(key) or {}).get("versions") or {}).get(self.version)
        if hand or not self.matcher:
            return hand
        c = self.matcher.cand(key)
        if not c or c["source"] != "official":
            return None
        return {"template_id": c["template_id"], "template_version": c["template_version"], "job_type": c["job_type"],
                "inputs": sorted(i["binding"] for i in c["inputs"]), "source": c["url"]}

    def connector_name(self, key):
        if key in self.catalog["connectors"]:
            return self.catalog["connectors"][key]["name"]
        return self.matcher.cand(key)["name"]

    def handwritten_key(self, cand):
        """Catalog key of the hand-written mapper for an index/Marketplace candidate (same element template), or None."""
        for k, c in self.catalog["connectors"].items():
            info = (c.get("versions") or {}).get(self.version)
            if info and cand.get("template_id") and info["template_id"] == cand["template_id"]:
                return k
        return None

    # items ------------------------------------------------------------------------------------------
    def elem_id(self, base):
        i, n = "Task_" + ident(base), 2
        while i in self.ids:
            i, n = "Task_%s_%d" % (ident(base), n), n + 1
        self.ids.add(i)
        return i

    def new_item(self, pega, key, match, task_name, id_base):
        """(item, task) for one Pega integration mapped to catalog connector `key` (None = no connector)."""
        info = self.info(key) if key else None
        it = {"pega": pega, "match": match, "complete": True,
              "camunda": ({"connector": key, "name": self.connector_name(key), "template_id": info["template_id"],
                           "template_version": info["template_version"], "job_type": info["job_type"],
                           "source": info["source"]} if info else None),
              "fields": [], "secrets": [], "unresolved": [], "notes": []}
        task = Task(info, self.elem_id(id_base), task_name)
        if key and not info:
            it["match"], it["camunda"], it["complete"] = "no_ootb", None, False
            task.job_type = it["job_worker_type"] = "pega.%s.%s" % (key, ident(id_base))
            it["notes"].append("%s is not shipped in Camunda %s (catalog): use a job worker or another version."
                               % (self.connector_name(key), self.version))
            it["unresolved"].append("implement job worker %r or target a version that has the %s connector"
                                    % (task.job_type, self.connector_name(key)))
        return it, task

    @staticmethod
    def pega_ref(c):
        return {"class": c["class"], "name": c["name"], "key": c["key"], "ruleset": c.get("ruleset")}

    @staticmethod
    def field(it, pega_field, pega_value, binding, value, rule):
        it["fields"].append({"pega": pega_field, "pega_value": pega_value, "camunda": binding, "camunda_value": value,
                             "rule": rule})

    @staticmethod
    def unresolved(it, task, msg):
        it["unresolved"].append(msg)
        it["complete"] = False
        task.comments.append("TODO: " + msg)

    @staticmethod
    def need(it, path, kind="text"):
        """Record a process variable the task reads (kind: text | email | json), for docs and sample generation."""
        it.setdefault("_vars", {}).setdefault(path, kind)

    def finish(self, it, task):
        from connector_map_template import Template  # local import: connector_map_template imports this module
        tmpl = Template(task.info)
        if tmpl.usable():
            tmpl.complete(task)  # Modeler-style template defaults + FEEL casting
            it["template_defaults"] = sorted(task.defaults)
            it["template_check"] = tmpl.lint(task)
            if it["template_check"]:
                it["complete"] = False
        if task.dropped and it["camunda"]:
            it["notes"].append("Not written (the %s template v%s for Camunda %s has no such input): %s"
                               % (it["camunda"]["template_id"], it["camunda"]["template_version"], self.version,
                                  ", ".join(sorted(set(task.dropped)))))
            it["fields"] = [f for f in it["fields"] if f["camunda"] not in task.dropped]
        it["variables"] = [{"name": k, "kind": v} for k, v in sorted(it.pop("_vars", {}).items())]
        it["element_id"] = task.id
        it["bpmn_fragment"] = fragment(task.element())
        it["_task"] = task
        self.items.append(it)

    # shared lookups -------------------------------------------------------------------------------
    def _sources_for(self, c):
        cls, nm = (c["summary"].get("class") or "").upper(), short_name(c).upper()
        for dp in self.cats.get("data_pages", []):
            for src in dp["summary"].get("sources", []):
                if (src.get("connector_class") or "").upper() == cls and (src.get("connector_name") or "").upper() == nm:
                    yield dp, src

    def declared_methods(self, c):
        """HTTP methods declared by the data pages that call connector c (authoritative)."""
        return sorted({src["method"].upper() for _, src in self._sources_for(c) if src.get("method")})

    def data_transforms(self, c, key):
        return sorted({src[key] for _, src in self._sources_for(c) if src.get(key)})

    def invoked_by(self, c):
        nm = short_name(c).upper()
        out = ["data page " + dp["name"] for dp, _ in self._sources_for(c)]
        for a in self.cats.get("integration_activities", []):
            for call in a["summary"].get("calls", []):
                if call.get("connector_class") and call["connector_class"] != c["class"].upper():
                    continue
                if call.get("kind") == "connector" and str(call.get("connector_name") or "").upper() == nm:
                    out.append("activity %s step %s" % (a["name"], call["step"]))
        return sorted(set(out))

    @staticmethod
    def error_handling(it, task, summary):
        task.headers.setdefault("retryBackoff", "PT30S")
        if summary.get("handler_flow"):
            it["notes"].append("Pega error handler flow %r: in Camunda the job is retried %s times (backoff PT30S) and "
                               "then raises an incident. If the flow did more (notify, route to a workbasket), add an "
                               "errorExpression and an error boundary event." % (summary["handler_flow"], task.retries))
