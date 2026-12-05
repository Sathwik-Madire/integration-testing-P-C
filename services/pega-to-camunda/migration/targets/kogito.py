"""The Apache KIE Kogito target: a Quarkus project with one executable jBPM/Kogito BPMN process per case.

Each case process initialises its variables and then loops over a single stage router: every stage is an embedded subprocess, every flow
is inlined into its stage as an embedded subprocess, jumps set ``nextStage`` and ``stageJump`` and the router moves the case. Service
steps are script tasks that call a CDI bean stub, SLAs are non-interrupting boundary timers, assignments are Kogito user tasks.
"""

from __future__ import annotations

import hashlib
import json
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path

from ..bpmn_export import _layers
from ..conditions import to_java, variables_of
from .common import form_js, java_name, java_string, sla_waits, write, write_json

KOGITO_VERSION = "10.2.0"
QUARKUS_VERSION = "3.27.2"
JAVA_RELEASE = "17"

BPMN = "http://www.omg.org/spec/BPMN/20100524/MODEL"
BPMNDI = "http://www.omg.org/spec/BPMN/20100524/DI"
DC = "http://www.omg.org/spec/DD/20100524/DC"
DI = "http://www.omg.org/spec/DD/20100524/DI"
DROOLS = "http://www.jboss.org/drools"
XSI = "http://www.w3.org/2001/XMLSchema-instance"
DMN = "https://www.omg.org/spec/DMN/20191111/MODEL/"
JAVA_LANGUAGE = "http://www.java.com/java"
DMN_NAMESPACE = "urn:dmn"
NAME_LIMIT = 48  # file and class names taken from Pega names are cut to this, so builds fit under Windows' path limit

JAVA_TYPES = {"string": "java.lang.String", "number": "java.lang.Double", "boolean": "java.lang.Boolean", "list": "java.util.List"}
_CONVERTERS = {"string": "text", "number": "number", "boolean": "flag", "list": "list"}  # CaseSupport methods for task outputs
_JAVA_WORDS = frozenset("""abstract assert boolean break byte case catch char class const continue default do double else enum extends final
finally float for goto if implements import instanceof int interface long native new package private protected public return short static
strictfp super switch synchronized this throw throws transient try void volatile while true false null _""".split())
# Names Kogito's generated code or the engine already uses: user task parameters, codegen parameters and names visible in scripts.
_RESERVED = _JAVA_WORDS | frozenset("""TaskName NodeName NotStartedNotify NotStartedReassign NotCompletedNotify NotCompletedReassign
Description Comment ActorId GroupId Priority Skippable Content Locale ExcludedOwnerId BusinessAdministratorId BusinessAdministratorGroupId
UNIQUE_TASK_ID ProcessId PackageName kcontext nodeInstance processInstance processInstanceId parentProcessInstanceId java javax jakarta com
org io String Boolean Double Integer Object List Map System Math""".split())
_RECORD_FORBIDDEN = _JAVA_WORDS | frozenset("clone finalize getClass hashCode notify notifyAll toString wait".split())
SIZES = {"startEvent": (36, 36), "endEvent": (36, 36), "boundaryEvent": (36, 36), "exclusiveGateway": (50, 50), "parallelGateway": (50, 50)}
TASK_SIZE = (140, 80)


def _text(value: object) -> str:
    """Text safe for a BPMN name or literal: Kogito copies these into Java string literals without escaping, and reads ``#{`` as code."""
    out = re.sub(r"[\x00-\x1f\x7f]+", " ", str(value if value is not None else ""))
    return out.replace("\\", "/").replace('"', "'").replace("#{", "#(").strip()


def _comment(value: object) -> str:
    """One line for a Java ``//`` comment (a backslash could start a unicode escape, which Java reads even in comments)."""
    return re.sub(r"[\x00-\x1f\x7f\u2028\u2029]+", " ", str(value or "")).replace("\\", "/").strip()


def _short(name: str, limit: int = NAME_LIMIT) -> str:
    """``name``, or its start and a digest of all of it when it is longer than ``limit``."""
    return name if len(name) <= limit else f"{name[:limit - 9]}_{hashlib.sha1(name.encode()).hexdigest()[:8]}"


def _form_file(form_id: str) -> str:
    return f"src/main/resources/forms/{_short(form_id)}.form.json"


def _unique(base: str, used: set[str]) -> str:
    """``base``, numbered until no earlier name differs from it only by case (file systems and getters)."""
    name, i = base, 2
    while name.lower() in used:
        name, i = f"{base}{i}", i + 1
    used.add(name.lower())
    return name


# ---------------------------------------------------------------------------------------------------------------- variable names
def _referenced(case: dict) -> list[str]:
    """Variable names the case reads or writes somewhere (assignments, outcomes, conditions), declared or not."""
    names: list[str] = []
    for flow in case["flows"]:
        for node in flow["nodes"]:
            if node["type"] != "user_task":
                continue
            if node["assignment"]["type"] == "property" and node["assignment"]["value"]:
                names.append(node["assignment"]["value"])
            if node.get("outcome_variable"):
                names.append(node["outcome_variable"])
        names += [v for e in flow["edges"] if e["condition"] for v, _ in variables_of(e["condition"]["tree"])]
    for stage in case["stages"]:
        names += [v for g in stage["groups"] for i in g if i["condition"] for v, _ in variables_of(i["condition"]["tree"])]
    return names


def variable_renames(model: dict) -> dict[str, str]:
    """Model variable name -> the name used in the generated project (only differs for reserved or clashing names)."""
    names = [v["name"] for c in model["cases"] for v in c["variables"]]
    names += [n for c in model["cases"] for n in _referenced(c)]
    names += [f["key"] for form in model["forms"] for f in form["fields"]]
    renames: dict[str, str] = {}
    taken: dict[str, str] = {}  # getter suffix -> original name
    for name in dict.fromkeys(names):
        new, i = name, 2
        if name in _RESERVED or name[:1].upper() + name[1:] in ("Id", "Class"):
            new = f"{name}_value"
        while taken.get(new[:1].upper() + new[1:], name) != name or (new != name and new in names):
            new, i = f"{name}_{i}", i + 1
        taken[new[:1].upper() + new[1:]] = name
        renames[name] = new
    return renames


def _rename_tree(tree, renames: dict[str, str]):
    if tree[0] in ("and", "or"):
        return [tree[0], [_rename_tree(p, renames) for p in tree[1]]]
    if tree[0] == "not":
        return ["not", _rename_tree(tree[1], renames)]
    if tree[0] == "cmp":
        return ["cmp", tree[1], renames.get(tree[2], tree[2]), tree[3], tree[4]]
    if tree[0] == "flag":
        return ["flag", renames.get(tree[1], tree[1])]
    return tree


# ---------------------------------------------------------------------------------------------------------------- process graph
@dataclass
class _El:
    id: str
    tag: str
    name: str = ""
    script: str | None = None
    doc: str | None = None
    child: "_Graph | None" = None
    task: dict | None = None
    attached: str | None = None
    duration: str | None = None
    box: tuple[float, float, float, float] = (0, 0, 0, 0)


@dataclass
class _Edge:
    id: str
    source: str
    target: str
    condition: str | None = None
    default: bool = False
    doc: str | None = None


@dataclass
class _Graph:
    ids: "_Ids"
    nodes: dict[str, _El] = field(default_factory=dict)
    edges: list[_Edge] = field(default_factory=list)

    def add(self, tag: str, name: str = "", **extra) -> _El:
        el = _El(self.ids.next("n"), tag, _text(name), **extra)
        self.nodes[el.id] = el
        return el

    def link(self, source: _El, target: _El, condition: str | None = None, default: bool = False, doc: str | None = None) -> None:
        self.edges.append(_Edge(self.ids.next("f"), source.id, target.id, condition, default, doc))

    def out(self, node_id: str) -> list[_Edge]:
        return [e for e in self.edges if e.source == node_id]

    def into(self, node_id: str) -> list[_Edge]:
        return [e for e in self.edges if e.target == node_id]


class _Ids:
    """Element ids unique across all processes: Kogito finds a user task by its element id in the whole application."""

    def __init__(self, prefix: str):
        self.prefix, self.count = prefix, 0

    def next(self, kind: str) -> str:
        self.count += 1
        return f"{self.prefix}_{kind}{self.count}"


