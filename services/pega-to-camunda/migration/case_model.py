"""The target-neutral case model every migration target is generated from.

Built from ``analysis_results.json`` (its ``case_design``). All the Pega-specific work happens here, so a target only has to render a few
node types. Shape (all ids are safe identifiers, unique where stated)::

    {"application": {"name", "slug", "java_package", "pega_version"},
     "cases": [{"key", "class_name", "process_id", "name", "pega_class", "initial_stage",
                "stages": [{"id", "name", "kind": "primary"|"alternate", "terminal", "entry_status", "resolution_status",
                            "next": stage id | "END", "groups": [[{"flow": flow id, "label", "condition": condition|None}]], "sla": sla|None}],
                "flows": [{"id", "name", "label", "nodes": [node], "edges": [edge]}],
                "variables": [{"name", "type": "string"|"number"|"boolean"|"list", "default", "label"}],
                "work_queues": [str], "users": [str], "sla": sla|None, "statuses": [str], "optional_flows": [flow id]}],
     "forms": [{"id", "title", "synthesized": bool, "fields": [field]}],
     "services": [{"job_type", "kind": "activity"|"platform"|"connector"|"subprocess", "pega_name", "todo": [str]}],
     "decisions": [{"id", "name", "file", "dmn"}],
     "connectors": [{"name", "type", "url", "settings"}], "notifications": [{"name", "kind"}],
     "activities": [{"name", "class_name", "logic": [str]}], "data_types": [{"name", "class_name", "fields": [...]}],
     "mapping": [{"case", "element", "name", "handled": "mapped"|"rebuilt"|"synthesized"|"stub"|"manual", "note"}]}

node: {"id", "name", "type": ...} where type is one of
  "start" | "end"                                   exactly one start and one end per flow
  "user_task": "assignment": {"type": "work_queue"|"case_creator"|"current_user"|"user"|"property"|"custom_router", "value"},
               "form": form id, "status": str|None, "sla": sla|None, "outcome_variable": str|None, "actions": [{"id", "label", "form"}]
  "service_task": "job_type": str, "pega_name": str
  "gateway": exclusive; every outgoing edge has a condition except exactly one with "default": true
  "jump": "target": stage id | "PREVIOUS" | "NEXT"    leaves the stage; its only outgoing edge goes to "end"
  "set_status": "status": str
  "subflow": "flow": flow id
Non-gateway nodes have exactly one outgoing edge (the end node none).

edge: {"id", "from", "to", "condition": {"tree": tree (see conditions.py), "source": str}|None, "default": bool}
field: {"key", "label", "type": "text"|"textarea"|"number"|"checkbox"|"radio"|"select"|"date"|"datetime"|"email"|"table"|"static",
        "readonly": bool, "required": bool, "options": [{"value","label"}], "columns": [field], "pega_component"}
sla: {"name", "scope", "goal": ISO-8601 duration|None, "deadline": ..., "passed_deadline": ...}
     (goal and deadline count from the start, passed_deadline from the deadline)

Variables a target must keep for every case: ``caseStatus``, ``caseCreator``, ``currentStage``, ``previousStage``, ``nextStage`` (strings) and
``stageJump`` (boolean), listed in ``variables`` with the rest.
"""

from __future__ import annotations

import json
import re
from typing import Any

from .builtins import builtin
from .conditions import parse_expression, translate_when, variables_of

ENGINE_VARIABLES = (("caseStatus", "string"), ("caseCreator", "string"), ("currentStage", "string"), ("previousStage", "string"),
                    ("nextStage", "string"), ("stageJump", "boolean"))
_RESERVED = frozenset(
    "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if "
    "implements import instanceof int interface long native new package private protected public return short static strictfp super switch "
    "synchronized this throw throws transient try void volatile while true false null con prn aux nul com1 com2 com3 lpt1 lpt2 lpt3".split())
_COMPONENT_TYPES = {
    "textinput": "text", "textarea": "textarea", "currency": "number", "integer": "number", "decimal": "number", "percentage": "number",
    "checkbox": "checkbox", "radiobuttons": "radio", "dropdown": "select", "autocomplete": "select", "date": "date", "datetime": "datetime",
    "email": "email", "simpletableselect": "table", "simpletable": "table", "text input": "text", "text area": "textarea", "formatted text": "static",
    "formatted text ": "static", "text": "text",
}


def safe_id(text: Any, prefix: str = "n") -> str:
    out = re.sub(r"[^A-Za-z0-9_]+", "_", str(text or "")).strip("_") or prefix
    return out if out[0].isalpha() else f"{prefix}_{out}"


