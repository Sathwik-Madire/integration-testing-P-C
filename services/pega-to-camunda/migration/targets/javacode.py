"""The Java code the ``java`` and ``temporal`` targets share: the runtime interface, one class per flow and per case, the service and
notification stubs, data records, resources and the answers the generated tests submit.

The generated flow and case code only talks to ``runtime.CaseRuntime``. ``runtime.BaseCaseRuntime`` holds the behaviour both targets
share (variables, pending tasks, stage changes); a target adds how a branch waits, runs in parallel and keeps time. Because Temporal
runs that shared code inside a workflow, it uses no threads, clocks, random numbers or unordered iteration.
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path
from xml.sax.saxutils import escape

from ..conditions import to_java, variables_of
from .common import form_js, java_name, java_string, sla_waits, write, write_json

JAVA_RELEASE = "21"
JACKSON_VERSION = "2.22.3"
JUNIT_VERSION = "5.14.4"
COMPILER_PLUGIN = "3.16.0"
SUREFIRE_PLUGIN = "3.6.1"
EXEC_PLUGIN = "3.7.0"

_KEYWORDS = frozenset(
    "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for "
    "goto if implements import instanceof int interface long native new package private protected public return short static strictfp "
    "super switch synchronized this throw throws transient try void volatile while true false null _ var yield record sealed permits".split())
_OBJECT_METHODS = frozenset(("clone", "equals", "finalize", "getClass", "hashCode", "notify", "notifyAll", "toString", "wait"))
# Folder names Windows refuses.
_DEVICES = frozenset(["con", "prn", "aux", "nul"] + [f"{p}{i}" for p in ("com", "lpt") for i in range(10)])
# A data record with one of these names would hide the type its own components use.
_TYPE_NAMES = frozenset(("String", "Object", "Boolean", "Long", "Integer", "Double", "BigDecimal", "List", "Map", "Override", "Record"))
_RECORD_TYPES = {"decimal": "BigDecimal", "double": "BigDecimal", "integer": "Long", "truefalse": "Boolean", "page": "Map<String, Object>",
                 "pagelist": "List<Object>", "pagegroup": "Map<String, Object>", "valuelist": "List<Object>", "valuegroup": "Map<String, Object>"}


class Unique:
    """Names no two of which differ only by case (Windows file names), kept short enough for Windows paths."""

    def __init__(self, reserved: tuple[str, ...] = ()):
        self.used = {r.lower() for r in reserved}

    def __call__(self, name: str, limit: int = 120, suffix: str = "") -> str:
        base, i = name[:limit], 2
        candidate = base + suffix
        while candidate.lower() in self.used:
            candidate, i = f"{base}{i}{suffix}", i + 1
        self.used.add(candidate.lower())
        return candidate


def comment(text: object) -> str:
    """``text`` safe inside a Java comment (no line breaks, no ``*/``, no backslash that could start a unicode escape)."""
    return " ".join(str(text or "").split()).replace("\\", "/").replace("*/", "* /")


def _member(text: str) -> str:
    name = java_name(text, capital=False)
    return f"{name}_" if name in _KEYWORDS or name in _OBJECT_METHODS else name


def _package(model: dict) -> str:
    parts = []
    for raw in str(model["application"]["java_package"]).split("."):
        part = re.sub(r"[^a-z0-9_]", "", raw.lower())[:30] or "app"
        if not part[0].isalpha():
            part = f"app{part}"
        if part in _KEYWORDS or part in _DEVICES:
            part = f"{part}app"
        parts.append(part)
    return ".".join(parts)


def _file_stem(text: str, unique: Unique) -> str:
    stem = re.sub(r"[^A-Za-z0-9_-]+", "_", text).strip("_") or "item"
    if len(stem) > 60:
        stem = f"{stem[:50]}_{hashlib.sha1(text.encode('utf-8')).hexdigest()[:8]}"
    return unique(stem)


def _sla_java(sla: dict | None) -> str | None:
    waits = sla_waits(sla) if sla else []
    if not waits:
        return None
    steps = ", ".join(f"new SlaStep({java_string(event)}, {java_string(wait)})" for event, wait in waits)
    return f"Sla.of({java_string(sla['name'])}, {java_string(sla['scope'])}, {steps})"


class JavaProject:
    """The names of everything generated for one model, and the writers both targets use."""

    def __init__(self, model: dict, root: Path):
        self.model, self.root = model, root
        self.package = _package(model)
        self.app = str(model["application"]["name"])
        self.slug = self.package.rsplit(".", 1)[-1]
        # A case stem names the Temporal workflow, so it must not form "CaseWorkflow" or "BaseCaseWorkflow".
        case_names, flow_names, stems = Unique(), Unique(), Unique(("Case", "BaseCase"))
        self.case_classes: dict[str, str] = {}
        self.case_stems: dict[str, str] = {}
        self.flow_classes: dict[str, str] = {}
        for case in model["cases"]:
            self.case_classes[case["key"]] = case_names(java_name(case["key"]), 40, "Case")
            self.case_stems[case["key"]] = stems(java_name(case["key"]), 40)
            for flow in case["flows"]:
                self.flow_classes[flow["id"]] = flow_names(java_name(flow["id"]), 48)
        methods = Unique()
        self.service_methods = {s["job_type"]: methods(_member(s["job_type"])) for s in model["services"]}
        self.decision_methods = {d["id"]: methods(java_name(f"evaluate {d['id']}", capital=False)) for d in model["decisions"]}
        sends = Unique(("slaEvent",))
        self.notification_methods = [(n, sends(java_name(f"send {n['name']}", capital=False))) for n in model["notifications"]]
        forms = Unique(("index",))
        self.form_files = {f["id"]: f"{_file_stem(f['id'], forms)}.json" for f in model["forms"]}

    @property
    def has_services(self) -> bool:
        return bool(self.model["services"] or self.model["decisions"])

    @property
    def has_sla(self) -> bool:
        for case in self.model["cases"]:
            slas = [case.get("sla")] + [s.get("sla") for s in case["stages"]]
            slas += [n.get("sla") for f in case["flows"] for n in f["nodes"] if n["type"] == "user_task"]
            if any(_sla_java(s) for s in slas):
                return True
        return False

    def java(self, subpackage: str, name: str, body: str, test: bool = False) -> None:
        """Writes ``<package>[.<subpackage>].<name>``; ``__PKG__`` in ``body`` is the base package."""
        package = f"{self.package}.{subpackage}" if subpackage else self.package
        folder = f"src/{'test' if test else 'main'}/java/{package.replace('.', '/')}"
        write(self.root, f"{folder}/{name}.java", f"package {package};\n\n" + body.strip("\n").replace("__PKG__", self.package) + "\n")

    # ------------------------------------------------------------------ everything shared
    def write_shared(self, activities: bool) -> None:
        """The runtime, flows, cases, services, data records and resources. ``activities`` annotates the stub interfaces for Temporal."""
        for name, body in RUNTIME.items():
            self.java("runtime", name, body)
        for case in self.model["cases"]:
            for flow in case["flows"]:
                self.java("flows", self.flow_classes[flow["id"]], self._flow(flow))
            self.java("cases", self.case_classes[case["key"]], self._case(case))
        self.java("cases", "CaseCatalog", self._catalog())
        self._services(activities)
        self._data()
        self._resources()

    # ------------------------------------------------------------------ flows
    def _user_task(self, node: dict) -> str:
        assignment = node.get("assignment") or {}
        lines = [f"rt.userTask(UserTask.of(FLOW, {java_string(node['id'])}, {java_string(node['name'])}, {java_string(node['form'])})",
                 f"        .assignedTo({java_string(assignment.get('type'))}, {java_string(assignment.get('value'))})"]
        if node.get("status"):
            lines.append(f"        .withStatus({java_string(node['status'])})")
        if node.get("outcome_variable"):
            lines.append(f"        .withOutcome({java_string(node['outcome_variable'])})")
        for action in node.get("actions") or []:
            lines.append(f"        .withAction({java_string(action['id'])}, {java_string(action['label'])}, {java_string(action['form'])})")
        sla = _sla_java(node.get("sla"))
        if sla:
            lines.append(f"        .withSla({sla})")
        elif node.get("sla"):
            lines.insert(0, f"// TODO service level {comment(node['sla'].get('name'))}: its intervals could not be read, no timer is started.")
        lines[-1] += ");"
        return "\n".join(lines)

    def _flow(self, flow: dict) -> str:
        outgoing: dict[str, list[dict]] = {}
        for edge in flow["edges"]:
            outgoing.setdefault(edge["from"], []).append(edge)
        leaves = any(n["type"] in ("jump", "subflow") for n in flow["nodes"])
        branches = []
        for node in flow["nodes"]:
            kind = node["type"]
            if kind == "end":
                continue
            edges = outgoing.get(node["id"], [])
            following = f"node = {java_string(edges[0]['to'] if edges else 'end')};"
            if kind == "start":
                body = [following]
            elif kind == "user_task":
                body = [self._user_task(node), following]
            elif kind == "service_task":
                method = self.service_methods[node["job_type"]]
                body = [f"rt.merge(rt.services().{method}(rt.snapshot()));", following]
            elif kind == "set_status":
                body = [f"rt.setStatus({java_string(node['status'])});", following]
            elif kind == "jump":
                body = [f"rt.jump({java_string(node['target'])});", "leftStage = true;", following]
            elif kind == "subflow":
                body = [f"if ({self.flow_classes[node['flow']]}.run(rt)) {{", "    leftStage = true;", '    node = "end";', "} else {",
                        f"    {following}", "}"]
            elif kind == "gateway":
                body = self._gateway(node, edges)
            else:
                raise ValueError(f"Unknown node type {kind!r} in flow {flow['id']}")
            if kind == "start":
                branches.append(f"                case {java_string(node['id'])} -> {following}")
                continue
            block = "\n".join(body).replace("\n", "\n                    ")
            branches.append(f"                case {java_string(node['id'])} -> {{ // {comment(node['name'])}\n"
                            f"                    {block}\n                }}")
        cases = "\n".join(branches)
        declare = "        boolean leftStage = false;\n" if leaves else ""
        result = "leftStage" if leaves else "false"
        imports = _imports(cases, [("num(", "static __PKG__.runtime.Values.num"), ("", "__PKG__.runtime.CaseRuntime"),
                                   ("Sla.of(", "__PKG__.runtime.Sla"), ("new SlaStep(", "__PKG__.runtime.SlaStep"),
                                   ("UserTask.of(", "__PKG__.runtime.UserTask")])
        return f"""
{imports}
/** Pega flow "{comment(flow['name'])}" ({comment(flow.get('label'))}). */
public final class {self.flow_classes[flow['id']]} {{