def _normalize(graph: _Graph) -> None:
    """Make the graph valid for the jBPM validator: no unreachable node, no one-way gateway, joins only through merge gateways."""
    seen: set[str] = set()
    queue = [n.id for n in graph.nodes.values() if n.tag == "startEvent"]
    while queue:
        node_id = queue.pop()
        if node_id in seen:
            continue
        seen.add(node_id)
        queue += [e.target for e in graph.out(node_id)] + [n.id for n in graph.nodes.values() if n.attached == node_id]
    graph.nodes = {k: v for k, v in graph.nodes.items() if k in seen}
    graph.edges = [e for e in graph.edges if e.source in seen and e.target in seen]

    changed = True
    while changed:
        changed = False
        for el in list(graph.nodes.values()):
            outs, ins = graph.out(el.id), graph.into(el.id)
            if el.tag == "exclusiveGateway" and len(outs) == 1 and len(ins) == 1 and outs[0].target != el.id:
                ins[0].target = outs[0].target
                graph.edges.remove(outs[0])
                del graph.nodes[el.id]
                changed = True

    for el in list(graph.nodes.values()):
        ins, outs = graph.into(el.id), graph.out(el.id)
        is_merge = el.tag in ("exclusiveGateway", "parallelGateway") and len(outs) == 1
        if len(ins) > 1 and not is_merge:
            merge = graph.add("exclusiveGateway")
            for edge in ins:
                edge.target = merge.id
            graph.link(merge, el)
    for el in graph.nodes.values():
        if el.child:
            _normalize(el.child)


