"""c7_24_map_common.py - shared pieces of the Pega -> Camunda 7.24 connector mapping (used by c7_24_map_connectors.py).

Camunda 7 only. Nothing here is shared with the Camunda 8 mapper (connector_map_*.py): Camunda 7 has no
connector templates, no FEEL in connector inputs and no secrets store, so the building blocks differ:

* connector tasks use <camunda:connector> with <camunda:inputOutput>; values are JUEL text, camunda:map or a
  Groovy <camunda:script> (Groovy is bundled in the Camunda 7 distributions);
* credentials are read from environment variables in Groovy (System.getenv), never written to the BPMN;
* the connector input names a task may use come from c7_24-connector-catalog.json (built from the 7.24.0 source by
  c7_24_connector_catalog.py); an input that is not in the catalog is never written and is reported instead;
* every connector task is asynchronous (camunda:asyncBefore) with camunda:failedJobRetryTimeCycle R3/PT30S,
  the Camunda 7 equivalent of "retry 3 times, then raise an incident".
A value the archive does not contain is recorded with C7Context.unresolved (item complete=false and a TODO
comment in the BPMN), never guessed. Standard library only. Python 3.9+.
"""
import math
import os
import re
import threading
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_CATALOG = os.path.join(HERE, "c7_24-connector-catalog.json")
RETRY_CYCLE = "R3/PT30S"

NS = {"bpmn": "http://www.omg.org/spec/BPMN/20100524/MODEL", "bpmndi": "http://www.omg.org/spec/BPMN/20100524/DI",
      "dc": "http://www.omg.org/spec/DD/20100524/DC", "di": "http://www.omg.org/spec/DD/20100524/DI",
      "camunda": "http://camunda.org/schema/1.0/bpmn", "modeler": "http://camunda.org/schema/modeler/1.0"}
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
# Names, environment variables, JUEL, Groovy
# ------------------------------------------------------------------------------------------------
def ident(s):
    s = re.sub(r"[^A-Za-z0-9_]", "_", str(s)).strip("_") or "x"
    return s if not s[0].isdigit() else "_" + s


def camel(s):
    parts = [p if not p.isupper() else p.lower() for p in re.split(r"[^A-Za-z0-9]+", str(s)) if p]
    if not parts:
        return "value"
    out = parts[0][0].lower() + parts[0][1:] + "".join(p[0].upper() + p[1:] for p in parts[1:])
    return out if not out[0].isdigit() else "v" + out


def env_name(*parts):
    """Environment variable that holds a credential (the Camunda 7 replacement for connector secrets)."""
    return re.sub(r"_+", "_", "_".join(re.sub(r"[^A-Za-z0-9]", "_", str(p)).upper() for p in parts if p)).strip("_")


VAR_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$")


def pega_ref(ref):
    """'Param.Email' -> 'Email', '.Customer.Email' -> 'Customer.Email'; None if not a property reference."""
    r = str(ref).strip()
    for pre in ("Param.", "param.", "Primary.", "pyWorkPage.", "."):
        if r.startswith(pre):
            r = r[len(pre):]
            break
    else:
        return None
    r = re.sub(r"\(\d+\)", "", r)
    return r if VAR_NAME.match(r) else None


def juel_text(s):
    """Literal text for a camunda:inputParameter: escape JUEL expression starts so they stay literal."""
    return str(s).replace("${", "\\${").replace("#{", "\\#{")


def juel_ref(path):
    """JUEL for a variable path; fails (incident) if the root variable does not exist, like a missing Pega value."""
    return "${%s}" % path


def groovy_str(s):
    """A single-quoted Groovy string literal (no interpolation)."""
    return "'%s'" % str(s).replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n").replace("\r", "")


def groovy_var(path, null_safe=True):
    """Groovy expression reading a process variable path: execution.getVariable('a')?.b?.c (null-safe)."""
    root, *rest = path.split(".")
    expr = "execution.getVariable(%s)" % groovy_str(root)
    for r in rest:
        expr += ("?." if null_safe else ".") + r
    return expr


GROOVY_ENV = ("def env = { String n -> def v = System.getenv(n); "
              "if (v == null || v.isEmpty()) throw new IllegalStateException('environment variable ' + n + ' is not set'); v }")


def unquote(v):
    """A Pega string literal used as a rule name ('"WelcomeLetter"' set by Property-Set) -> WelcomeLetter."""
    s = str(v).strip() if v is not None else ""
    return s[1:-1] if len(s) >= 2 and s[0] == s[-1] == '"' else (s or None)