    private static final String FLOW = {java_string(flow['id'])};

    private {self.flow_classes[flow['id']]}() {{
    }}

    /** Runs the flow to its end. Returns true when it left the stage through a stage change. */
    public static boolean run(CaseRuntime rt) {{
{declare}        String node = "start";
        while (!"end".equals(node)) {{
            switch (node) {{
{cases}
                default -> throw new IllegalStateException("Unknown step " + node + " in " + FLOW);
            }}
        }}
        return {result};
    }}
}}
"""

    def _gateway(self, node: dict, edges: list[dict]) -> list[str]:
        conditional = [e for e in edges if not e["default"] and e.get("condition")]
        default = next((e for e in edges if e["default"]), None) or next((e for e in edges if not e.get("condition")), None)
        if not conditional:
            return [f"node = {java_string(default['to'] if default else 'end')};"]
        lines: list[str] = []
        for i, edge in enumerate(conditional):
            test = to_java(edge["condition"]["tree"], 'rt.get("%s")')
            lines += [f"{'if' if i == 0 else '} else if'} ({test}) {{ // {comment(edge['condition'].get('source'))}",
                      f"    node = {java_string(edge['to'])};"]
        lines.append("} else {")
        if default:
            lines.append(f"    node = {java_string(default['to'])};")
        else:
            lines.append(f"    throw new IllegalStateException({java_string('No condition of ' + node['id'] + ' is true')});")
        return lines + ["}"]

    # ------------------------------------------------------------------ cases
    def _case(self, case: dict) -> str:
        name = self.case_classes[case["key"]]
        methods = Unique()
        stage_methods = {s["id"]: methods(java_name(f"stage {s['name']}", capital=False)) for s in case["stages"]}
        defaults = []
        for variable in case["variables"]:
            value = variable.get("default")
            literal = {"boolean": "true" if value else "false", "number": repr(value if isinstance(value, (int, float)) else 0),
                       "list": "new ArrayList<>()"}.get(variable["type"], java_string("" if value is None else value))
            defaults.append(f"        values.put({java_string(variable['name'])}, {literal});")
        if case["stages"]:
            records = "\n".join(
                f"            case {java_string(s['id'])} -> new Stage({java_string(s['id'])}, {java_string(s['name'])}, "
                f"{java_string(s['next'])}, {'true' if s['terminal'] else 'false'},\n                    {java_string(s['entry_status'])}, "
                f"{java_string(s['resolution_status'])}, {_sla_java(s.get('sla')) or 'null'});" for s in case["stages"])
            stage_body = (f"        return switch (id) {{\n{records}\n"
                          '            default -> throw new IllegalStateException("Unknown stage " + id);\n        };')
            routes = "\n".join(f"            case {java_string(s['id'])} -> {stage_methods[s['id']]}(rt);" for s in case["stages"])
            router = (f"        switch (id) {{\n{routes}\n"
                      '            default -> throw new IllegalStateException("Unknown stage " + id);\n        }')
        else:
            stage_body = router = '        throw new IllegalStateException("This case has no stages: " + id);'
        bodies = "".join(self._stage(case, s, stage_methods[s["id"]]) for s in case["stages"])
        sla = _sla_java(case.get("sla"))
        sla_method = f"\n    @Override\n    public Sla sla() {{\n        return {sla};\n    }}\n" if sla else ""
        optional = ", ".join(self.flow_classes[f] for f in case.get("optional_flows") or [] if f in self.flow_classes)
        optional_note = f"\n * <p>Optional processes, not started by any stage: {optional}." if optional else ""
        flows = sorted({self.flow_classes[i["flow"]] for s in case["stages"] for g in s["groups"] for i in g})
        used = "\n".join(defaults) + stage_body + (sla or "") + bodies
        imports = _imports(used, [("num(", "static __PKG__.runtime.Values.num"), *[("", f"__PKG__.flows.{f}") for f in flows],
                                  ("", "__PKG__.runtime.CaseDefinition"), ("", "__PKG__.runtime.CaseRuntime"),
                                  ("Sla.of(", "__PKG__.runtime.Sla"), ("new SlaStep(", "__PKG__.runtime.SlaStep"),
                                  ("new ArrayList<>", "java.util.ArrayList"), ("", "java.util.LinkedHashMap"),
                                  ("List<Runnable>", "java.util.List"), ("", "java.util.Map")])
        return f"""
{imports}
/**
 * Pega case type "{comment(case['name'])}" ({comment(case['pega_class'])}).{optional_note}
 */