class _CaseProcess:
    """One case turned into a nested process graph."""

    def __init__(self, model: dict, number: int, package: str, renames: dict[str, str], services: dict[str, str], class_name: str):
        case = model["cases"][number]
        self.model, self.case, self.package, self.renames, self.services = model, case, package, renames, services
        self.class_name = class_name
        self.ids = _Ids(f"c{number + 1}")
        self.flows = {f["id"]: f for f in case["flows"]}
        self.forms = {f["id"]: f for f in model["forms"]}
        self.variables: dict[str, dict] = {}
        for v in case["variables"]:
            self.variables[renames[v["name"]]] = {**v, "name": renames[v["name"]]}
        for name in _referenced(case) + [f["key"] for form in self._case_forms() for f in form["fields"]]:
            new = renames.get(name, name)
            self.variables.setdefault(new, {"name": new, "type": "string", "label": name, "default": ""})
        tasks = [n for f in case["flows"] for n in f["nodes"] if n["type"] == "user_task"]
        self.current_user = None
        if any(t["assignment"]["type"] == "current_user" for t in tasks):
            self.current_user = "currentUser"
            while self.current_user in self.variables:
                self.current_user += "_engine"
            self.variables[self.current_user] = {"name": self.current_user, "type": "string", "label": "Current user", "default": ""}
        self.task_names: set[str] = set()
        self.tasks: dict[str, dict] = {}  # TaskName -> {"inputs", "outputs", "node"}

    def _case_forms(self) -> list[dict]:
        wanted = [i for f in self.case["flows"] for n in f["nodes"] if n["type"] == "user_task"
                  for i in [n["form"], *(a["form"] for a in n["actions"])]]
        return [self.forms[i] for i in dict.fromkeys(wanted) if i in self.forms]

    # ------------------------------------------------------------------ small pieces
    def condition(self, condition: dict) -> str:
        code = to_java(_rename_tree(condition["tree"], self.renames), read='kcontext.getVariable("%s")')
        return "return " + code.replace("num(kcontext.getVariable(", f"{self.package}.CaseSupport.num(kcontext.getVariable(") + ";"

    @staticmethod
    def set_variable(name: str, value: str) -> str:
        return f'kcontext.setVariable("{name}", {value});'

    def bean_call(self, class_name: str, call: str) -> str:
        return f"io.quarkus.arc.Arc.container().instance({class_name}.class).get().{call};"

    def timers(self, graph: _Graph, host: _El, sla: dict | None, scope: str) -> None:
        """Non-interrupting boundary timers: they run beside the work and are cancelled when it completes."""
        elapsed = 0
        for event, wait in sla_waits(sla) if sla else []:
            elapsed += int(wait[2:-1])
            label = f"{sla['name']}: {event.replace('_', ' ')}"
            timer = graph.add("boundaryEvent", label, attached=host.id, duration=f"PT{elapsed}S")
            call = f"reached(kcontext, {java_string(scope)}, {java_string(sla['name'])}, {java_string(event)})"
            handle = graph.add("scriptTask", f"SLA {label}", script=self.bean_call(f"{self.package}.SlaHandler", call))
            graph.link(timer, handle)
            graph.link(handle, graph.add("endEvent", "SLA handled"))

    # ------------------------------------------------------------------ flows
    def flow(self, flow: dict, stack: tuple[str, ...]) -> tuple[_Graph, bool]:
        """The flow as a graph, and whether it can jump to another stage."""
        graph = _Graph(self.ids)
        first: dict[str, _El] = {}
        leaves: dict[str, _El] = {}  # element the node's outgoing edges leave from
        guards: list[tuple[_El, str]] = []
        can_jump = False
        for node in flow["nodes"]:
            kind, name = node["type"], node["name"]
            if kind in ("start", "end"):
                el = graph.add(f"{kind}Event", name)
            elif kind == "user_task":
                el = self.user_task(graph, node)
                if node.get("status"):
                    # a script task, not an onEntry script: Kogito does not escape onEntry source when it copies it into Java
                    status = graph.add("scriptTask", f"Status: {node['status']}",
                                       script=self.set_variable("caseStatus", java_string(node["status"])))
                    graph.link(status, el)
                    leaves[node["id"]], el = el, status
            elif kind == "service_task":
                el = graph.add("scriptTask", name, script=self.bean_call(self.services[node["job_type"]], "execute(kcontext)"),
                               doc=f"Pega: {node.get('pega_name')} (job type {node['job_type']})")
            elif kind == "gateway":
                el = graph.add("exclusiveGateway", name)
            elif kind == "jump":
                can_jump = True
                target = node["target"]
                lines = [self.set_variable("stageJump", "Boolean.TRUE")]
                if target == "PREVIOUS":
                    lines.insert(0, self.set_variable("nextStage", 'kcontext.getVariable("previousStage")'))
                elif target != "NEXT":
                    lines.insert(0, self.set_variable("nextStage", java_string(target)))
                el = graph.add("scriptTask", name, script="\n".join(lines), doc=f"Jump to stage: {target}")
            elif kind == "set_status":
                el = graph.add("scriptTask", name, script=self.set_variable("caseStatus", java_string(node["status"])))
            elif kind == "subflow" and node.get("flow") in self.flows and node["flow"] not in (*stack, flow["id"]):
                child, child_jumps = self.flow(self.flows[node["flow"]], (*stack, flow["id"]))
                el = graph.add("subProcess", name, child=child)
                if child_jumps:
                    can_jump = True
                    guard = graph.add("exclusiveGateway", "Jumped?")
                    graph.link(el, guard)
                    guards.append((guard, node["id"]))
                    leaves[node["id"]] = guard
            elif kind == "subflow":
                el = graph.add("scriptTask", name, script="// The called flow is recursive or missing: implement this step.",
                               doc=f"Subflow {node.get('flow')} was not inlined.")
            else:
                raise ValueError(f"Unknown node type {kind!r} in flow {flow['id']}")
            first[node["id"]] = el
            leaves.setdefault(node["id"], el)
        end = next(first[n["id"]] for n in flow["nodes"] if n["type"] == "end")
        for guard, _ in guards:
            graph.link(guard, end, 'return Boolean.TRUE.equals(kcontext.getVariable("stageJump"));')
        guarded = {node_id for _, node_id in guards}
        for edge in flow["edges"]:
            source = leaves[edge["from"]]
            gateway = source.tag == "exclusiveGateway"
            condition = edge["condition"]
            default = bool(edge["default"]) or edge["from"] in guarded
            graph.link(source, first[edge["to"]], self.condition(condition) if gateway and condition and not default else None,
                       gateway and default, condition["source"] if condition else None)
        for el in list(graph.nodes.values()):
            if el.tag != "endEvent" and not el.attached and not graph.out(el.id):
                graph.link(el, end)
        return graph, can_jump

    def user_task(self, graph: _Graph, node: dict) -> _El:
        forms = [self.forms[i] for i in dict.fromkeys([node["form"], *(a["form"] for a in node["actions"])]) if i in self.forms]
        inputs: dict[str, None] = {}
        outputs: dict[str, None] = {}
        for form in forms:
            for item in form["fields"]:
                if item["type"] == "static":
                    continue
                name = self.renames[item["key"]]
                inputs[name] = None
                if not item["readonly"]:
                    outputs[name] = None
        if node.get("outcome_variable"):
            outcome = self.renames[node["outcome_variable"]]
            inputs[outcome] = outputs[outcome] = None
        assignment = node["assignment"]
        kind, value = assignment["type"], assignment["value"]
        owner: dict[str, str] = {}
        if kind == "work_queue" and value:
            owner["GroupId"] = _text(value).replace(",", " ")
        elif kind == "user" and value:
            owner["ActorId"] = _text(value).replace(",", " ")
        elif kind == "case_creator":
            owner["ActorId"] = "#{caseCreator}"
        elif kind == "current_user":
            owner["ActorId"] = f"#{{{self.current_user}}}"
        elif kind == "property" and value:
            owner["ActorId"] = f"#{{{self.renames[value]}}}"
        else:
            owner["GroupId"] = "unrouted"
        base = java_name(node["name"])[:40]
        task_name, i = base, 2
        # unique per case (Kogito names classes after it) and never a variable's name (the engine would pass that variable's value)
        while task_name.lower() in self.task_names or task_name in self.variables:
            task_name, i = f"{base}{i}", i + 1
        self.task_names.add(task_name.lower())
        el = graph.add("userTask", node["name"], doc=f"Assignment: {kind} {value or ''}".strip())
        el.id = el_id = f"{self.ids.prefix}_task{len(self.tasks) + 1}"
        graph.nodes = {(el_id if v is el else k): v for k, v in graph.nodes.items()}
        el.task = {"name": task_name, "owner": owner, "inputs": list(inputs), "outputs": list(outputs)}
        self.tasks[task_name] = {**el.task, "node": node, "forms": forms}
        self.timers(graph, el, node.get("sla"), "assignment")
        return el

    # ------------------------------------------------------------------ stages and case
    def stage(self, stage: dict) -> _Graph:
        graph = _Graph(self.ids)
        start = graph.add("startEvent", "Stage starts")
        lines = [self.set_variable("previousStage", 'kcontext.getVariable("currentStage")'),
                 self.set_variable("currentStage", java_string(stage["id"])),
                 self.set_variable("nextStage", java_string(stage["next"])),
                 self.set_variable("stageJump", "Boolean.FALSE")]
        if stage.get("entry_status"):
            lines.append(self.set_variable("caseStatus", java_string(stage["entry_status"])))
        enter = graph.add("scriptTask", f"Enter {stage['name']}", script="\n".join(lines))
        graph.link(start, enter)
        resolved = stage["terminal"] and stage.get("resolution_status")
        leave = graph.add("scriptTask", f"Leave {stage['name']}",
                          script=self.set_variable("caseStatus", java_string(stage["resolution_status"]))) if resolved else None
        end = graph.add("endEvent", "Stage ends")
        if leave:
            graph.link(leave, end)
        exit_el = leave or end
        previous, previous_default = enter, False
        for index, group in enumerate(stage["groups"]):
            parallel = len(group) > 1
            head = graph.add("parallelGateway", "Fork") if parallel else None
            tail = graph.add("parallelGateway", "Join") if parallel else None
            if head:
                graph.link(previous, head, default=previous_default)
                previous_default = False
            jumps = False
            for item in group:
                child, child_jumps = self.flow(self.flows[item["flow"]], ())
                jumps = jumps or child_jumps
                sub = graph.add("subProcess", item.get("label") or self.flows[item["flow"]]["name"], child=child)
                source = head or previous
                source_default = False if head else previous_default
                if item["condition"]:
                    split = graph.add("exclusiveGateway", f"{item['condition']['source']}?")
                    merge = graph.add("exclusiveGateway")
                    graph.link(source, split, default=source_default)
                    graph.link(split, sub, self.condition(item["condition"]), doc=item["condition"]["source"])
                    graph.link(split, merge, default=True)
                    graph.link(sub, merge)
                    out = merge
                else:
                    graph.link(source, sub, default=source_default)
                    out = sub
                if tail:
                    graph.link(out, tail)
            previous, previous_default = tail or out, False
            if jumps and index < len(stage["groups"]) - 1:
                check = graph.add("exclusiveGateway", "Jumped?")
                graph.link(previous, check)
                graph.link(check, exit_el, 'return Boolean.TRUE.equals(kcontext.getVariable("stageJump"));')
                previous, previous_default = check, True
        graph.link(previous, exit_el, default=previous_default)
        return graph

    def _router(self, graph: _Graph, entry: _El, finish: _El) -> None:
        router = graph.add("exclusiveGateway", "Stage router")
        graph.link(entry, router)
        for stage in self.case["stages"]:
            sub = graph.add("subProcess", stage["name"], child=self.stage(stage), doc=f"{stage['kind']} stage {stage['id']}")
            self.timers(graph, sub, stage.get("sla"), "stage")
            graph.link(router, sub, f'return {java_string(stage["id"])}.equals(kcontext.getVariable("nextStage"));', doc=stage["id"])
            graph.link(sub, router)
        graph.link(router, finish, default=True, doc="END")

    def build(self) -> _Graph:
        graph = _Graph(self.ids)
        start = graph.add("startEvent", "Case created")
        init = graph.add("scriptTask", "Initialise case", script=f"{self.package}.cases.{self.class_name}.initialise(kcontext);")
        end = graph.add("endEvent", "Case ends")
        graph.link(start, init)
        sla = self.case.get("sla")
        if sla and sla_waits(sla):
            inner = _Graph(self.ids)
            self._router(inner, inner.add("startEvent", "Lifecycle starts"), inner.add("endEvent", "Lifecycle ends"))
            lifecycle = graph.add("subProcess", "Case lifecycle", child=inner)
            self.timers(graph, lifecycle, sla, "case")
            graph.link(init, lifecycle)
            graph.link(lifecycle, end)
        else:
            self._router(graph, init, end)
        _normalize(graph)
        return graph

    def initialiser(self) -> str:
        lines = []
        for v in self.variables.values():
            kind, default = v["type"], v.get("default")
            value = ("Boolean.TRUE" if default else "Boolean.FALSE") if kind == "boolean" else f"Double.valueOf({float(default or 0)})" \
                if kind == "number" else "new java.util.ArrayList<>()" if kind == "list" else java_string(default or "")
            lines.append(f'        CaseSupport.defaultValue(kcontext, "{v["name"]}", {value});')
        creator = ['        CaseSupport.defaultText(kcontext, "caseCreator", System.getenv().getOrDefault("DEFAULT_CASE_CREATOR", "unassigned"));']
        if self.current_user:
            creator.append(f'        CaseSupport.defaultText(kcontext, "{self.current_user}", (String) kcontext.getVariable("caseCreator"));')
        initial = [("currentStage", '""'), ("previousStage", '""'), ("nextStage", java_string(self.case["initial_stage"])),
                   ("stageJump", "Boolean.FALSE")]
        lines += creator + [f"        {self.set_variable(n, v)}" for n, v in initial]
        return _java(f"{self.package}.cases", [f"{self.package}.CaseSupport", "org.kie.kogito.internal.process.runtime.KogitoProcessContext"], f"""
/** Start values of the case {_comment(self.case['name']).replace('*/', '* /')}: variables the caller did not give get their defaults. */
public final class {self.class_name} {{

    private {self.class_name}() {{
    }}

    public static void initialise(KogitoProcessContext kcontext) {{
{chr(10).join(lines)}
    }}
}}
""")