def timeout_seconds(ms):
    try:
        return max(1, math.ceil(int(ms) / 1000))
    except (TypeError, ValueError):
        return None


def request_config_script(timeout_s=None, redirects=None):
    """Groovy for the http-connector 'request-config' input (Camunda 7.24 / HttpClient 5): throw-http-error so 4xx/5xx
    raise an error, timeouts as Timeout objects. The Timeout class is looked up through the connector's class loader
    because the pre-packaged distributions relocate it (connectjar.org.apache.hc...) while embedded setups do not."""
    lines = ["def cfg = ['throw-http-error': 'TRUE']"]
    if timeout_s:
        lines += [
            "def cl = org.camunda.connect.httpclient.impl.RequestConfigOption.classLoader",
            "def timeout = ['org.apache.hc.core5.util.Timeout', 'connectjar.org.apache.hc.core5.util.Timeout']"
            ".findResult { n -> try { Class.forName(n, true, cl) } catch (ClassNotFoundException e) { null } }",
            "def seconds = { long s -> timeout.getMethod('ofSeconds', long).invoke(null, s) }",
            "cfg['connection-timeout'] = seconds(%dL)" % timeout_s,
            "cfg['response-timeout'] = seconds(%dL)" % timeout_s,
        ]
    if redirects is not None:
        lines.append("cfg['redirects-enabled'] = %s" % ("true" if redirects else "false"))
    lines.append("cfg")
    return "\n".join(lines)


def short_name(item):
    return item["name"].split(" ")[-1]


def first(props, *names):
    for n in names:
        v = props.get(n)
        if v not in (None, "", [], {}):
            return n, v
    return None, None


# ------------------------------------------------------------------------------------------------
# Task model (Camunda 7 BPMN service task)
# ------------------------------------------------------------------------------------------------
class Value:
    """An input/output parameter value: text (may contain JUEL), Groovy script, or map of str -> Value."""

    def __init__(self, kind, data):
        self.kind, self.data = kind, data

    @staticmethod
    def text(s):
        return Value("text", str(s))

    @staticmethod
    def script(s):
        return Value("script", str(s))

    @staticmethod
    def map(entries):
        return Value("map", list(entries))

    def to_json(self):
        if self.kind == "map":
            return {k: v.to_json() for k, v in self.data}
        return {self.kind: self.data}

    def write(self, el):
        if self.kind == "text":
            el.text = self.data
        elif self.kind == "script":
            ET.SubElement(el, q("camunda", "script"), {"scriptFormat": "groovy"}).text = self.data
        else:
            m = ET.SubElement(el, q("camunda", "map"))
            for k, v in self.data:
                v.write(ET.SubElement(m, q("camunda", "entry"), {"key": k}))


class Task:
    """A Camunda 7 service task: connector (connector_id) or external task (topic)."""

    def __init__(self, info, element_id, name):
        self.info, self.id, self.name = info, element_id, name
        self.connector_id = info.get("connector_id") if info else None
        self.topic = None
        self.inputs, self.outputs, self.comments, self.dropped = [], [], [], []

    def inp(self, name, value):
        if value is None:
            return
        if self.connector_id and name not in self.info.get("inputs", []):
            self.dropped.append(name)
            return
        self.inputs.append((name, value if isinstance(value, Value) else Value.text(value)))

    def out(self, name, value):
        self.outputs.append((name, value if isinstance(value, Value) else Value.text(value)))

    def element(self):
        attrs = {"id": self.id, "name": self.name}
        if self.topic:
            attrs[q("camunda", "type")] = "external"
            attrs[q("camunda", "topic")] = self.topic
        else:
            attrs[q("camunda", "asyncBefore")] = "true"
        el = ET.Element(q("bpmn", "serviceTask"), attrs)
        ext = ET.SubElement(el, q("bpmn", "extensionElements"))
        for c in self.comments:
            ext.append(ET.Comment(" %s " % c.replace("--", "- -")))
        if not self.topic:
            ET.SubElement(ext, q("camunda", "failedJobRetryTimeCycle")).text = RETRY_CYCLE
        holder = ext
        if self.connector_id:
            holder = ET.SubElement(ext, q("camunda", "connector"))
        if self.inputs or self.outputs:
            io = ET.SubElement(holder, q("camunda", "inputOutput"))
            for n, v in self.inputs:
                v.write(ET.SubElement(io, q("camunda", "inputParameter"), {"name": n}))
            for n, v in self.outputs:
                v.write(ET.SubElement(io, q("camunda", "outputParameter"), {"name": n}))
        if self.connector_id:
            ET.SubElement(holder, q("camunda", "connectorId")).text = self.connector_id
        return el