public final class {name} extends CaseDefinition {{

    @Override
    public String type() {{
        return {java_string(case['key'])};
    }}

    @Override
    public String name() {{
        return {java_string(case['name'])};
    }}

    @Override
    public String initialStage() {{
        return {java_string(case['initial_stage'])};
    }}
{sla_method}
    @Override
    public Map<String, Object> defaults() {{
        Map<String, Object> values = new LinkedHashMap<>();
{chr(10).join(defaults)}
        return values;
    }}

    @Override
    public Stage stage(String id) {{
{stage_body}
    }}

    @Override
    protected void runStage(CaseRuntime rt, String id) {{
{router}
    }}
{bodies}}}
"""

    def _stage(self, case: dict, stage: dict, method: str) -> str:
        lines: list[str] = []
        for position, group in enumerate(stage["groups"]):
            if position:
                lines += ["if (rt.jumped()) {", "    return;", "}"]

            def test(item: dict) -> str:
                return to_java(item["condition"]["tree"], 'rt.get("%s")')

            if len(group) == 1:
                item = group[0]
                call = f"{self.flow_classes[item['flow']]}.run(rt);"
                lines.append(f"// Process: {comment(item.get('label'))}")
                if item.get("condition"):
                    lines += [f"if ({test(item)}) {{ // {comment(item['condition'].get('source'))}", f"    {call}", "}"]
                else:
                    lines.append(call)
                continue
            branches = f"parallel{position + 1}"
            lines.append(f"List<Runnable> {branches} = new ArrayList<>();")
            for item in group:
                add = f"{branches}.add(() -> {self.flow_classes[item['flow']]}.run(rt));"
                lines.append(f"// Parallel process: {comment(item.get('label'))}")
                if item.get("condition"):
                    lines += [f"if ({test(item)}) {{ // {comment(item['condition'].get('source'))}", f"    {add}", "}"]
                else:
                    lines.append(add)
            lines.append(f"rt.parallel({branches});")
        body = "".join(f"        {line}\n" for line in lines) or "        // No process in this stage.\n"
        return f"""
    /** Stage "{comment(stage['name'])}" ({stage['id']}, {stage['kind']}). */
    private void {method}(CaseRuntime rt) {{
{body}    }}
"""

    def _catalog(self) -> str:
        entries = ", ".join(f"new {self.case_classes[c['key']]}()" for c in self.model["cases"])
        return f"""
import __PKG__.runtime.CaseDefinition;
import java.util.List;
import java.util.NoSuchElementException;

/** Every case type of the application. */
public final class CaseCatalog {{

    private static final List<CaseDefinition> CASES = List.of({entries});

    private CaseCatalog() {{
    }}

    public static List<CaseDefinition> all() {{
        return CASES;
    }}