# ---------------------------------------------------------------------------------------------------------------- BPMN XML
def _layout(graph: _Graph) -> tuple[float, float]:
    """Place the graph's elements from (0, 0) in columns along the sequence flows; returns the width and height used."""
    sizes: dict[str, tuple[float, float]] = {}
    for el in graph.nodes.values():
        if el.child:
            width, height = _layout(el.child)
            sizes[el.id] = (width + 60, height + 80)
        else:
            sizes[el.id] = SIZES.get(el.tag, TASK_SIZE)
    main = [el.id for el in graph.nodes.values() if not el.attached]
    host = {el.id: el.attached or el.id for el in graph.nodes.values()}
    pairs = [(host[e.source], e.target) for e in graph.edges]
    layer = _layers(main, pairs, [el.id for el in graph.nodes.values() if el.tag == "startEvent"])
    x = total_height = 0.0
    for column in sorted(set(layer.values())):
        ids = [i for i in main if layer[i] == column]
        width = max(sizes[i][0] for i in ids)
        y = 0.0
        for node_id in ids:
            w, h = sizes[node_id]
            # small shapes are centred on the first task row so straight flows stay straight
            graph.nodes[node_id].box = (x + (width - w) / 2, y + max(0.0, (TASK_SIZE[1] - h) / 2), w, h)
            y += max(h, TASK_SIZE[1]) + 70
        x += width + 70
        total_height = max(total_height, y - 70)
    attached: dict[str, int] = {}
    for el in graph.nodes.values():
        if el.attached:
            hx, hy, hw, hh = graph.nodes[el.attached].box
            n = attached.get(el.attached, 0)
            attached[el.attached] = n + 1
            el.box = (hx + 10 + n * 44, hy + hh - 18, 36, 36)
            total_height = max(total_height, hy + hh + 18)
    return x - 70, total_height


def _sub(parent: ET.Element, tag: str, attrs: dict | None = None, text: str | None = None, ns: str = BPMN) -> ET.Element:
    element = ET.SubElement(parent, f"{{{ns}}}{tag}", attrs or {})
    element.text = text
    return element


def _item(kind: str) -> str:
    return f"_item_{kind}"


def _user_task_xml(element: ET.Element, el: _El, process: _CaseProcess) -> None:
    task = el.task
    literals = {"TaskName": task["name"], "Skippable": "false", **task["owner"]}
    outputs = {name: name for name in task["outputs"]}
    if process.current_user:
        outputs["ActorId"] = process.current_user  # remembers who completed the task
    spec = _sub(element, "ioSpecification")
    in_ids = {name: f"{el.id}_in_{name}" for name in [*literals, *task["inputs"]]}
    out_ids = {name: f"{el.id}_out_{name}" for name in outputs}
    for ids, tag, targets in ((in_ids, "dataInput", {}), (out_ids, "dataOutput", outputs)):
        for name, data_id in ids.items():
            variable = targets.get(name, name)
            kind = "string" if name in literals or name == "ActorId" else process.variables[variable]["type"]
            if tag == "dataOutput" and name != "ActorId":
                kind = "object"  # a client may send any JSON type; the transformation below converts it
            _sub(spec, tag, {"id": data_id, "name": name, f"{{{DROOLS}}}dtype": JAVA_TYPES.get(kind, "java.lang.Object"),
                             "itemSubjectRef": _item(kind)})
    for tag, ref, ids in (("inputSet", "dataInputRefs", in_ids), ("outputSet", "dataOutputRefs", out_ids)):
        group = _sub(spec, tag)
        for data_id in ids.values():
            _sub(group, ref, text=data_id)
    for name, data_id in in_ids.items():
        association = _sub(element, "dataInputAssociation")
        if name in literals:
            _sub(association, "targetRef", text=data_id)
            assignment = _sub(association, "assignment")
            formal = {f"{{{XSI}}}type": "bpmn2:tFormalExpression"}
            _sub(assignment, "from", formal, literals[name])
            _sub(assignment, "to", formal, data_id)
        else:
            _sub(association, "sourceRef", text=name)
            _sub(association, "targetRef", text=data_id)
    for name, data_id in out_ids.items():
        association = _sub(element, "dataOutputAssociation")
        _sub(association, "sourceRef", text=data_id)
        _sub(association, "targetRef", text=outputs[name])
        if name != "ActorId":  # an output left out of the completion keeps the case's value instead of clearing it
            convert = _CONVERTERS[process.variables[outputs[name]]["type"]]
            _sub(association, "transformation", {"language": JAVA_LANGUAGE},
                 f"return {process.package}.CaseSupport.{convert}({name});")


def _emit(parent: ET.Element, graph: _Graph, process: _CaseProcess) -> None:
    for el in graph.nodes.values():
        attrs = {"id": el.id}
        if el.name:
            attrs["name"] = el.name
        ins, outs = graph.into(el.id), graph.out(el.id)
        if el.tag.endswith("Gateway"):
            attrs["gatewayDirection"] = "Diverging" if len(outs) > 1 else "Converging"
            default = next((e.id for e in outs if e.default), None)
            if default and len(outs) > 1 and el.tag == "exclusiveGateway":
                attrs["default"] = default
        if el.tag == "scriptTask":
            attrs["scriptFormat"] = JAVA_LANGUAGE
        if el.tag == "boundaryEvent":
            attrs.update(attachedToRef=el.attached, cancelActivity="false")
        element = _sub(parent, el.tag, attrs)
        if el.doc:
            _sub(element, "documentation", text=_text(el.doc))
        for edge in ins:
            _sub(element, "incoming", text=edge.id)
        for edge in outs:
            _sub(element, "outgoing", text=edge.id)
        if el.tag == "scriptTask":
            _sub(element, "script", text=el.script)
        elif el.tag == "userTask":
            _user_task_xml(element, el, process)
        elif el.tag == "boundaryEvent":
            timer = _sub(element, "timerEventDefinition", {"id": f"{el.id}_timer"})
            _sub(timer, "timeDuration", {f"{{{XSI}}}type": "bpmn2:tFormalExpression"}, el.duration)
        elif el.child:
            _emit(element, el.child, process)
    priorities: dict[str, int] = {}
    for edge in graph.edges:
        source = graph.nodes[edge.source]
        attrs = {"id": edge.id, "sourceRef": edge.source, "targetRef": edge.target}
        conditional = source.tag == "exclusiveGateway" and len(graph.out(source.id)) > 1 and edge.condition and not edge.default
        if conditional:  # the first true condition in the Pega order wins
            priorities[source.id] = priorities.get(source.id, 0) + 1
            attrs[f"{{{DROOLS}}}priority"] = str(priorities[source.id])
        flow = _sub(parent, "sequenceFlow", attrs)
        if edge.doc:
            _sub(flow, "documentation", text=_text(edge.doc))
        if conditional:
            _sub(flow, "conditionExpression", {f"{{{XSI}}}type": "bpmn2:tFormalExpression", "language": JAVA_LANGUAGE}, edge.condition)


def _diagram(plane: ET.Element, graph: _Graph, dx: float, dy: float) -> None:
    boxes = {el.id: (el.box[0] + dx, el.box[1] + dy, el.box[2], el.box[3]) for el in graph.nodes.values()}
    for el in graph.nodes.values():
        x, y, w, h = boxes[el.id]
        attrs = {"id": f"{el.id}_di", "bpmnElement": el.id}
        if el.child:
            attrs["isExpanded"] = "true"
        shape = _sub(plane, "BPMNShape", attrs, ns=BPMNDI)
        _sub(shape, "Bounds", {"x": f"{x:.0f}", "y": f"{y:.0f}", "width": f"{w:.0f}", "height": f"{h:.0f}"}, ns=DC)
        if el.child:
            _diagram(plane, el.child, x + 30, y + 40)
    for edge in graph.edges:
        sx, sy, sw, sh = boxes[edge.source]
        tx, ty, tw, th = boxes[edge.target]
        if graph.nodes[edge.source].attached:
            points = [(sx + sw / 2, sy + sh), (sx + sw / 2, ty + th / 2), (tx, ty + th / 2)]
        elif tx > sx + sw:
            points = [(sx + sw, sy + sh / 2), (tx - 35, sy + sh / 2), (tx - 35, ty + th / 2), (tx, ty + th / 2)]
        else:  # back to an earlier column: pass below both shapes
            low = max(sy + sh, ty + th) + 30
            points = [(sx + sw / 2, sy + sh), (sx + sw / 2, low), (tx + tw / 2, low), (tx + tw / 2, ty + th)]
        shape = _sub(plane, "BPMNEdge", {"id": f"{edge.id}_di", "bpmnElement": edge.id}, ns=BPMNDI)
        for x, y in points:
            _sub(shape, "waypoint", {"x": f"{x:.0f}", "y": f"{y:.0f}"}, ns=DI)