def kebab(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", re.sub(r"([a-z0-9])([A-Z])", r"\1-\2", str(text)).lower()).strip("-") or "step"


def comment_safe(text: object) -> str:
    """Pega text that will sit inside a generated source comment: one line, unable to close the comment, and without the ``\\u``
    sequences Java expands even inside comments (which could otherwise turn a comment into code)."""
    line = " ".join(str(text if text is not None else "").split())
    return re.sub(r"\\(?=u)", "/", line.replace("*/", "* /"))


def inert(value: Any, key: str = "") -> Any:
    """``value`` with every engine expression opener disarmed. Camunda, jBPM and form-js evaluate ``${...}``, ``#{...}`` and a leading
    ``=`` inside names, assignees, groups and labels, so text taken from an export must never keep them. Condition trees are left as they
    are: their literals are quoted by ``conditions.py``."""
    if isinstance(value, dict):
        return {k: v if k == "tree" else inert(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [inert(v, key) for v in value]
    if isinstance(value, str):
        text = value.replace("${", "$ {").replace("#{", "# {")
        return text.lstrip().lstrip("= ") if text.lstrip().startswith("=") else text
    return value


def step_lines(step: dict) -> list[str]:
    """One activity step as readable lines: the method, then everything it states."""
    head = " ".join(str(x) for x in (step.get("method"), step.get("page") and f"on {step['page']}",
                                     step.get("description") and f"({step['description']})") if x)
    lines = [head or "step"]
    lines += [f"  set {a['to']} = {a.get('from')}" for a in step.get("assignments") or []]
    lines += [f"  {k} = {v}" for k, v in (step.get("parameters") or {}).items()]
    lines += [f"  argument {json.dumps(a, ensure_ascii=False)}" for a in step.get("arguments") or []]
    lines += [f"  {c.get('kind', 'condition')}: {json.dumps({k: v for k, v in c.items() if k != 'kind'}, ensure_ascii=False)}"
              for c in step.get("conditions") or []]
    if step.get("loop"):
        lines.append(f"  loop {json.dumps(step['loop'], ensure_ascii=False)}")
    lines += [f"  java: {line}" for line in str(step.get("java") or "").splitlines() if line.strip()]
    return lines


def variable_name(prop: str) -> str:
    """``.Customer.Name`` -> ``Customer_Name`` (an identifier valid in every target)."""
    return safe_id(str(prop or "").lstrip(".").replace(".", "_"), "p")


class _Builder:
    def __init__(self, design: dict):
        self.design = design
        self.forms: dict[str, dict] = {}
        self.services: dict[str, dict] = {}
        self.mapping: list[dict] = []
        self.case_name = ""
        self.used: dict[str, str] = {}  # variable name -> type seen in conditions and forms

    def note(self, element: str, name: str, handled: str, text: str) -> None:
        row = {"case": self.case_name, "element": element, "name": name, "handled": handled, "note": text}
        if row not in self.mapping:
            self.mapping.append(row)

    # ------------------------------------------------------------------ conditions
    def condition(self, name: str | None, case_class: str, text: str | None = None) -> dict | None:
        """The condition a connector or process names: an expression, or a when rule found up the class."""
        source = str(name or "").strip()
        if not source and not text:
            return None
        negated = re.fullmatch(r"!\s*([A-Za-z_]\w*)", source)
        if negated:  # "!RuleName": translate the rule, then negate it
            return {"tree": ["not", self.condition(negated.group(1), case_class)["tree"]], "source": source}
        tree = parse_expression(source) if source.startswith((".", "@", "(", "!")) else None
        if tree is None and source:
            rules = [w for w in self.design.get("when_rules") or [] if str(w["name"]).lower() == source.lower()]
            rules.sort(key=lambda w: (case_class.upper().startswith(str(w["class"]).upper()), len(str(w["class"]))), reverse=True)
            if rules:
                tree = translate_when(rules[0])
        if tree is None and text:
            tree = parse_expression(text)
        label = source or str(text)
        if tree is None:
            tree = ["flag", safe_id(f"rule_{label}")[:60]]
            self.note("When Rule", label, "manual", f"Not translated; the boolean variable {tree[1]} decides it. Set it in a worker or form.")
        else:
            self.note("When Rule", label, "mapped", "Translated to a gateway condition.")
        for var, literal in variables_of(tree):
            kind = "boolean" if isinstance(literal, bool) else "number" if isinstance(literal, (int, float)) else "string"
            self.used.setdefault(var, kind)
        return {"tree": tree, "source": label}

    # ------------------------------------------------------------------ forms
    def _fields(self, screen: dict | None, out: list, seen: set, read_only: bool = False) -> None:
        if not screen:
            return
        fields = screen.get("fields") or []
        table = next((f for f in fields if str(f.get("component")) in ("SimpleTableSelect", "SimpleTable")), None)
        if table is not None:  # a table screen: its list is one field, every other field of the screen is a column
            columns: list[dict] = []
            self._fields({**screen, "fields": [f for f in fields if f is not table]}, columns, set(), True)
            key = variable_name(table.get("property"))
            if key not in seen:
                seen.add(key)
                self.used.setdefault(key, "list")
                out.append({"key": key, "label": table.get("label") or key, "type": "table", "readonly": True, "required": False,
                            "options": [], "columns": columns, "pega_component": table.get("component")})
            return
        for f in fields:
            key = variable_name(f.get("property"))
            component = str(f.get("component") or "")
            control = str(f.get("control") or component)
            kind = _COMPONENT_TYPES.get(control.lower()) or _COMPONENT_TYPES.get(component.lower()) or "text"
            if key in seen:
                continue
            seen.add(key)
            field = {"key": key, "label": f.get("label") or key, "type": kind, "readonly": read_only or f.get("read_only") in (True, "true"),
                     "required": f.get("required") in (True, "true"), "options": f.get("options") or [], "columns": [],
                     "pega_component": control or component}
            if kind in ("radio", "select") and not field["options"]:
                field["type"] = "text"
                self.note("UI View", f"{screen.get('name')}.{key}", "manual", f"{control}: the export holds no option list; shown as a text field.")
            elif control.lower() not in _COMPONENT_TYPES and component.lower() not in _COMPONENT_TYPES:
                self.note("UI View", f"{screen.get('name')}.{key}", "manual", f"Component {control or component!r} has no direct equivalent; shown as text.")
            self.used.setdefault(key, "number" if kind == "number" else "boolean" if kind == "checkbox" else "string")
            out.append(field)
        for include in screen.get("includes") or []:
            inner = include.get("screen")
            if not inner:
                if include.get("status") or include.get("note"):
                    self.note("UI View", str(include.get("name")), "manual", f"Included screen not expanded: {include.get('status') or include.get('note')}")
            elif not inner.get("fields") and not inner.get("includes"):
                self.note("UI View", str(include.get("name")), "manual", "Included screen states no fields the reader knows; add its content by hand.")
            else:
                self._fields(inner, out, seen, read_only)

    def form(self, case_key: str, name: str, title: str, screen: dict | None, extra: list[dict] | None = None) -> str:
        form_id = safe_id(f"form_{case_key}_{name}")
        if form_id not in self.forms:
            fields: list[dict] = []
            seen: set = set()
            self._fields(screen, fields, seen)
            synthesized = not fields
            for field in extra or []:
                if field["key"] not in seen:
                    seen.add(field["key"])
                    fields.append(field)
                    self.used.setdefault(field["key"], "number" if field["type"] == "number" else "boolean" if field["type"] == "checkbox" else "string")
            self.forms[form_id] = {"id": form_id, "title": title or name, "synthesized": synthesized, "fields": fields}
            self.note("UI View", name, "synthesized" if synthesized else "mapped",
                      "No screen in the export; the form was built from case data (review it)." if synthesized else "Form built from the screen's fields.")
        return form_id

    def service(self, job_type: str, kind: str, name: str, todo: list[str]) -> str:
        self.services.setdefault(job_type, {"job_type": job_type, "kind": kind, "pega_name": name,
                                            "todo": [comment_safe(line) for line in todo]})
        return job_type


def _sla(raw: dict | None, name: str, scope: str) -> dict | None:
    if not raw or not any(raw.get(k) for k in ("goal", "deadline", "passedDeadline")):
        return None
    return {"name": raw.get("name") or name, "scope": scope, "goal": raw.get("goal"), "deadline": raw.get("deadline"),
            "passed_deadline": raw.get("passedDeadline")}


def _case_fields(data_model: list[dict], case_class: str) -> list[dict]:
    """The case's own data properties as form fields (used for forms the export does not hold)."""
    types = {"decimal": "number", "integer": "number", "double": "number", "truefalse": "checkbox", "date": "date", "datetime": "datetime"}
    out = []
    for group in data_model:
        if group["class"].upper() != case_class.upper():
            continue
        for p in group["properties"]:
            if str(p.get("mode") or "").lower().startswith(("page", "valuelist", "valuegroup")) or str(p["name"]).startswith(("px", "py", "pz")):
                continue
            out.append({"key": variable_name(p["name"]), "label": p.get("label") or p["name"], "type": types.get(str(p.get("type") or "").lower(), "text"),
                        "readonly": False, "required": False, "options": [], "columns": [], "pega_component": p.get("control")})
    return out


def _assignment(routing: dict) -> dict:
    kind = routing.get("type") or "current_user"
    value = routing.get("work_queue") or routing.get("user") or routing.get("property") or routing.get("router")
    return {"type": kind, "value": variable_name(value) if kind == "property" else value}


class _Flow:
    """One flow's steps turned into the model's node types, with one outgoing edge per non-gateway node."""

    def __init__(self, builder: _Builder, case: dict, proc: dict, flow_id: str):
        self.b, self.case, self.proc = builder, case, proc
        self.id = flow_id
        self.nodes: list[dict] = [{"id": "start", "name": "Start", "type": "start"}, {"id": "end", "name": "End", "type": "end"}]
        self.edges: list[dict] = []
        self.ids: set[str] = {"start", "end"}

    def add(self, node_id: str, name: str, node_type: str, **extra: Any) -> str:
        base, i = safe_id(node_id), 2
        unique = base
        while unique in self.ids:
            unique, i = f"{base}_{i}", i + 1
        self.ids.add(unique)
        self.nodes.append({"id": unique, "name": name or unique, "type": node_type, **extra})
        return unique

    def edge(self, source: str, target: str, condition: dict | None = None, default: bool = False) -> None:
        self.edges.append({"id": f"e{len(self.edges) + 1}", "from": source, "to": target, "condition": condition, "default": default})

    def branch(self, source: str, outs: list[tuple[str, dict | None]], name: str) -> None:
        """Leave ``source`` towards ``outs``: directly for one unconditional target, otherwise through an exclusive gateway with a default."""
        is_gateway = next(n for n in self.nodes if n["id"] == source)["type"] == "gateway"
        if not outs:
            self.edge(source, "end", default=is_gateway)
            return
        if len(outs) == 1 and outs[0][1] is None:
            self.edge(source, outs[0][0], default=is_gateway)
            return
        gate = source
        if not is_gateway:
            gate = self.add(f"{source}_route", f"{name}?", "gateway")
            self.edge(source, gate)
        conditional = [(t, c) for t, c in outs if c is not None]
        others = [t for t, c in outs if c is None]
        for target, condition in conditional:
            self.edge(gate, target, condition)
        if others:
            self.edge(gate, others[0], default=True)
            for extra in others[1:]:
                self.b.note("Flow", f"{self.proc.get('flow')}: {name}", "manual", f"A second unconditional path to {extra} was dropped; Pega takes only one.")
        else:
            self.edge(gate, "end", default=True)
            self.b.note("Flow", f"{self.proc.get('flow')}: {name}", "manual", "No condition is the default; if none is true the flow ends. Pega would raise an error.")

    def build(self) -> dict:
        case, b = self.case, self.b
        case_class, steps = case["pega_class"], self.proc.get("steps") or []
        entry: dict[str, str] = {}     # Pega step id -> first model node
        pending: list[tuple[str, dict, str | None]] = []  # (model node that leaves the step, step, outcome variable)
        for step in steps:
            kind, label = step.get("type"), step.get("label") or step.get("id")
            runs = step.get("runs") or {}
            if kind == "start":
                entry[step["id"]] = "start"
                pending.append(("start", step, None))
            elif kind == "end":
                entry[step["id"]] = "end"
            elif step.get("jump"):
                jump = step["jump"]
                if jump["kind"] == "stage" and jump.get("status") != "resolved":
                    b.note("Stage", str(jump.get("target")), "manual", "The stage to jump to is not fixed in the export; the case continues to the next stage.")
                target = case["_stage_ids"].get(jump.get("stage_id")) if jump["kind"] == "stage" else jump["kind"].upper()
                node = self.add(step["id"], label, "jump", target=target or "NEXT")
                entry[step["id"]] = node
                self.edge(node, "end")
                b.note("Pega built-in", runs.get("name") or label, "rebuilt", builtin(runs.get("name"))["approach"])
            elif step.get("approval"):
                self._approval(step, label, entry, pending)
            elif kind == "assignment":
                self._assignment_step(step, label, entry, pending)
            elif kind == "decision":
                node = self.add(step["id"], label, "gateway")
                entry[step["id"]] = node
                pending.append((node, step, None))
            elif kind == "subprocess" and runs.get("status") == "resolved":
                node = self.add(step["id"], label, "subflow", flow=None, rule=runs.get("rule"))
                entry[step["id"]] = node
                pending.append((node, step, None))
            elif runs or kind in ("activity", "subprocess"):
                name = runs.get("name") or label
                platform = bool(runs.get("platform_rule"))
                job = b.service(kebab(name), "platform" if platform else "activity" if kind == "activity" else "subprocess", name,
                                [line for s in runs.get("logic") or [] for line in step_lines(s)]
                                + [f"{k} = {v}" for k, v in (step.get("parameters") or {}).items()])
                node = self.add(step["id"], label, "service_task", job_type=job, pega_name=name)
                entry[step["id"]] = node
                pending.append((node, step, None))
                if platform:
                    b.note("Pega built-in", name, builtin(name)["handled"], builtin(name)["approach"])
                else:
                    b.note("Activity", name, "stub", "Generated as a stub; reimplement its steps.")
            else:  # shapes without behaviour of their own (fork, join, splitter, wait ...)
                node = self.add(step["id"], label, "gateway" if len(step.get("next") or []) > 1 else "service_task",
                                **({} if len(step.get("next") or []) > 1 else {"job_type": b.service(kebab(label), "platform", label, []), "pega_name": label}))
                entry[step["id"]] = node
                pending.append((node, step, None))
                b.note("Flow", f"{self.proc.get('flow')}: {label}", "manual", f"Shape type {kind!r} has no direct mapping; check parallel and wait behaviour.")
        for node, step, outcome in pending:
            outs = []
            for nxt in step.get("next") or []:
                target = entry.get(nxt.get("to"), "end")
                cond = nxt.get("condition") or {}
                ctype = str(cond.get("type") or "").lower()
                if ctype == "action" and outcome:
                    outs.append((target, {"tree": ["cmp", "==", outcome, cond.get("when"), False], "source": f"action {cond.get('when')}"}))
                elif ctype in ("when", "expression") and cond.get("when"):
                    outs.append((target, b.condition(cond["when"], case_class)))
                elif ctype in ("result", "status", "decision") and cond.get("when") and cond["when"].lower() not in ("else", "always"):
                    outs.append((target, b.condition(cond["when"], case_class)))
                else:
                    outs.append((target, None))
            self.branch(node, outs, step.get("label") or node)
        if not any(e["from"] == "start" for e in self.edges):
            first = next((n["id"] for n in self.nodes[2:]), "end")
            self.edge("start", first)
        return {"id": self.id, "name": self.proc.get("flow"), "label": self.proc.get("label"), "nodes": self.nodes, "edges": self.edges}

    def _declare_assignee(self, routing: dict) -> None:
        if routing["type"] == "property":  # the variable holding the assignee must exist, or the target cannot read it
            self.b.used.setdefault(routing["value"], "string")

    def _assignment_step(self, step: dict, label: str, entry: dict, pending: list) -> None:
        b, case = self.b, self.case
        actions = []
        for action in step.get("actions") or []:
            extra = None
            if not ((action.get("screen") or {}).get("fields") or (action.get("screen") or {}).get("includes")):
                name = action["name"]
                if name == "Create" or action.get("status") != "resolved":
                    extra = case["_fields"] if name == "Create" else [{"key": "comment", "label": "Comment", "type": "textarea", "readonly": False,
                                                                       "required": False, "options": [], "columns": [], "pega_component": None}]
                    if action.get("status") != "resolved":
                        b.note("Pega built-in", name, builtin(name)["handled"], builtin(name)["approach"])
            actions.append({"id": action["name"], "label": action.get("label") or action["name"],
                            "form": b.form(case["key"], action["name"], action.get("label") or label, action.get("screen"), extra)})
        if not actions:
            actions = [{"id": "Submit", "label": label, "form": b.form(case["key"], safe_id(label), label, None, case["_fields"])}]
        outcome = safe_id(f"action_{self.id}_{step['id']}") if len(actions) > 1 else None
        form = actions[0]["form"]
        if outcome:
            base = b.forms[form]
            form = safe_id(f"{form}_choose_{self.id}_{step['id']}")
            b.forms[form] = {**base, "id": form, "fields": base["fields"] + [{
                "key": outcome, "label": "Action", "type": "radio", "readonly": False, "required": True, "columns": [], "pega_component": "Action choice",
                "options": [{"value": a["id"], "label": a["label"]} for a in actions]}]}
            b.used.setdefault(outcome, "string")
            b.note("Assignment", label, "rebuilt", f"{len(actions)} actions: the task's form asks which one; other actions' fields are in their own forms.")
        routing = _assignment(step.get("assigned_to") or {})
        self._declare_assignee(routing)
        sla = step.get("sla") or {}
        node = self.add(step["id"], label, "user_task", assignment=routing, form=form, status=(step.get("shape") or {}).get("pyWorkStatus"),
                        sla=_sla({**sla, "name": sla.get("serviceLevelRule")}, label, "assignment"), outcome_variable=outcome, actions=actions)
        entry[step["id"]] = node
        pending.append((node, step, outcome))
        if routing["type"] == "work_queue":
            case["_queues"].add(routing["value"])
            b.note("Work Queue", routing["value"], "mapped", "Candidate group of the task.")
        elif routing["type"] == "user":
            case["_users"].add(routing["value"])
            b.note("Operator", routing["value"], "mapped", "Assignee of the task; create the user in the target.")
        elif routing["type"] == "custom_router":
            b.note("Assignment", label, "manual", f"Custom router {routing['value']!r}: assign the task in the target.")
        b.note("Assignment", label, "mapped", f"User task ({routing['type']}).")

    def _approval(self, step: dict, label: str, entry: dict, pending: list) -> None:
        """pxApproval: a user task that records approve or reject, then a gateway carrying out the configured outcome."""
        b, case, approval = self.b, self.case, step["approval"]
        outcome = safe_id(f"decision_{self.id}_{step['id']}")
        choice = {"key": outcome, "label": "Decision", "type": "radio", "readonly": False, "required": True, "columns": [], "pega_component": "Approve/Reject",
                  "options": [{"value": "approve", "label": "Approve"}, {"value": "reject", "label": "Reject"}]}
        shown = approval.get("screen") or {}
        screen = shown if shown.get("fields") or shown.get("includes") else None  # a screen may hold only nested screens
        form = b.form(case["key"], safe_id(f"approval_{self.id}_{step['id']}"), label, screen, [choice])
        approver = approval.get("approver")
        is_queue = "workbasket" in str(approval.get("approver_type") or "").lower().replace(" ", "")
        routing = {"type": "work_queue" if is_queue else "user", "value": approver} if approver and not approver.startswith(".") else \
                  {"type": "property", "value": variable_name(approver)} if approver else {"type": "custom_router", "value": approval.get("approver_type")}
        self._declare_assignee(routing)
        if routing["type"] in ("work_queue", "user"):
            case["_queues" if routing["type"] == "work_queue" else "_users"].add(approver)
        node = self.add(step["id"], label, "user_task", assignment=routing, form=form, status=None, sla=None, outcome_variable=outcome,
                        actions=[{"id": "approve", "label": "Approve", "form": form}, {"id": "reject", "label": "Reject", "form": form}])
        entry[step["id"]] = node
        gate = self.add(f"{node}_decision", "Approved?", "gateway")
        self.edge(node, gate)
        rejected = approval["on_reject"]
        status = str(rejected.get("metadata") or rejected.get("status") or "Resolved-Rejected")
        reject = self.add(f"{node}_rejected", "Set rejection status", "set_status", status=status)
        self.edge(gate, reject, {"tree": ["cmp", "==", outcome, "reject", False], "source": "approval rejected"})
        stage = rejected.get("stage")
        if stage and case["_stage_ids"].get(stage.get("stage_id")):
            jump = self.add(f"{node}_to_rejection", f"Go to {stage['stage']}", "jump", target=case["_stage_ids"][stage["stage_id"]])
            self.edge(reject, jump)
            self.edge(jump, "end")
            b.note("Pega built-in", "pxApproval", "rebuilt", f"Rejection goes to stage {stage['stage']} (matched by the name in the step's setting; confirm).")
        else:
            self.edge(reject, "end")
        onwards = gate
        if approval["on_approve"].get("status"):
            onwards = self.add(f"{node}_approved", "Set approval status", "set_status", status=str(approval["on_approve"]["status"]))
            self.edge(gate, onwards, default=True)
        pending.append((onwards, {**step, "next": [{**n, "condition": None} for n in step.get("next") or []]}, None))
        if str(approval.get("approval_type") or "Simple").lower() != "simple":
            b.note("Pega built-in", "pxApproval", "manual", f"{approval.get('approval_type')} approval: only one approval level was generated.")
        b.note("Pega built-in", "pxApproval", "rebuilt", builtin("pxApproval")["approach"])
        b.used.setdefault(outcome, "string")


def _build_case(b: _Builder, source: dict, key: str, data_model: list[dict]) -> dict:
    b.case_name, b.used = source["case_type"], {}
    stage_pages = source["stages"] + source["alternate_stages"]
    ids: dict[str, str] = {}
    for i, s in enumerate(stage_pages, 1):
        sid = safe_id(s.get("id") or f"STAGE{i}", "s")
        while sid in ids.values():
            sid += "_x"
        ids[s.get("id") or f"STAGE{i}"] = sid
    case: dict[str, Any] = {
        "key": key, "class_name": safe_id(key), "process_id": safe_id(f"case_{key}"), "name": source["case_type"], "pega_class": source["class"],
        "_stage_ids": ids, "_queues": set(), "_users": set(), "_fields": _case_fields(data_model, source["class"]),
    }
    flows: dict[str, dict] = {}
    by_rule: dict[str, str] = {}
    b.note("Case Type", source["case_type"], "mapped", f"Process {case['process_id']}.")

    def flow_for(proc: dict) -> str | None:
        rule = (proc.get("flow_rule") or {}).get("rule")
        if not rule:
            b.note("Process", str(proc.get("flow")), "manual", "The process's flow is not in the export.")
            return None
        if rule not in by_rule:
            flow_id = safe_id(f"flow_{key}_{proc.get('flow')}")
            while flow_id in flows:
                flow_id += "_x"
            by_rule[rule] = flow_id
            flows[flow_id] = _Flow(b, case, proc, flow_id).build()
            b.note("Flow", str(proc.get("flow")), "mapped", f"Flow {flow_id}.")
        return by_rule[rule]

    stages, optional = [], []
    primaries = [s for s in source["stages"]]
    for i, s in enumerate(stage_pages, 1):
        sid = ids[s.get("id") or f"STAGE{i}"]
        groups: list[list[dict]] = []
        for proc in s["processes"]:
            flow_id = flow_for(proc)
            if not flow_id:
                continue
            cond = proc.get("condition") or {}
            condition = None
            if str(cond.get("type") or "").lower() == "when" and (cond.get("when_rule") or cond.get("expression")):
                condition = b.condition(cond.get("when_rule"), source["class"], cond.get("expression"))
            item = {"flow": flow_id, "label": proc.get("label"), "condition": condition}
            if groups and str(proc.get("start") or "").upper() == "PARALLEL":
                groups[-1].append(item)
            else:
                groups.append([item])
            b.note("Process", str(proc.get("label")), "mapped", f"Runs in stage {s['name']}.")
        optional += [f for f in (flow_for(p) for p in s["optional_processes"]) if f]
        terminal = bool(s.get("is_terminal")) or str(s.get("transition") or "").lower() == "resolution"
        following = None
        if s["kind"] == "primary" and not terminal:
            position = primaries.index(s)
            if position + 1 < len(primaries):
                following = ids[primaries[position + 1].get("id") or f"STAGE{position + 2}"]
        if str((s.get("skip") or {}).get("type") or "").lower() == "when":
            b.note("Stage", s["name"], "manual", "The stage has a skip condition; add it as a gateway before the stage.")
        sla_named = next((rule for level in source["service_levels"]["stages"] if level["stage"] == s["name"] for rule in level.get("named") or []), None)
        stages.append({"id": sid, "name": s["name"], "kind": s["kind"], "terminal": terminal, "entry_status": s.get("entry_status"),
                       "resolution_status": s.get("resolution_status"), "next": following or "END", "groups": groups,
                       "sla": _sla(sla_named, s["name"], "stage")})
        b.note("Stage", s["name"], "mapped", f"{s['kind']} stage {sid}.")
    for proc in source.get("processes_outside_stages") or []:
        flow_id = flow_for(proc)
        if flow_id:
            optional.append(flow_id)
    # Subprocess nodes: point each at the flow of its rule when that flow was built.
    for flow in flows.values():
        for node in flow["nodes"]:
            if node["type"] == "subflow":
                node["flow"] = by_rule.get(node.pop("rule", None))
                if not node["flow"] or node["flow"] == flow["id"]:
                    node.update(type="service_task", job_type=b.service(kebab(node["name"]), "subprocess", node["name"], []), pega_name=node["name"])
                    node.pop("flow", None)
                    b.note("Flow", f"{flow['name']}: {node['name']}", "manual", "The subprocess's flow is not used by a stage; implement or attach it.")

    case_level = source["service_levels"]["case"]
    sla = _sla(case_level.get("rule") if case_level.get("applies") else None, f"{key} case", "case")
    b.note("SLA", sla["name"] if sla else source["case_type"], "mapped" if sla else "manual" if case_level.get("applies") is None else "mapped",
           "Case timers generated." if sla else case_level.get("why") or "No case service level.")
    variables = {name: {"name": name, "type": kind, "label": name} for name, kind in ENGINE_VARIABLES}
    for field in case["_fields"]:
        variables.setdefault(field["key"], {"name": field["key"], "type": "number" if field["type"] == "number" else
                                            "boolean" if field["type"] == "checkbox" else "string", "label": field["label"]})
        b.note("Property", field["key"], "mapped", "Process variable.")
    for name, kind in b.used.items():
        variables.setdefault(name, {"name": name, "type": kind, "label": name})
        if kind == "list":
            variables[name]["type"] = "list"
    for v in variables.values():
        v["default"] = False if v["type"] == "boolean" else 0 if v["type"] == "number" else [] if v["type"] == "list" else ""
    case.update(initial_stage=stages[0]["id"] if stages else "END", stages=stages, flows=list(flows.values()), variables=list(variables.values()),
                work_queues=sorted(case.pop("_queues")), users=sorted(case.pop("_users")), sla=sla,
                statuses=[s["value"] for s in source.get("statuses") or []], optional_flows=optional)
    for private in ("_stage_ids", "_fields"):
        case.pop(private)
    return case


def _unique_keys(case_types: list[dict]) -> list[str]:
    keys: list[str] = []
    for source in case_types:
        base = safe_id(str(source["class"]).split("-")[-1], "Case")
        base = base[0].upper() + base[1:]
        key, i = base, 2
        while key.lower() in (k.lower() for k in keys):
            key, i = f"{base}{i}", i + 1
        keys.append(key)
    return keys


def build_model(analysis: dict, decisions: list[dict] | None = None, skipped_decisions: list[dict] | None = None) -> dict:
    """The model from ``analysis_results.json``; ``decisions`` are DMN files (``{"id","name","file","dmn"}``, plus ``"review"`` when a
    person must resolve something first, see ``dmn_source.py``); ``skipped_decisions`` (``{"name","reason"}``) are noted, not modelled."""
    design = analysis.get("case_design") or {}
    records = (analysis.get("inventory") or {}).get("records") or []
    application = str((analysis.get("pega_application") or {}).get("application_name") or "")
    cases_in = design.get("case_types") or []
    if not application and cases_in:
        application = str(cases_in[0]["class"]).split("-Work")[0].split("-")[-1]
    slug = re.sub(r"[^a-z0-9]", "", application.lower()) or "pegaapp"
    if not slug[0].isalpha():
        slug = f"app{slug}"
    if slug in _RESERVED:  # a Java keyword or a Windows device name cannot be a package folder
        slug = f"{slug}app"
    builder = _Builder(design)
    cases = [_build_case(builder, source, key, design.get("data_model") or []) for source, key in zip(cases_in, _unique_keys(cases_in))]
    builder.case_name = ""
    connectors, notifications = [], []
    for r in records:
        cls, props = str(r.get("instance_class") or "").upper(), r.get("properties") or {}
        name = str(r.get("rule_name") or "")
        if cls.startswith("RULE-CONNECT-"):
            continue
        elif cls in ("RULE-NOTIFICATION", "RULE-OBJ-CORR"):
            row = {"name": name, "kind": "notification" if cls == "RULE-NOTIFICATION" else "correspondence"}
            if row not in notifications:
                notifications.append(row)
                builder.note("Notification", name, "stub", "Send it from a worker or mail service.")
    for source in design.get("connectors") or []:
        settings = source.get("settings") or {}
        url = settings.get("pyResourcePath") or settings.get("pyEndPointURL") or ""
        connectors.append({"name": source["name"], "type": source["type"], "url": url if isinstance(url, str) else "", "settings": settings})
        builder.note("Connector", source["name"], "stub", f"{source['type']} connector: implement the client from its settings; supply credentials "
                                                          "in the target (the export holds only the authentication profile's name).")
    activities = [{"name": a["name"], "class_name": a["class"], "logic": [line for s in a["steps"] for line in step_lines(s)]}
                  for a in design.get("activities") or []]
    for decision in decisions or []:
        if decision.get("review"):
            builder.note("Decision Table", decision["name"], "manual", f"{decision['file']}: not deployed, resolve first: " + "; ".join(decision["review"][:3]))
        else:
            builder.note("Decision Table", decision["name"], "mapped", f"{decision['file']}")
    for skipped in skipped_decisions or []:
        builder.note("Decision Table", skipped["name"], "manual", f"Not converted: {skipped['reason']}.")
    version = analysis.get("pega_version") or {}
    # Everything an engine may read as text is made inert. Comment-only evidence (service todo lines, activities, connector settings)
    # is already safe for where it goes and stays as the export states it.
    cases, forms = inert(cases), inert(list(builder.forms.values()))
    services = [{**inert({k: v for k, v in s.items() if k != "todo"}), "todo": s["todo"]} for s in builder.services.values()]
    return {
        "application": {"name": application or slug, "slug": slug, "java_package": f"com.migrated.{slug}",
                        "pega_version": version.get("display"), "pega_line": version.get("line")},
        "cases": cases, "forms": forms, "services": services,
        "decisions": decisions or [], "connectors": connectors, "notifications": notifications, "activities": activities,
        "data_types": [{"name": safe_id(g["class"].split("-")[-1], "Data"), "class_name": g["class"],
                        "fields": [{"name": variable_name(p["name"]), "type": p.get("type") or p.get("mode"), "label": p.get("label")} for p in g["properties"]]}
                       for g in design.get("data_model") or []],
        "mapping": builder.mapping,
    }