    public static CaseDefinition require(String type) {{
        return CASES.stream().filter(c -> c.type().equals(type)).findFirst()
                .orElseThrow(() -> new NoSuchElementException("Unknown case type " + type));
    }}
}}
"""

    # ------------------------------------------------------------------ services, notifications, connectors
    def _services(self, activities: bool) -> None:
        declared, stubs = [], []
        entries = [(self.service_methods[s["job_type"]], f"Pega {s['kind']} \"{s['pega_name']}\" (job type {s['job_type']})", s["todo"])
                   for s in self.model["services"]]
        entries += [(self.decision_methods[d["id"]], f"Pega decision table \"{d['name']}\" (resource dmn/{d['file']})",
                     ["Evaluate the DMN file with a DMN engine and return the result as variables."]) for d in self.model["decisions"]]
        for method, title, todo in entries:
            declared.append(f"    /** {comment(title)}. Returns the variables to change. */\n"
                            f"    Map<String, Object> {method}(Map<String, Object> variables);")
            steps = "".join(f"        //   - {comment(step)}\n" for step in todo if comment(step))
            stubs.append(f"""    @Override
    public Map<String, Object> {method}(Map<String, Object> variables) {{
        // TODO implement {comment(title)}.
{steps}        LOG.log(System.Logger.Level.INFO, {java_string('Stub service called: ' + method)});
        return new LinkedHashMap<>();
    }}""")
        notes, note_stubs = [], []
        for notification, method in self.notification_methods:
            title = comment(f"Pega {notification['kind']} \"{notification['name']}\"")
            notes.append(f"    /** {title}. */\n    void {method}(Map<String, Object> variables);")
            note_stubs.append(f"""    @Override
    public void {method}(Map<String, Object> variables) {{
        // TODO send {title}.
        LOG.log(System.Logger.Level.INFO, {java_string('Stub notification: ' + method)});
    }}""")

        def interface(name: str, doc: str, prefix: str, members: list[str], extra: str = "") -> str:
            annotate = activities and bool(members or extra)
            lines = ["import __PKG__.runtime.SlaEvent;"] if extra else []
            if annotate:
                lines.append("import io.temporal.activity.ActivityInterface;")
            if members:
                lines.append("import java.util.Map;")
            annotation = f"@ActivityInterface(namePrefix = {java_string(prefix)})\n" if annotate else ""
            body = "\n\n".join(([extra] if extra else []) + members)
            return "\n".join(lines) + f"\n\n/** {doc} */\n{annotation}public interface {name} {{\n" + (f"\n{body}\n" if body else "") + "}\n"

        self.java("services", "Services", interface("Services", "The automated steps of the application, one method each.", "Service_", declared))
        self.java("services", "ServiceStubs", ("import java.util.LinkedHashMap;\nimport java.util.Map;\n\n" if stubs else "")
                  + "/** Replace each stub with the real implementation. */\npublic class ServiceStubs implements Services {\n"
                  + (("\n    private static final System.Logger LOG = System.getLogger(ServiceStubs.class.getName());\n\n"
                      + "\n\n".join(stubs) + "\n") if stubs else "") + "}\n")
        sla = "    /** A goal, deadline or passed-deadline time was reached while the work was still open. */\n    void slaEvent(SlaEvent event);"
        self.java("services", "Notifications", interface("Notifications", "What the application sends.", "Notification_", notes, sla))
        self.java("services", "NotificationStubs", "import __PKG__.runtime.SlaEvent;\n" + ("import java.util.Map;\n" if note_stubs else "") + """
/** Replace each stub with mail, chat or another channel. */
public class NotificationStubs implements Notifications {

    private static final System.Logger LOG = System.getLogger(NotificationStubs.class.getName());