def _bpmn(process: _CaseProcess, graph: _Graph) -> str:
    for prefix, uri in (("bpmn2", BPMN), ("bpmndi", BPMNDI), ("dc", DC), ("di", DI), ("drools", DROOLS), ("xsi", XSI)):
        ET.register_namespace(prefix, uri)
    case = process.case
    pid = case["process_id"]
    definitions = ET.Element(f"{{{BPMN}}}definitions", {"id": f"{pid}_definitions", "targetNamespace": "http://www.omg.org/bpmn20"})
    for kind, java_type in {**JAVA_TYPES, "object": "java.lang.Object"}.items():
        _sub(definitions, "itemDefinition", {"id": _item(kind), "structureRef": java_type})
    root = _sub(definitions, "process", {"id": pid, "name": _text(case["name"]), "isExecutable": "true",
                                          f"{{{DROOLS}}}packageName": process.package, f"{{{DROOLS}}}version": "1.0"})
    for v in process.variables.values():
        _sub(root, "property", {"id": v["name"], "name": v["name"], "itemSubjectRef": _item(v["type"])})
    _emit(root, graph, process)
    _layout(graph)
    diagram = _sub(definitions, "BPMNDiagram", {"id": f"{pid}_diagram"}, ns=BPMNDI)
    _diagram(_sub(diagram, "BPMNPlane", {"id": f"{pid}_plane", "bpmnElement": pid}, ns=BPMNDI), graph, 80, 60)
    ET.indent(definitions)
    xml = ET.tostring(definitions, encoding="unicode")
    if "xmlns:xsi=" not in xml:  # xsi:type values are text to ElementTree
        xml = xml.replace("<bpmn2:definitions ", f'<bpmn2:definitions xmlns:xsi="{XSI}" ', 1)
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + xml + "\n"


# ---------------------------------------------------------------------------------------------------------------- DMN
_FEEL_LITERAL = r'(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false)'
_UNARY = rf"(?:(?:<=|>=|<|>)?\s*{_FEEL_LITERAL}|not\({_FEEL_LITERAL}\))"
_FEEL_WORDS = frozenset("and or not true false null if then else for in return some every satisfies instance of function date time".split())


def _model_name(decision: dict) -> str:
    return _short(decision["id"], 32)  # Kogito builds folder and class names from the DMN namespace and model name


def runnable_dmn(decision: dict) -> str | None:
    """The decision ready for Kogito (inputs declared, unique model name), or ``None`` when any cell could break the build."""
    if "TODO" in decision["dmn"] or decision.get("review"):  # review: the converter flagged the rule (a call to another rule, an untranslated cell)
        return None
    root = ET.fromstring(decision["dmn"].encode("utf-8"))
    q = lambda tag: f"{{{DMN}}}{tag}"  # noqa: E731
    found = root.findall(q("decision"))
    table = found[0].find(q("decisionTable")) if len(found) == 1 else None
    if table is None:
        return None
    node = found[0]
    text = lambda el: (el.findtext(q("text")) or "").strip()  # noqa: E731
    inputs: dict[str, str] = {}
    for column in table.findall(q("input")):
        expression = column.find(q("inputExpression"))
        name = text(expression)
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) or name in _FEEL_WORDS or name == node.get("name"):
            return None
        inputs.setdefault(name, expression.get("typeRef") or "Any")
    for rule in table.findall(q("rule")):
        if any(not re.fullmatch(rf"-|{_UNARY}(?:\s*,\s*{_UNARY})*", text(c) or "-") for c in rule.findall(q("inputEntry"))):  # empty = matches anything
            return None
        if any(not re.fullmatch(_FEEL_LITERAL, text(c)) for c in rule.findall(q("outputEntry"))):
            return None
    identifier = _model_name(decision)
    root.set("name", identifier)
    root.set("namespace", DMN_NAMESPACE)
    position = 1 if node.find(q("description")) is not None else 0
    variable = ET.Element(q("variable"), {"id": f"{identifier}_variable", "name": node.get("name")})
    variable.set("typeRef", table.find(q("output")).get("typeRef") or "Any")
    if table.get("hitPolicy") == "COLLECT":
        variable.set("typeRef", "Any")
    node.insert(position, variable)
    declared = {d.get("name") for d in root.findall(q("inputData"))}  # the converter already declares the inputs it found
    for i, (name, kind) in enumerate(inputs.items(), 1):
        if name in declared:
            continue
        data_id = f"{identifier}_input{i}"
        requirement = ET.Element(q("informationRequirement"), {"id": f"{data_id}_requirement"})
        ET.SubElement(requirement, q("requiredInput"), {"href": f"#{data_id}"})
        node.insert(position + i, requirement)
        data = ET.SubElement(root, q("inputData"), {"id": data_id, "name": name})
        ET.SubElement(data, q("variable"), {"id": f"{data_id}_variable", "name": name, "typeRef": kind})
    ET.register_namespace("", DMN)
    ET.indent(root)
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(root, encoding="unicode") + "\n"


# ---------------------------------------------------------------------------------------------------------------- Java sources
def _java(package: str, imports: list[str], body: str) -> str:
    head = f"package {package};\n\n" + "".join(f"import {i};\n" for i in sorted(imports))
    return head + body


def _support(package: str) -> str:
    return _java(package, ["org.kie.kogito.internal.process.runtime.KogitoProcessContext"], """
/** What the generated processes need from Java. */
public final class CaseSupport {

    private CaseSupport() {
    }

    /** The number in {@code value}, or NaN (every comparison with it is false). */
    public static double num(Object value) {
        if (value instanceof Number number) {
            return number.doubleValue();
        }
        try {
            return value == null ? Double.NaN : Double.parseDouble(value.toString().trim());
        } catch (NumberFormatException e) {
            return Double.NaN;
        }
    }

    // Task outputs as the case variable's type. null means "not given": the variable keeps its value.

    public static String text(Object value) {
        return value == null ? null : value.toString();
    }

    public static Double number(Object value) {
        if (value == null || value.toString().isBlank()) {
            return null;
        }
        return value instanceof Number given ? given.doubleValue() : Double.valueOf(value.toString().trim());
    }

    public static Boolean flag(Object value) {
        return value == null ? null : Boolean.valueOf(value.toString());
    }

    public static java.util.List<?> list(Object value) {
        return value == null ? null : value instanceof java.util.List<?> items ? items : java.util.List.of(value);
    }

    public static void defaultValue(KogitoProcessContext kcontext, String name, Object value) {
        if (kcontext.getVariable(name) == null) {
            kcontext.setVariable(name, value);
        }
    }

    public static void defaultText(KogitoProcessContext kcontext, String name, String value) {
        Object current = kcontext.getVariable(name);
        if (current == null || current.toString().isBlank()) {
            kcontext.setVariable(name, value);
        }
    }
}
""")


_BEAN_IMPORTS = ["io.quarkus.arc.Unremovable", "jakarta.enterprise.context.ApplicationScoped", "org.jboss.logging.Logger"]
_CONTEXT = "org.kie.kogito.internal.process.runtime.KogitoProcessContext"


def _bean(package: str, class_name: str, comments: list[str], method: str, imports: list[str]) -> str:
    notes = "".join(f"// {_comment(line)}\n" for line in comments)
    return _java(package, [*_BEAN_IMPORTS, *imports], f"""
{notes}@ApplicationScoped
@Unremovable
public class {class_name} {{

    private static final Logger LOG = Logger.getLogger({class_name}.class);

{method}
}}
""")


def _service_class(package: str, class_name: str, service: dict) -> str:
    todo = [f"TODO: {line}" for line in service["todo"]] or ["TODO: the export holds no steps for this rule."]
    method = f"""    public void execute(KogitoProcessContext context) {{
        LOG.infof("[stub] %s for case %s", {java_string(service['job_type'])}, context.getProcessInstance().getStringId());
    }}"""
    return _bean(package, class_name, [f"Stub for the Pega {service['kind']} rule {service['pega_name']} (job type {service['job_type']}).",
                                       "Reimplement:", *todo], method, [_CONTEXT])