def fragment(el):
    ET.indent(el, space="  ")
    return tostring(el)


# ------------------------------------------------------------------------------------------------
# Mapping context
# ------------------------------------------------------------------------------------------------
class C7Context:
    def __init__(self, cats, catalog):
        self.cats, self.catalog = cats, catalog
        self.items, self.ids = [], set()
        self.corr = {}
        for c in cats.get("correspondence", []):
            stream = (c["summary"].get("stream_name") or c["name"].split(" ")[-1].split("!")[0]).upper()
            self.corr.setdefault(stream, []).append(c)
        self.accounts = {(a["summary"].get("account_name") or a["name"].split("!")[0]).upper(): a
                         for a in cats.get("email_accounts", [])}
        self.auth_profiles = {short_name(p).upper(): p for p in cats.get("auth_profiles", [])}

    def info(self, key):
        return self.catalog["connectors"].get(key)

    def elem_id(self, base):
        i, n = "Task_" + ident(base), 2
        while i in self.ids:
            i, n = "Task_%s_%d" % (ident(base), n), n + 1
        self.ids.add(i)
        return i

    def new_item(self, pega, key, match, task_name, id_base):
        """(item, task). key = catalog connector key, or None for an external task."""
        info = self.info(key) if key else None
        it = {"pega": pega, "match": match, "complete": True,
              "camunda7": ({"connector": key, "name": info["name"], "connector_id": info["connector_id"],
                            "provider": info["provider"], "artifact": info.get("artifact")} if info else None),
              "fields": [], "env": [], "unresolved": [], "notes": []}
        return it, Task(info, self.elem_id(id_base), task_name)

    def external(self, it, task, kind, name):
        task.topic = "pega.%s.%s" % (kind.lower(), ident(name))
        it["camunda7"] = {"connector": "external_task", "name": self.info("external_task")["name"],
                          "topic": task.topic, "provider": "camunda"}
        it["external_task_topic"] = task.topic

    @staticmethod
    def pega_ref(c):
        return {"class": c["class"], "name": c["name"], "key": c["key"], "ruleset": c.get("ruleset")}

    @staticmethod
    def field(it, pega_field, pega_value, target, value, rule):
        it["fields"].append({"pega": pega_field, "pega_value": pega_value, "camunda7": target,
                             "camunda7_value": value.to_json() if isinstance(value, Value) else value, "rule": rule})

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
        if task.dropped:
            it["notes"].append("Not written (connector %s has no such input in %s): %s" % (
                task.connector_id, self.catalog["release"], ", ".join(sorted(set(task.dropped)))))
            it["fields"] = [f for f in it["fields"] if f["camunda7"] not in task.dropped]
        it["env"] = sorted(set(it["env"]))
        it["variables"] = [{"name": k, "kind": v} for k, v in sorted(it.pop("_vars", {}).items())]
        it["element_id"] = task.id
        it["bpmn_fragment"] = fragment(task.element())
        it["_task"] = task
        self.items.append(it)

    # shared lookups ------------------------------------------------------------------------------------
    def _sources_for(self, c):
        cls, nm = (c["summary"].get("class") or "").upper(), short_name(c).upper()
        for dp in self.cats.get("data_pages", []):
            for src in dp["summary"].get("sources", []):
                if (src.get("connector_class") or "").upper() == cls and (src.get("connector_name") or "").upper() == nm:
                    yield dp, src

    def declared_methods(self, c):
        return sorted({src["method"].upper() for _, src in self._sources_for(c) if src.get("method")})

    def data_transforms(self, c, key):
        return sorted({src[key] for _, src in self._sources_for(c) if src.get(key)})

    def invoked_by(self, c):
        nm = short_name(c).upper()
        out = ["data page " + dp["name"] for dp, _ in self._sources_for(c)]
        for a in self.cats.get("integration_activities", []):
            for call in a["summary"].get("calls", []):
                if call.get("kind") == "connector" and str(call.get("connector_name") or "").upper() == nm:
                    out.append("activity %s step %s" % (a["name"], call["step"]))
        return sorted(set(out))

    @staticmethod
    def error_handling(it, summary):
        if summary.get("handler_flow"):
            it["notes"].append("Pega error handler flow %r: the task is asynchronous with failedJobRetryTimeCycle %s, so "
                               "it is retried and then raises an incident. If the flow did more, add an error boundary "
                               "event and throw a BpmnError from an output mapping script." % (summary["handler_flow"], RETRY_CYCLE))