    @Override
    public void slaEvent(SlaEvent event) {
        // TODO notify the people responsible.
        LOG.log(System.Logger.Level.INFO, "Service level " + event);
    }
""" + "".join(f"\n{s}\n" for s in note_stubs) + "}\n")
        if self.model["connectors"]:
            names, methods = Unique(), []
            for connector in self.model["connectors"]:
                title = comment(f"{connector['type']} connector \"{connector['name']}\"")
                where = comment(connector.get("url")) or "not in the export"
                methods.append(f"""    /** Pega {title}; address: {where}. */
    public static Map<String, Object> {names(java_name(f"call {connector['name']}", capital=False))}(Map<String, Object> request) {{
        // TODO implement the client (java.net.http.HttpClient) and configure its credentials outside the code.
        throw new UnsupportedOperationException({java_string('Connector not implemented: ' + str(connector['name']))});
    }}""")
            self.java("services", "Connectors", "import java.util.Map;\n\n/** Integration stubs; call them from the services. */\n"
                      "public final class Connectors {\n\n    private Connectors() {\n    }\n\n" + "\n\n".join(methods) + "\n}\n")

    # ------------------------------------------------------------------ data records and resources
    def _data(self) -> None:
        classes = Unique()
        for data in self.model["data_types"]:
            base = java_name(data["name"])
            name = classes(f"{base}Data" if base in _TYPE_NAMES or base in ("Data_", "") else base, 40)
            fields = Unique(tuple(_OBJECT_METHODS))
            members = []
            for field in data["fields"]:
                member = str(field["name"])
                if member in _KEYWORDS or member in _OBJECT_METHODS:
                    member += "_"
                kind = _RECORD_TYPES.get(str(field.get("type") or "").lower(), "String")
                members.append((kind, fields(member)))
            used = {k for kind, _ in members for k in re.findall(r"BigDecimal|List|Map", kind)}
            imports = "".join(f"import java.{'math' if k == 'BigDecimal' else 'util'}.{k};\n" for k in sorted(used))
            doc = f"/** Pega data class {comment(data['class_name'])}. */\n"
            if len(members) <= 200:
                inside = ",\n        ".join(f"{kind} {member}" for kind, member in members)
                declaration = f"public record {name}({chr(10) + '        ' + inside if inside else ''}) {{\n}}\n"
            else:  # a record cannot hold this many components
                declaration = f"public class {name} {{\n" + "".join(f"    public {kind} {member};\n" for kind, member in members) + "}\n"
            self.java("data", name, (imports + "\n" if imports else "") + doc + declaration)

    def _resources(self) -> None:
        for form in self.model["forms"]:
            write_json(self.root, f"src/main/resources/forms/{self.form_files[form['id']]}", form_js(form, "Camunda Cloud", "8.8.0"))
        write_json(self.root, "src/main/resources/forms/index.json", self.form_files)
        names = Unique()
        for decision in self.model["decisions"]:
            stem = _file_stem(str(decision["file"]).removesuffix(".dmn"), names)
            write(self.root, f"src/main/resources/dmn/{stem}.dmn", decision["dmn"])
        write(self.root, ".gitignore", "target/\n")

    # ------------------------------------------------------------------ tests
    def write_test_support(self) -> None:
        """What the generated tests of both targets submit: for each task, answers that are tried in turn on repeated visits."""
        tasks: dict[str, list[dict]] = {}
        task_slas: dict[str, list[str]] = {}
        flags: dict[str, dict] = {}
        for case in self.model["cases"]:
            conditions = [e["condition"] for f in case["flows"] for e in f["edges"] if e.get("condition")]
            conditions += [i["condition"] for s in case["stages"] for g in s["groups"] for i in g if i.get("condition")]
            candidates: list[tuple[str, object]] = []
            for condition in conditions:
                for name, value in _candidates(condition["tree"]):
                    if (name, value) not in candidates and name not in ("caseCreator", "currentStage", "previousStage", "nextStage", "stageJump"):
                        candidates.append((name, value))
                for name in _flags(condition["tree"]):
                    flags.setdefault(case["key"], {})[name] = True
            for flow in case["flows"]:
                for node in flow["nodes"]:
                    if node["type"] != "user_task":
                        continue
                    key = f"{flow['id']}/{node['id']}"
                    outcome = node.get("outcome_variable")
                    actions = [a["id"] for a in node.get("actions") or []] if outcome else [None]
                    answers = []
                    for action in actions or [None]:
                        base = {outcome: action} if outcome else {}
                        answers.append(base)
                        answers += [{**base, name: value} for name, value in candidates if name != outcome]
                    tasks[key] = answers
                    waits = sla_waits(node["sla"]) if node.get("sla") else []
                    if waits:
                        task_slas[key] = [event for event, _ in waits]
        write_json(self.root, "src/test/resources/test-answers.json", {"tasks": tasks, "ruleFlags": flags, "taskSlas": task_slas})
        self.java("", "TestAnswers", TEST_ANSWERS, test=True)

    def case_tests(self, template: str) -> str:
        """``template`` (with ``{method}`` and ``{type}``) once per case, and once more for cases with untranslated rules."""
        methods, out = Unique(), []
        for case in self.model["cases"]:
            has_flags = any(_flags(c["tree"]) for c in
                            [e["condition"] for f in case["flows"] for e in f["edges"] if e.get("condition")]
                            + [i["condition"] for s in case["stages"] for g in s["groups"] for i in g if i.get("condition")])
            for flags in (False, True)[: 2 if has_flags else 1]:
                method = methods(java_name(f"runs {case['key']} to the end" + (" with rule flags set" if flags else ""), capital=False))
                out.append(template.replace("{method}", method).replace("{type}", java_string(case["key"]))
                           .replace("{input}", f"TestAnswers.ruleFlags({java_string(case['key'])})" if flags else "Map.of()"))
        return "".join(out)

    # ------------------------------------------------------------------ build and documentation
    def pom(self, artifact: str, dependencies: list[tuple[str, str, str, str | None]], main_class: str, management: str = "") -> None:
        deps = "".join(
            f"    <dependency>\n      <groupId>{g}</groupId>\n      <artifactId>{a}</artifactId>\n      <version>{v}</version>\n"
            + (f"      <scope>{s}</scope>\n" if s else "") + "    </dependency>\n" for g, a, v, s in dependencies)
        write(self.root, "pom.xml", f"""<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>

  <groupId>{self.package}</groupId>
  <artifactId>{artifact}</artifactId>
  <version>1.0.0-SNAPSHOT</version>
  <name>{escape(self.app)} ({artifact})</name>