def _sla_handler(package: str) -> str:
    method = """    /** scope is case, stage or assignment; event is goal, deadline or passed_deadline. */
    public void reached(KogitoProcessContext context, String scope, String sla, String event) {
        LOG.warnf("[SLA] %s %s reached its %s in case %s", scope, sla, event, context.getProcessInstance().getStringId());
    }"""
    return _bean(package, "SlaHandler", ["Called by every SLA timer: add the escalation (notify, reassign, raise urgency) here."], method,
                 [_CONTEXT])


def _stubs(root: Path, base: str, package: str, model: dict) -> None:
    """Connector and notification stubs: the model does not say which step uses them, so no process calls them."""
    for folder, rows, suffix, label in (("connectors", model["connectors"], "Client", "connector"),
                                        ("notifications", model["notifications"], "Notification", "notification")):
        used: set[str] = set()
        for row in rows:
            name = _unique(_short(java_name(row["name"])) + suffix, used)
            if label == "connector":
                comments = [f"Stub for the Pega {row['type']} connector {row['name']}.", f"Endpoint in the export: {row.get('url') or 'none'}",
                            "TODO: implement the HTTP client and configure its address and credentials."]
                method = f"""    public String call(String body) {{
        throw new UnsupportedOperationException({java_string(f"Connector {row['name']} is not implemented yet.")});
    }}"""
            else:
                comments = [f"Stub for the Pega {row['kind']} {row['name']}.", "TODO: send it with a mail or messaging service."]
                method = f"""    public void send(String recipient) {{
        LOG.infof("[stub] {label} %s to %s", {java_string(row['name'])}, recipient);
    }}"""
            write(root, f"{base}/{folder}/{name}.java", _bean(f"{package}.{folder}", name, comments, method, []))


def _records(root: Path, base: str, package: str, model: dict) -> None:
    used: set[str] = set()
    for data in model["data_types"]:
        name = _unique(_short(java_name(data["name"])), used)
        if name in ("String", "Boolean", "Object"):
            name = _unique(f"{name}Data", used)
        fields: dict[str, str] = {}
        taken: set[str] = set()
        for item in data["fields"][:250]:
            key = f"{item['name']}_value" if item["name"] in _RECORD_FORBIDDEN else item["name"]
            kind = str(item.get("type") or "").lower()
            java_type = "java.math.BigDecimal" if kind in ("decimal", "integer", "double") else "Boolean" if kind == "truefalse" else \
                "java.util.List<Object>" if kind.startswith(("pagelist", "valuelist")) else "Object" if kind.startswith(("page", "valuegroup")) \
                else "String"
            fields[_unique(key, taken)] = java_type
        components = ",\n".join(f"        {kind} {key}" for key, kind in fields.items())
        write(root, f"{base}/model/{name}.java", f"""package {package}.model;

// Pega data class {_comment(data['class_name'])}
public record {name}(
{components}) {{
}}
""")


# ---------------------------------------------------------------------------------------------------------------- project files
def _pom(model: dict) -> str:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.migrated</groupId>
  <artifactId>{model['application']['slug']}-kogito</artifactId>
  <version>1.0.0-SNAPSHOT</version>

  <properties>
    <maven.compiler.release>{JAVA_RELEASE}</maven.compiler.release>
    <maven.compiler.parameters>true</maven.compiler.parameters>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    <quarkus.version>{QUARKUS_VERSION}</quarkus.version>
    <kogito.version>{KOGITO_VERSION}</kogito.version>
  </properties>

  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>io.quarkus</groupId>
        <artifactId>quarkus-bom</artifactId>
        <version>${{quarkus.version}}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
      <dependency>
        <groupId>org.kie.kogito</groupId>
        <artifactId>kogito-bom</artifactId>
        <version>${{kogito.version}}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>

  <dependencies>
    <dependency>
      <groupId>org.jbpm</groupId>
      <artifactId>jbpm-with-drools-quarkus</artifactId>
    </dependency>
    <dependency>
      <groupId>org.kie</groupId>
      <artifactId>kogito-addons-quarkus-embedded-jobs</artifactId>
    </dependency>
    <dependency>
      <groupId>io.quarkus</groupId>
      <artifactId>quarkus-resteasy-jackson</artifactId>
    </dependency>
    <dependency>
      <groupId>io.quarkus</groupId>
      <artifactId>quarkus-smallrye-openapi</artifactId>
    </dependency>
    <dependency>
      <groupId>io.quarkus</groupId>
      <artifactId>quarkus-junit5</artifactId>
      <scope>test</scope>
    </dependency>
  </dependencies>

  <build>
    <plugins>
      <plugin>
        <groupId>io.quarkus</groupId>
        <artifactId>quarkus-maven-plugin</artifactId>
        <version>${{quarkus.version}}</version>
        <executions>
          <execution>
            <goals>
              <goal>build</goal>
            </goals>
          </execution>
        </executions>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.14.0</version>
      </plugin>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>3.5.3</version>
        <configuration>
          <argLine>--add-opens java.base/java.lang=ALL-UNNAMED</argLine>
          <systemPropertyVariables>
            <java.util.logging.manager>org.jboss.logmanager.LogManager</java.util.logging.manager>
          </systemPropertyVariables>
        </configuration>
      </plugin>
    </plugins>
  </build>