  <properties>
    <maven.compiler.release>{JAVA_RELEASE}</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    <exec.mainClass>{self.package}.{main_class}</exec.mainClass>
  </properties>
{management}
  <dependencies>
{deps}  </dependencies>

  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>{COMPILER_PLUGIN}</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>{SUREFIRE_PLUGIN}</version>
      </plugin>
      <plugin>
        <groupId>org.codehaus.mojo</groupId>
        <artifactId>exec-maven-plugin</artifactId>
        <version>{EXEC_PLUGIN}</version>
      </plugin>
    </plugins>
  </build>
</project>
""")

    def readme_behaviour(self) -> str:
        """The part of the README that holds for both targets."""
        cases = "\n".join(f"| `{c['key']}` | {_cell(c['name'])} | {len(c['stages'])} | {len(c['flows'])} |" for c in self.model["cases"])
        return f"""## Case types

| Case type | Pega name | Stages | Flows |
|---|---|---|---|
{cases or '| (none) | The export holds no case type | 0 | 0 |'}

## Where things are (under `src/main/java/{self.package.replace('.', '/')}`)

* `cases/` one class per case type: a method per stage and the stage router.
* `flows/` one class per Pega flow: a step-by-step state machine.
* `runtime/` the small interface the generated code runs on (`CaseRuntime`) and the shared behaviour.
* `services/` **what you implement**: `ServiceStubs`, `NotificationStubs` and, when present, `Connectors`.
* `data/` records for the Pega data classes.
* `src/main/resources/forms/` form-js JSON for every task (`index.json` maps form id to file); `dmn/` the decision tables.

## Behaviour

* Entering a stage sets `previousStage`, `currentStage`, `nextStage`, clears `stageJump` and sets the stage's entry status.
  A stage change sets `nextStage`; the remaining process groups of the stage are skipped. Processes of one group run in parallel,
  and a parallel sibling of a process that changes stage still runs to its end. A subprocess that changes stage also ends its caller.
* A task is assigned to a user (`assignee`) or a work queue (`candidateGroup`). "Current user" means whoever completed the previous
  task, or the case creator.
* The case status changes at stage entry, when a task with a status of its own is created, at explicit status steps and when a
  resolving stage ends.
* Completing a task merges the submitted values into the case variables. The routing variables (`caseCreator`, `currentStage`,
  `previousStage`, `nextStage`, `stageJump`) cannot be submitted. A task with several actions needs its action variable.
* Variables named `rule_...` stand for Pega rules that could not be translated: they are false until a form or service sets them.
* Optional (user-started) processes are generated as flow classes but nothing starts them.
* The tests under `src/test` run every case to its end with generated answers. See `MIGRATION.md` for what still needs a person.
"""


def _imports(code: str, wanted: list[tuple[str, str]]) -> str:
    """The import lines among ``wanted`` (``(text that needs it, name)``; an empty text always needs it), static ones first."""
    lines = [f"import {name};" for needle, name in wanted if needle in code]
    static = [line for line in lines if line.startswith("import static ")]
    others = [line for line in lines if line not in static]
    return "".join(f"{line}\n" for line in static) + ("\n" if static else "") + "".join(f"{line}\n" for line in others)


def _cell(text: object) -> str:
    return str(text or "").replace("|", "\\|").replace("\n", " ")


def _flags(tree) -> list[str]:
    if tree[0] in ("and", "or"):
        return [f for part in tree[1] for f in _flags(part)]
    if tree[0] == "not":
        return _flags(tree[1])
    return [tree[1]] if tree[0] == "flag" else []


def _candidates(tree) -> list[tuple[str, object]]:
    """Values worth submitting for each variable a condition reads: one on each side of the comparison."""
    out: list[tuple[str, object]] = []
    flags = set(_flags(tree))
    for name, literal in variables_of(tree):
        if name in flags or isinstance(literal, bool):
            values: list = [True, False]
        elif isinstance(literal, (int, float)):
            values = [literal, literal + 1, literal - 1]
        else:
            values = [literal, f"{literal or ''}x"]
        out += [(name, v) for v in values]
    return out


# ---------------------------------------------------------------------- the shared runtime sources
RUNTIME: dict[str, str] = {}

RUNTIME["CaseRuntime"] = """
import __PKG__.services.Services;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** What the generated case and flow code needs from whatever runs it. */
public interface CaseRuntime {

    /** The case variables. */
    Map<String, Object> variables();

    /** Creates a pending task and waits until it is completed; the submitted values are merged into the variables. */
    void userTask(UserTask task);

    /** The automated steps. */
    Services services();

    /** Runs the branches in parallel and returns when all of them have finished. */
    void parallel(List<Runnable> branches);

    /** Starts the timers of a service level; cancel them when the work completes. {@code null} starts nothing. */
    SlaTimer startSla(Sla sla, String subject);

    default Object get(String name) {
        return variables().get(name);
    }

    default void set(String name, Object value) {
        variables().put(name, value);
    }

    default void merge(Map<String, Object> changes) {
        if (changes != null) {
            variables().putAll(changes);
        }
    }

    default Map<String, Object> snapshot() {
        return new LinkedHashMap<>(variables());
    }

    default void setStatus(String status) {
        set("caseStatus", status);
    }

    /** Changes stage: a stage id, {@code PREVIOUS}, or {@code NEXT} for the current stage's successor. */
    default void jump(String target) {
        String next = "PREVIOUS".equals(target) ? Values.text(get("previousStage")) : target;
        if (!"NEXT".equals(target) && !next.isEmpty()) {
            set("nextStage", next);
        }
        set("stageJump", true);
    }

    /** Whether a step of the current stage has changed stage. */
    default boolean jumped() {
        return Boolean.TRUE.equals(get("stageJump"));
    }
}
"""

RUNTIME["BaseCaseRuntime"] = """
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.NoSuchElementException;
import java.util.Set;
import java.util.function.BooleanSupplier;

/**
 * The behaviour every runtime shares: variables, pending tasks and case state. Not thread safe by itself: the subclass makes sure
 * only one branch of a case runs at a time.
 */
public abstract class BaseCaseRuntime implements CaseRuntime {

    private static final Set<String> ENGINE_OWNED = Set.of("caseCreator", "currentStage", "previousStage", "nextStage", "stageJump");

    private static final class OpenTask {
        private final HumanTask task;
        private SlaTimer timer = SlaTimer.NONE;
        private boolean done;

        private OpenTask(HumanTask task) {
            this.task = task;
        }
    }

    private final Map<String, Object> variables = new LinkedHashMap<>();
    private final Map<String, OpenTask> openTasks = new LinkedHashMap<>();
    private CaseDefinition definition;
    private String caseId;
    private String currentOperator;
    private String error;
    private boolean completed;
    private int taskCount;

    /** Blocks the calling branch until the condition is true. */
    protected abstract void awaitUntil(BooleanSupplier condition);

    /** Runs a whole case; returns when it has ended. */
    public final void execute(String id, CaseDefinition caseDefinition, String creator, Map<String, Object> input) {
        caseId = id;
        definition = caseDefinition;
        variables.putAll(definition.defaults());
        merge(submittable(input));
        variables.put("caseCreator", Values.text(creator));
        definition.run(this);
        completed = true;
    }

    @Override
    public final Map<String, Object> variables() {
        return variables;
    }

    @Override
    public final void userTask(UserTask task) {
        if (task.status() != null && !task.status().isEmpty()) {
            setStatus(task.status());
        }
        OpenTask open = new OpenTask(assign("task-" + (++taskCount), task));
        openTasks.put(open.task.id(), open);
        open.timer = startSla(task.sla(), task.name());
        awaitUntil(() -> open.done);
    }