</project>
"""


PROPERTIES = """quarkus.http.port=${HTTP_PORT:8080}
quarkus.http.test-port=0
kogito.service.url=${KOGITO_SERVICE_URL:http://localhost:${quarkus.http.port}}
quarkus.swagger-ui.always-include=true
# development mode would otherwise try to start containers (needs Docker)
quarkus.kogito.devservices.enabled=false
"""


def _scenario(process: _CaseProcess) -> dict:
    """What the generated test needs: how to start the case and which values to try in each task."""
    literals: dict[str, list] = {}
    trees = [e["condition"]["tree"] for f in process.case["flows"] for e in f["edges"] if e["condition"]]
    trees += [i["condition"]["tree"] for s in process.case["stages"] for g in s["groups"] for i in g if i["condition"]]
    for tree in trees:
        for name, value in variables_of(_rename_tree(tree, process.renames)):
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                literals.setdefault(name, []).extend([value, value + 1, value - 1])
            elif value not in (None, ""):
                literals.setdefault(name, []).append(value)
    tasks: dict[str, dict] = {}
    for task_name, task in process.tasks.items():
        options: dict[str, list] = {}
        for form in task["forms"]:
            for item in form["fields"]:
                options.setdefault(process.renames[item["key"]], []).extend(o["value"] for o in item.get("options") or [])
        outcome = task["node"].get("outcome_variable")
        if outcome and not options.get(process.renames[outcome]):
            options[process.renames[outcome]] = [a["id"] for a in task["node"]["actions"]]
        answers = {}
        for name in task["outputs"]:
            kind = process.variables[name]["type"]
            item = next((f for form in task["forms"] for f in form["fields"] if process.renames[f["key"]] == name), {})
            sample = {"number": 1, "boolean": True, "list": []}.get(
                kind, {"email": "tester@example.com", "date": "2026-01-01", "datetime": "2026-01-01T10:00:00Z"}.get(item.get("type"), "test"))
            values = options.get(name, []) + literals.get(name, [])
            if kind == "boolean":
                values = [True, False]
            elif kind == "number":
                values = [v for v in values if isinstance(v, (int, float))]
            unique = [v for i, v in enumerate(values) if v not in values[:i]]
            answers[name] = unique or [sample]
        tasks[task_name] = answers
    start: dict[str, object] = {"caseCreator": "tester"}
    for task in process.tasks.values():
        if task["node"]["assignment"]["type"] == "property" and task["node"]["assignment"]["value"]:
            start[process.renames[task["node"]["assignment"]["value"]]] = "tester"
    return {"start": start, "tasks": tasks,
            "stages": {s["id"]: {"resolutionStatus": s.get("resolution_status") if s["terminal"] else None} for s in process.case["stages"]}}


_TEST_DRIVER = """
/** Starts cases and works on their user tasks the way a client of the application does. */
@ApplicationScoped
public class CaseDriver {

    @Inject
    Processes processes;

    @Inject
    UserTasks userTasks;

    public Process<? extends Model> process(String processId) {
        return processes.processById(processId);
    }

    public String start(String processId, Map<String, Object> variables) {
        Process<? extends Model> process = process(processId);
        Model model = process.createModel();
        model.fromMap(variables);
        ProcessInstance<?> instance = process.createInstance(model);
        instance.start();
        return instance.id();
    }

    /** The open work items of a running case; empty once it has ended. */
    public List<WorkItem> openWork(String processId, String caseId) {
        return process(processId).instances().findById(caseId).map(i -> i.workItems()).orElse(List.of());
    }

    /** Someone allowed to work on the item: its assigned user, or a member of its group. */
    public IdentityProvider identityFor(WorkItem item) {
        Object actor = item.getParameters().get("ActorId");
        Object group = item.getParameters().get("GroupId");
        String user = actor == null || actor.toString().isBlank() ? "tester" : actor.toString();
        return IdentityProviders.of(user, group == null ? List.of() : List.of(group.toString().split(",")));
    }

    public void complete(WorkItem item, Map<String, Object> outputs) {
        IdentityProvider identity = identityFor(item);
        UserTaskInstance task = userTasks.instances().findByIdentity(identity).stream()
                .filter(t -> item.getId().equals(t.getExternalReferenceId()))
                .findFirst()
                .orElseThrow(() -> new AssertionError("No user task visible to " + identity.getName() + " for " + item.getParameters()));
        if (DefaultUserTaskLifeCycle.ACTIVE.equals(task.getStatus())) {
            task.transition(DefaultUserTaskLifeCycle.CLAIM, Map.of(), identity);
        }
        task.transition(DefaultUserTaskLifeCycle.COMPLETE, outputs, identity);
    }
}
"""

_TEST_RECORDER = """
/** Remembers, per case, the stages entered and the variables at completion. */
@ApplicationScoped
public class CaseRecorder extends DefaultKogitoProcessEventListener {

    private final Map<String, List<String>> stages = new ConcurrentHashMap<>();
    private final Map<String, Map<String, Object>> completed = new ConcurrentHashMap<>();

    @Override
    public void afterVariableChanged(ProcessVariableChangedEvent event) {
        if ("currentStage".equals(event.getVariableId()) && event.getNewValue() != null && !"".equals(event.getNewValue())) {
            String id = ((KogitoProcessInstance) event.getProcessInstance()).getStringId();
            stages.computeIfAbsent(id, k -> new CopyOnWriteArrayList<>()).add(event.getNewValue().toString());
        }
    }

    @Override
    public void afterProcessCompleted(ProcessCompletedEvent event) {
        KogitoProcessInstance instance = (KogitoProcessInstance) event.getProcessInstance();
        if (instance.getState() == KogitoProcessInstance.STATE_COMPLETED) {
            completed.put(instance.getStringId(), new HashMap<>(instance.getVariables()));
        }
    }

    public List<String> stages(String caseId) {
        return List.copyOf(stages.getOrDefault(caseId, List.of()));
    }

    /** The variables of a completed case, or null while it is running. */
    public Map<String, Object> completed(String caseId) {
        return completed.get(caseId);
    }
}
"""

_TEST = """
/**
 * Starts every case and completes its user tasks until it ends. The values come from lifecycle-scenarios.json: the first visit of a task
 * takes the first value of each field, later visits the next ones, so loops that depend on a choice are left again.
 */
@QuarkusTest
class CaseLifecycleTest {

    private static final int MAX_TASKS = 200;

    @Inject
    CaseDriver driver;

    @Inject
    CaseRecorder recorder;

    static JsonNode scenarios() {
        try (InputStream in = Thread.currentThread().getContextClassLoader().getResourceAsStream("lifecycle-scenarios.json")) {
            return new ObjectMapper().readTree(in);
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    static Stream<String> cases() {
        List<String> names = new ArrayList<>();
        scenarios().fieldNames().forEachRemaining(names::add);
        return names.stream();
    }

    @ParameterizedTest
    @MethodSource("cases")
    void caseRunsToItsEnd(String processId) {
        ObjectMapper mapper = new ObjectMapper();
        JsonNode scenario = scenarios().get(processId);
        Map<String, Object> start = mapper.convertValue(scenario.get("start"), new TypeReference<Map<String, Object>>() {
        });
        String caseId = driver.start(processId, start);
        Map<String, Integer> visits = new HashMap<>();
        for (int done = 0; recorder.completed(caseId) == null; done++) {
            assertTrue(done < MAX_TASKS, processId + " did not end after " + MAX_TASKS + " tasks; stages: " + recorder.stages(caseId));
            List<WorkItem> open = driver.openWork(processId, caseId);
            assertFalse(open.isEmpty(), processId + " is neither completed nor waiting for a person; stages: " + recorder.stages(caseId));
            WorkItem item = open.get(0);
            String task = (String) item.getParameters().get("TaskName");
            int visit = visits.merge(task, 1, Integer::sum) - 1;
            Map<String, Object> outputs = new HashMap<>();
            scenario.get("tasks").get(task).fields().forEachRemaining(field -> outputs.put(field.getKey(),
                    mapper.convertValue(field.getValue().get(visit % field.getValue().size()), Object.class)));
            driver.complete(item, outputs);
        }
        Map<String, Object> end = recorder.completed(caseId);
        assertTrue(driver.process(processId).instances().findById(caseId).isEmpty(), "The completed case is still active");
        assertFalse(scenario.get("stages").has(String.valueOf(end.get("nextStage"))), "Ended while a next stage was set: " + end);
        JsonNode last = scenario.get("stages").get(String.valueOf(end.get("currentStage")));
        if (last != null && !last.get("resolutionStatus").isNull()) {
            assertEquals(last.get("resolutionStatus").asText(), end.get("caseStatus"));
        }
        System.out.println(processId + " ended: stages " + recorder.stages(caseId) + ", tasks " + visits
                + ", status '" + end.get("caseStatus") + "'");
    }
}
"""


def _tests(root: Path, package: str, processes: list[_CaseProcess]) -> None:
    folder = f"src/test/java/{package.replace('.', '/')}"
    common = ["jakarta.enterprise.context.ApplicationScoped", "java.util.List", "java.util.Map"]
    write(root, f"{folder}/CaseDriver.java", _java(package, [
        *common, "jakarta.inject.Inject", "org.kie.kogito.Model", "org.kie.kogito.auth.IdentityProvider",
        "org.kie.kogito.auth.IdentityProviders", "org.kie.kogito.process.Process", "org.kie.kogito.process.ProcessInstance",
        "org.kie.kogito.process.Processes", "org.kie.kogito.process.WorkItem", "org.kie.kogito.usertask.UserTaskInstance",
        "org.kie.kogito.usertask.UserTasks", "org.kie.kogito.usertask.impl.lifecycle.DefaultUserTaskLifeCycle"], _TEST_DRIVER))
    write(root, f"{folder}/CaseRecorder.java", _java(package, [
        *common, "java.util.HashMap", "java.util.concurrent.ConcurrentHashMap", "java.util.concurrent.CopyOnWriteArrayList",
        "org.kie.api.event.process.ProcessCompletedEvent", "org.kie.api.event.process.ProcessVariableChangedEvent",
        "org.kie.kogito.internal.process.event.DefaultKogitoProcessEventListener",
        "org.kie.kogito.internal.process.runtime.KogitoProcessInstance"], _TEST_RECORDER))
    imports = ["com.fasterxml.jackson.core.type.TypeReference", "com.fasterxml.jackson.databind.JsonNode",
               "com.fasterxml.jackson.databind.ObjectMapper", "io.quarkus.test.junit.QuarkusTest", "jakarta.inject.Inject",
               "java.io.IOException", "java.io.InputStream", "java.io.UncheckedIOException", "java.util.ArrayList", "java.util.HashMap",
               "java.util.List", "java.util.Map", "java.util.stream.Stream", "org.junit.jupiter.params.ParameterizedTest",
               "org.junit.jupiter.params.provider.MethodSource", "org.kie.kogito.process.WorkItem"]
    asserts = "".join(f"import static org.junit.jupiter.api.Assertions.{n};\n" for n in ("assertEquals", "assertFalse", "assertTrue"))
    source = _java(package, imports, _TEST).replace("\n\n/**", f"\n\n{asserts}\n/**", 1)
    write(root, f"{folder}/CaseLifecycleTest.java", source)
    write_json(root, "src/test/resources/lifecycle-scenarios.json", {p.case["process_id"]: _scenario(p) for p in processes})


def _readme(model: dict, processes: list[_CaseProcess], renamed: dict[str, str], review: list[dict], compiled: list[dict]) -> str:
    app = model["application"]
    first = processes[0].case["process_id"] if processes else "case_Name"
    lines = [f"# {app['name']} on Apache KIE Kogito", "",
             f"Generated from a Pega export ({app.get('pega_version') or 'version unknown'}). Apache KIE (Kogito) {KOGITO_VERSION}, "
             f"Quarkus {QUARKUS_VERSION}.", "", "## Run", "",
             f"Needs JDK {JAVA_RELEASE} or newer and Maven 3.9 or newer (the code is compiled for release {JAVA_RELEASE}; the generator "
             "was verified with JDK 25). No database or container. On Windows keep the project folder's path under about 120 characters: "
             "Maven writes long file names below `target/`.", "", "```bash",
             "mvn test                 # builds, then starts every case and completes its tasks",
             "mvn quarkus:dev          # development mode on http://localhost:8080",
             "mvn package && java -jar target/quarkus-app/quarkus-run.jar", "```", "",
             "Swagger UI: http://localhost:8080/q/swagger-ui", "",
             "State is kept in memory and is lost on restart; add a Kogito persistence add-on for production. There is no authentication: "
             "the `user` and `group` query parameters say who is calling, so secure the application before using it.", "",
             "## Work on a case", "", "```bash",
             f"curl -X POST http://localhost:8080/{first} -H 'Content-Type: application/json' -d '{{\"caseCreator\":\"alice\"}}'",
             "curl 'http://localhost:8080/usertasks/instance?user=alice'          # add &group=<work queue> for queue tasks",
             "curl -X POST 'http://localhost:8080/usertasks/instance/<taskId>/transition?user=alice' \\",
             "     -H 'Content-Type: application/json' -d '{\"transitionId\":\"complete\",\"data\":{\"<variable>\":\"value\"}}'",
             "```", "",
             "A task in a queue is `Ready`: send `{\"transitionId\":\"claim\"}` first. `caseCreator` defaults to the `DEFAULT_CASE_CREATOR` environment variable, else `unassigned`. An output that is "
             "left out of `data` keeps the case's value.", "", "## Cases", ""]
    for process in processes:
        case = process.case
        lines += [f"### {case['name']} (`{case['process_id']}`)", "",
                  f"Process: `src/main/resources/{process.package.replace('.', '/')}/{case['process_id']}.bpmn2`", "",
                  "| Stage | Id | Kind | Next |", "|---|---|---|---|"]
        lines += [f"| {s['name']} | {s['id']} | {s['kind']} | {s['next']} |" for s in case["stages"]]
        lines += ["", f"- Work queues (task groups): {', '.join(case['work_queues']) or 'none'}",
                  f"- Named users: {', '.join(case['users']) or 'none'}"]
        for task in process.tasks.values():
            forms = ", ".join(f"`{_form_file(f['id']).rsplit('/', 1)[1]}`" for f in task["forms"])
            lines.append(f"- Task `{task['name']}` ({task['node']['name']}): form {forms or 'none'}")
        for task in process.tasks.values():
            kind, value = task["node"]["assignment"]["type"], task["node"]["assignment"]["value"]
            if kind == "property" and value:
                lines.append(f"- Task `{task['name']}` goes to the user in `{process.renames[value]}`: set it before the task starts, or "
                             "nobody can claim the task.")
            elif kind == "custom_router" or (kind in ("work_queue", "user") and not value):
                lines.append(f"- Task `{task['name']}` had a custom router ({value or 'not named'}): it is offered to the group `unrouted`.")
        if process.current_user:
            lines.append(f"- Tasks for the current user go to `{process.current_user}`: whoever completed the previous task, at first the "
                         "case creator.")
        inlined = {i["flow"] for s in case["stages"] for g in s["groups"] for i in g}
        while True:
            more = {n.get("flow") for f in case["flows"] if f["id"] in inlined for n in f["nodes"] if n["type"] == "subflow"} - inlined
            more.discard(None)
            if not more:
                break
            inlined |= more
        unused = [f["name"] for f in case["flows"] if f["id"] not in inlined]
        if unused:
            lines.append(f"- Flows not part of any stage (optional processes), not generated: {', '.join(map(str, unused))}")
        lines.append("")
    if renamed:
        lines += ["## Renamed variables", "", "These Pega property names clash with Java or Kogito names:", ""]
        lines += [f"- `{old}` is `{new}`" for old, new in renamed.items()] + [""]
    lines += ["## What to implement", "",
              "- `services/`: one bean per Pega activity or platform step, with its steps as comments. The processes call them.",
              "- `SlaHandler`: called when an SLA timer fires (non-interrupting boundary timers on the task, stage or case lifecycle).",
              "- `connectors/` and `notifications/`: stubs that no process calls yet.",
              "- `src/main/resources/forms/`: form-js forms of the user tasks (see `ui-preview.html`). Kogito does not serve them; load them "
              "in your task UI.", "- `MIGRATION.md`: every element and what still needs a person.", ""]
    if compiled:
        lines += ["## Decisions", "", "Compiled from `src/main/resources/decisions/`; the processes do not call them yet.", ""]
        lines += [f"- {d['name']}: `{d['file']}` (namespace `{DMN_NAMESPACE}`, model `{_model_name(d)}`)" for d in compiled] + [""]
    if review:
        lines += ["## Decisions to review (not compiled)", "",
                  "These tables have cells or inputs that are not valid FEEL yet. Complete them in `decisions-to-review/`, declare their "
                  "inputs and move them to `src/main/resources/decisions/`.", ""]
        lines += [f"- {d['name']}: `{d['file']}`" for d in review] + [""]
    return "\n".join(lines)


def generate(model: dict, root: Path, target: str) -> None:
    package = model["application"]["java_package"]
    base = f"src/main/java/{package.replace('.', '/')}"
    renames = variable_renames(model)

    services = {s["job_type"]: s for s in model["services"]}
    for case in model["cases"]:
        for node in (n for f in case["flows"] for n in f["nodes"] if n["type"] == "service_task"):
            services.setdefault(node["job_type"], {"job_type": node["job_type"], "kind": "platform",
                                                   "pega_name": node.get("pega_name"), "todo": []})
    used: set[str] = set()
    classes: dict[str, str] = {}
    for job_type, service in services.items():
        name = _unique(_short(java_name(job_type)) + "Service", used)
        classes[job_type] = f"{package}.services.{name}"
        write(root, f"{base}/services/{name}.java", _service_class(f"{package}.services", name, service))

    used = set()
    processes = [_CaseProcess(model, number, package, renames, classes,
                              _unique(f"{_short(java_name(case['class_name']))}Case", used)) for number, case in enumerate(model["cases"])]
    for process in processes:
        graph = process.build()
        write(root, f"src/main/resources/{package.replace('.', '/')}/{process.case['process_id']}.bpmn2", _bpmn(process, graph))
        write(root, f"{base}/cases/{process.class_name}.java", process.initialiser())

    write(root, f"{base}/CaseSupport.java", _support(package))
    write(root, f"{base}/SlaHandler.java", _sla_handler(package))
    _stubs(root, base, package, model)
    _records(root, base, package, model)

    for form in model["forms"]:
        fields = [{**f, "key": renames[f["key"]]} for f in form["fields"]]
        write_json(root, _form_file(form["id"]), form_js({**form, "fields": fields}, "Apache KIE Kogito", KOGITO_VERSION))

    compiled, review = [], []
    for decision in model["decisions"]:
        ready = runnable_dmn(decision)
        folder = "src/main/resources/decisions" if ready else "decisions-to-review"
        file = f"{folder}/{_short(decision['file'].removesuffix('.dmn'))}.dmn"
        write(root, file, ready or decision["dmn"])
        (compiled if ready else review).append({**decision, "file": file})

    write(root, "pom.xml", _pom(model))
    write(root, "src/main/resources/application.properties", PROPERTIES)
    write(root, ".gitignore", "target/\n")
    _tests(root, package, processes)
    renamed = {old: new for old, new in renames.items() if old != new}
    write(root, "README.md", _readme(model, processes, renamed, review, compiled))