    private HumanTask assign(String id, UserTask task) {
        String creator = blankToNull(get("caseCreator"));
        String type = Values.text(task.assignmentType());
        String assignee = switch (type) {
            case "user" -> task.assignmentValue();
            case "case_creator" -> creator;
            case "current_user" -> currentOperator != null ? currentOperator : creator;
            case "property" -> blankToNull(get(task.assignmentValue()));
            default -> null;
        };
        String group = "work_queue".equals(type) ? task.assignmentValue() : null;
        String router = "custom_router".equals(type) ? task.assignmentValue() : null;
        return new HumanTask(id, task.flow(), task.node(), task.name(), task.form(), task.status(), assignee, group, router,
                task.outcomeVariable(), task.actions());
    }

    /** Throws {@link NoSuchElementException} or {@link IllegalArgumentException} when the completion cannot be accepted. */
    public final void checkCompletion(TaskCompletion completion) {
        OpenTask open = completion == null || completion.taskId() == null ? null : openTasks.get(completion.taskId());
        if (open == null) {
            throw new NoSuchElementException("No pending task " + (completion == null ? null : completion.taskId()));
        }
        String outcome = open.task.outcomeVariable();
        if (outcome != null) {
            List<String> allowed = open.task.actions().stream().map(TaskAction::id).toList();
            if (!(completion.variables().get(outcome) instanceof String chosen && allowed.contains(chosen))) {
                throw new IllegalArgumentException("Task '" + open.task.name() + "' needs " + outcome + " set to one of " + allowed);
            }
        }
    }

    /** Completes a pending task: stops its timers, merges the values and releases the waiting branch. */
    public final void acceptCompletion(TaskCompletion completion) {
        checkCompletion(completion);
        OpenTask open = openTasks.remove(completion.taskId());
        open.timer.cancel();
        merge(submittable(completion.variables()));
        if (blankToNull(completion.user()) != null) {
            currentOperator = completion.user();
        }
        open.done = true;
    }

    public final List<HumanTask> pendingTasks() {
        return openTasks.values().stream().map(open -> open.task).toList();
    }

    public final CaseState state() {
        String stage = Values.text(variables.get("currentStage"));
        String stageName = definition == null || stage.isEmpty() ? "" : definition.stage(stage).name();
        return new CaseState(caseId, definition == null ? null : definition.type(), Values.text(variables.get("caseStatus")), stage,
                stageName, Values.text(variables.get("previousStage")), completed, error, snapshot(), pendingTasks());
    }

    protected final void failed(String message) {
        error = message;
        openTasks.clear();
    }

    protected final SlaEvent slaEvent(Sla sla, SlaStep step, String subject) {
        return new SlaEvent(caseId, definition.type(), sla.name(), sla.scope(), subject, step.event());
    }

    private static Map<String, Object> submittable(Map<String, Object> values) {
        Map<String, Object> allowed = new LinkedHashMap<>();
        if (values != null) {
            allowed.putAll(values);
            allowed.keySet().removeIf(ENGINE_OWNED::contains);
        }
        return allowed;
    }

    private static String blankToNull(Object value) {
        String text = Values.text(value);
        return text.isBlank() ? null : text;
    }
}
"""

RUNTIME["CaseDefinition"] = """
import java.util.Map;

/** A case type: its stages and the router that moves a case between them. */
public abstract class CaseDefinition {

    /** One stage; {@code next} is a stage id or {@code END}. */
    public record Stage(String id, String name, String next, boolean terminal, String entryStatus, String resolutionStatus, Sla sla) {
    }

    public abstract String type();

    public abstract String name();

    /** The first stage's id, or {@code END}. */
    public abstract String initialStage();

    public abstract Stage stage(String id);

    /** The case variables and their values when a case starts. */
    public abstract Map<String, Object> defaults();

    /** The service level of the whole case, or {@code null}. */
    public Sla sla() {
        return null;
    }

    protected abstract void runStage(CaseRuntime rt, String id);

    /** The stage router. */
    public final void run(CaseRuntime rt) {
        SlaTimer caseTimer = rt.startSla(sla(), name());
        String id = initialStage();
        while (!"END".equals(id)) {
            Stage stage = stage(id);
            rt.set("previousStage", rt.get("currentStage"));
            rt.set("currentStage", stage.id());
            rt.set("nextStage", stage.next());
            rt.set("stageJump", false);
            if (stage.entryStatus() != null) {
                rt.setStatus(stage.entryStatus());
            }
            SlaTimer stageTimer = rt.startSla(stage.sla(), stage.name());
            runStage(rt, id);
            stageTimer.cancel();
            if (stage.terminal() && stage.resolutionStatus() != null) {
                rt.setStatus(stage.resolutionStatus());
            }
            id = Values.text(rt.get("nextStage"));
        }
        caseTimer.cancel();
    }
}
"""

RUNTIME["UserTask"] = """
import java.util.ArrayList;
import java.util.List;

/** The description of a human step, as a flow states it. */
public record UserTask(String flow, String node, String name, String form, String assignmentType, String assignmentValue, String status,
        String outcomeVariable, List<TaskAction> actions, Sla sla) {

    public static UserTask of(String flow, String node, String name, String form) {
        return new UserTask(flow, node, name, form, null, null, null, null, List.of(), null);
    }

    public UserTask assignedTo(String type, String value) {
        return new UserTask(flow, node, name, form, type, value, status, outcomeVariable, actions, sla);
    }

    public UserTask withStatus(String value) {
        return new UserTask(flow, node, name, form, assignmentType, assignmentValue, value, outcomeVariable, actions, sla);
    }

    public UserTask withOutcome(String variable) {
        return new UserTask(flow, node, name, form, assignmentType, assignmentValue, status, variable, actions, sla);
    }

    public UserTask withAction(String id, String label, String actionForm) {
        List<TaskAction> all = new ArrayList<>(actions);
        all.add(new TaskAction(id, label, actionForm));
        return new UserTask(flow, node, name, form, assignmentType, assignmentValue, status, outcomeVariable, all, sla);
    }

    public UserTask withSla(Sla value) {
        return new UserTask(flow, node, name, form, assignmentType, assignmentValue, status, outcomeVariable, actions, value);
    }
}
"""

RUNTIME["HumanTask"] = """
import java.util.List;

/** A pending task. {@code router} names a Pega custom router a person still has to replace. */
public record HumanTask(String id, String flow, String node, String name, String form, String status, String assignee,
        String candidateGroup, String router, String outcomeVariable, List<TaskAction> actions) {
}
"""

RUNTIME["TaskAction"] = """
/** One of the actions a task offers, with its form. */
public record TaskAction(String id, String label, String form) {
}
"""

RUNTIME["TaskCompletion"] = """
import java.util.LinkedHashMap;
import java.util.Map;

/** What a person submits to complete a task. */
public record TaskCompletion(String taskId, String user, Map<String, Object> variables) {

    public TaskCompletion {
        variables = variables == null ? new LinkedHashMap<>() : variables;
    }
}
"""

RUNTIME["CaseState"] = """
import java.util.List;
import java.util.Map;

/** A snapshot of a case. */
public record CaseState(String caseId, String caseType, String status, String currentStage, String stageName, String previousStage,
        boolean completed, String error, Map<String, Object> variables, List<HumanTask> pendingTasks) {
}
"""

RUNTIME["Sla"] = """
import java.util.List;

/** A service level: what to wait for, one step after the other. */
public record Sla(String name, String scope, List<SlaStep> steps) {

    public static Sla of(String name, String scope, SlaStep... steps) {
        return new Sla(name, scope, List.of(steps));
    }
}
"""

RUNTIME["SlaStep"] = """
/** {@code event} (goal, deadline or passed_deadline) is reached {@code after} (ISO-8601) the previous one. */
public record SlaStep(String event, String after) {
}
"""

RUNTIME["SlaEvent"] = """
/** A service level time that was reached while the work was still open. */
public record SlaEvent(String caseId, String caseType, String sla, String scope, String subject, String event) {
}
"""

RUNTIME["SlaTimer"] = """
/** Running timers that can be stopped. */
public interface SlaTimer {

    SlaTimer NONE = () -> {
    };

    void cancel();
}
"""

RUNTIME["Values"] = """
/** Reading case variables in conditions. */
public final class Values {

    private Values() {
    }

    /** The number value of {@code o}, or NaN, which makes every comparison false. */
    public static double num(Object o) {
        if (o instanceof Number n) {
            return n.doubleValue();
        }
        if (o instanceof String s) {
            try {
                return Double.parseDouble(s.trim());
            } catch (NumberFormatException e) {
                return Double.NaN;
            }
        }
        return Double.NaN;
    }

    public static String text(Object o) {
        return o == null ? "" : o.toString();
    }
}
"""

RUNTIME["Forms"] = """
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.NoSuchElementException;

/** The form JSON shipped as resources. */
public final class Forms {

    private Forms() {
    }

    public static String json(String formId) {
        try {
            String file = new ObjectMapper().readTree(read("forms/index.json")).path(formId).asText("");
            if (file.isEmpty()) {
                throw new NoSuchElementException("Unknown form " + formId);
            }
            return read("forms/" + file);
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    private static String read(String resource) throws IOException {
        try (InputStream in = Forms.class.getClassLoader().getResourceAsStream(resource)) {
            if (in == null) {
                throw new NoSuchElementException("Missing resource " + resource);
            }
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        }
    }
}
"""

TEST_ANSWERS = """
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import __PKG__.cases.CaseCatalog;
import __PKG__.runtime.CaseDefinition;
import __PKG__.runtime.CaseState;
import __PKG__.runtime.HumanTask;
import __PKG__.runtime.TaskCompletion;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** The values the tests submit ({@code test-answers.json}). A task that comes back is given the next of its answers. */
final class TestAnswers {

    static final int MAX_STEPS = 1000;

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final JsonNode ANSWERS = load();

    private final Map<String, Integer> visits = new HashMap<>();

    TaskCompletion complete(HumanTask task) {
        JsonNode choices = ANSWERS.path("tasks").path(task.flow() + "/" + task.node());
        int visit = visits.merge(task.flow() + "/" + task.node(), 1, Integer::sum) - 1;
        return new TaskCompletion(task.id(), "tester", map(choices.path(visit % Math.max(1, choices.size()))));
    }

    static Map<String, Object> ruleFlags(String caseType) {
        return map(ANSWERS.path("ruleFlags").path(caseType));
    }

    /** The service level events that must be reached if this case stays as it is for long enough, as {@code scope|subject|event}. */
    static List<String> expectedSlaEvents(CaseState state) {
        CaseDefinition definition = CaseCatalog.require(state.caseType());
        List<String> expected = new ArrayList<>();
        if (definition.sla() != null) {
            definition.sla().steps().forEach(s -> expected.add("case|" + definition.name() + "|" + s.event()));
        }
        if (!state.currentStage().isEmpty() && definition.stage(state.currentStage()).sla() != null) {
            var stage = definition.stage(state.currentStage());
            stage.sla().steps().forEach(s -> expected.add("stage|" + stage.name() + "|" + s.event()));
        }
        for (HumanTask task : state.pendingTasks()) {
            ANSWERS.path("taskSlas").path(task.flow() + "/" + task.node())
                    .forEach(event -> expected.add("assignment|" + task.name() + "|" + event.asText()));
        }
        return expected;
    }

    static void assertEnded(CaseState state) {
        assertTrue(state.completed(), () -> "Case did not end: " + state);
        assertNull(state.error());
        assertTrue(state.pendingTasks().isEmpty(), () -> "Tasks left open: " + state.pendingTasks());
        if (!state.currentStage().isEmpty()) {
            assertEquals("END", state.variables().get("nextStage"));
            CaseDefinition.Stage last = CaseCatalog.require(state.caseType()).stage(state.currentStage());
            if (last.terminal() && last.resolutionStatus() != null) {
                assertEquals(last.resolutionStatus(), state.status());
            }
        }
    }

    private static Map<String, Object> map(JsonNode node) {
        return node.isObject() ? JSON.convertValue(node, new TypeReference<LinkedHashMap<String, Object>>() {
        }) : new LinkedHashMap<>();
    }

    private static JsonNode load() {
        try (InputStream in = TestAnswers.class.getClassLoader().getResourceAsStream("test-answers.json")) {
            return JSON.readTree(in);
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }
}
"""
