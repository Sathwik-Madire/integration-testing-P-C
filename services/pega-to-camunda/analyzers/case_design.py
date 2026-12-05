"""Case design: the whole life cycle of every case type in the export, read from the decoded records.

For each case type: its stages in order (primary and alternate), each stage's processes, each process's flow and that flow's steps in
order, each step's actions and the screen (view or section) each action shows with its fields, the statuses, and the service levels at
case, stage, process and step level with the one that actually applies. Plus every screen and every data property of the export.

How it reads:

* Only the structural decoder's trees (``decoded_tree``, ``parsers/pr7d.py``) are read, never bytes, and every value is read by its
  property name. Nothing branches on the Pega version: a property a release does not write is simply absent, and every other property of
  a stage, process or case type is kept verbatim under ``settings`` so nothing the record holds is dropped.
* Rules are linked by name the way Pega's case designer names them (``pyFlowName``, ``pyViewReference``, ``pyActionName``...). A name is
  resolved in the case's own class first, then up its class name (``A-B-C`` then ``A-B`` then ``A``). A name found nowhere in the export
  is reported ``not_in_export`` (usually a Pega platform rule such as the standard ``Create`` action), never guessed. A name found only
  in several unrelated classes is reported ``ambiguous`` with the candidates.
* When a rule was saved several times, the latest save is used (``chosen_by``); history snapshots are skipped.
"""

from __future__ import annotations

import html
import json
import re
from pathlib import Path
from typing import Any

from parsers.operations import rule_sla_facts

CASE_DESIGN_VERSION = "1.0"
MAX_VIEW_DEPTH = 8


# --------------------------------------------------------------------------- record index
def _scalars(tree: Any) -> dict[str, str]:
    """The text properties of a page. A property that is not text in this export is treated as not stated, never as a crash."""
    return {k: v for k, v in tree.items() if isinstance(v, str)} if isinstance(tree, dict) else {}


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _pages(value: Any) -> list[dict]:
    """A page list as a list of pages (a single embedded page counts as a list of one)."""
    if isinstance(value, list):
        return [p for p in value if isinstance(p, dict)]
    return [value] if isinstance(value, dict) else []


class _Index:
    def __init__(self, records: list[dict]):
        best: dict[str, tuple[str, dict]] = {}
        for r in records or []:
            cls = str(r.get("instance_class") or "").upper()
            if not isinstance(r.get("decoded_tree"), dict) or cls.startswith("HISTORY-"):
                continue
            key = str(r.get("instance_key") or "").strip().upper()
            base, _, stamp = key.partition(" #")
            if base and (base not in best or stamp >= best[base][0]):
                best[base] = (stamp, r)
        self.records = [r for _s, r in best.values()]
        self.by_name: dict[tuple[str, str], list[dict]] = {}
        for r in self.records:
            name = self.name_of(r)
            if name:
                self.by_name.setdefault((str(r["instance_class"]).upper(), name.upper()), []).append(r)
        # Class rules: the directed parent each one states.
        self.parents: dict[str, str] = {}
        for r in records or []:
            if str(r.get("instance_class") or "").upper() == "RULE-OBJ-CLASS":
                props = r.get("properties") or {}
                name, parent = props.get("pyClassName"), props.get("pyDerivesFrom")
                if isinstance(name, str) and isinstance(parent, str):
                    self.parents[name.upper()] = parent.upper()

    def ancestors(self, cls: str) -> list[str]:
        """``cls`` and the classes it inherits from, nearest first: name (pattern) parents, then the directed parents the export's class
        rules state, then ``Work-`` for work classes and ``@baseclass``, which every class inherits from."""
        cls = cls.upper() if isinstance(cls, str) else ""
        parts = [p for p in cls.split("-") if p]
        chain = [cls] + ["-".join(parts[:i]) for i in range(len(parts) - 1, 0, -1)]
        queue = list(chain)
        while queue:
            parent = self.parents.get(queue.pop(0))
            if parent and parent not in chain:
                chain.append(parent)
                queue.append(parent)
        if "-WORK-" in f"{cls}-":
            chain.append("WORK-")
        chain.append("@BASECLASS")
        return list(dict.fromkeys(c for c in chain if c))

    @staticmethod
    def name_of(r: dict) -> str:
        t = r["decoded_tree"]
        return str(t.get("pyRuleName") or t.get("pyPropertyName") or r.get("rule_name") or "").strip()

    @staticmethod
    def class_of(r: dict) -> str:
        return str(r["decoded_tree"].get("pyClassName") or r.get("class_name") or "").strip()

    def of_class(self, rule_class: str) -> list[dict]:
        return [r for r in self.records if str(r.get("instance_class") or "").upper() == rule_class]

    def resolve(self, rule_class: str, name: str | None, context_class: str) -> dict:
        """Find rule ``name`` of ``rule_class`` the way inheritance by class name would, without guessing."""
        if not name or not isinstance(name, str):
            return {"status": "not_named"}
        found = self.by_name.get((rule_class, name.strip().upper()), [])
        if not found:
            return {"status": "not_in_export", "name": name,
                    "note": "No rule of this name is in the export; it is most likely a Pega platform rule or one from another application."}
        for depth, ancestor in enumerate(self.ancestors(context_class)):
            hits = [r for r in found if self.class_of(r).upper() == ancestor]
            if hits:
                return {"status": "resolved", "name": name, "record": hits[0], "resolved_in": self.class_of(hits[0]),
                        "how": "same class" if depth == 0 else "inherited"}
        if len(found) == 1:
            return {"status": "resolved", "name": name, "record": found[0], "resolved_in": self.class_of(found[0]),
                    "how": "only rule of this name in the export (its class is not an ancestor by name; check the class hierarchy)"}
        return {"status": "ambiguous", "name": name, "candidates": sorted(self.class_of(r) for r in found)}


def _ref(res: dict) -> dict:
    """A resolution as reported (the record itself replaced by its key)."""
    out = {k: v for k, v in res.items() if k != "record"}
    if res.get("record"):
        out["rule"] = res["record"].get("instance_key")
        out["chosen_by"] = "latest save of this rule in the export"
    return out


# --------------------------------------------------------------------------- screens
def _strip_label(label: Any, idx: _Index, context_class: str) -> str | None:
    if not isinstance(label, str):
        return None
    if label.startswith("@L "):
        return label[3:]
    if label.startswith("@FL "):
        prop = label[4:].lstrip(".")
        res = idx.resolve("RULE-OBJ-PROPERTY", prop, context_class)
        if res.get("record"):
            return str(res["record"]["decoded_tree"].get("pyLabel") or prop)
        return prop
    return label


def _options(prop: str, idx: _Index, context_class: str) -> list[dict] | None:
    """The values a property offers (its prompt list), for radio buttons and drop-downs."""
    res = idx.resolve("RULE-OBJ-PROPERTY", prop.lstrip("."), context_class)
    if not res.get("record"):
        return None
    rows = _pages(res["record"]["decoded_tree"].get("pyPromptTableList"))
    out = [{"value": r.get("pyStandardValue"), "label": r.get("pyLocalizedValue") or r.get("pyStandardValue")} for r in rows if r.get("pyStandardValue")]
    return out or None


def _behaviors(cell: Any, out: list) -> None:
    """What a control does when used (its event behaviors), in order."""
    if isinstance(cell, dict):
        if cell.get("pxObjClass") == "Embed-Control-Mode-Behaviors":
            out.append({k: cell[k] for k in ("pyActionLabel", "pyEvent", "pyUIElement") if isinstance(cell.get(k), str)})
        for v in cell.values():
            _behaviors(v, out)
    elif isinstance(cell, list):
        for v in cell:
            _behaviors(v, out)


def _view_screen(view: dict, idx: _Index, depth: int, seen: set) -> dict:
    tree = view["decoded_tree"]
    view_class = _Index.class_of(view)
    raw = tree.get("pxViewMetadata")
    out: dict[str, Any] = {"kind": "view", "name": _Index.name_of(view), "class": view_class, "label": _scalars(tree).get("pyLabel"),
                           "view_type": _scalars(tree).get("pxViewType"), "rule": view.get("instance_key"), "fields": [], "includes": []}
    try:
        meta = json.loads(html.unescape(raw)) if isinstance(raw, str) else None
    except ValueError:
        meta = None
    if not isinstance(meta, dict):
        out["note"] = "The view has no readable layout metadata (pxViewMetadata)."
        return out
    out["template"] = (meta.get("config") or {}).get("template")

    def walk(node: Any, region: str | None) -> None:
        if isinstance(node, list):
            for n in node:
                walk(n, region)
            return
        if not isinstance(node, dict):
            return
        cfg = node.get("config") if isinstance(node.get("config"), dict) else {}
        ntype = str(node.get("type") or "")
        if ntype == "Region":
            region = node.get("name") or region
        value = cfg.get("value") if isinstance(cfg.get("value"), str) else cfg.get("referenceList")  # a table's field is its list
        if ntype.lower() == "reference" and isinstance(cfg.get("name"), str):
            # The reference names the class its view belongs to (a page's own data class); without one it is this view's class.
            ref_class = cfg.get("ruleClass")
            ref_class = ref_class if isinstance(ref_class, str) and ref_class and not ref_class.startswith("@") else view_class
            out["includes"].append(_include(cfg["name"], ref_class, idx, depth, seen, region, cfg))
        elif isinstance(value, str) and value.startswith("@P "):
            out["fields"].append({
                "property": value[3:], "component": ntype or None, "label": _strip_label(cfg.get("label"), idx, view_class),
                "region": region, "read_only": cfg.get("readOnly"), "required": cfg.get("required"),
                "options": _options(value[3:], idx, view_class),
                "config": {k: v for k, v in cfg.items() if k not in ("value", "label")},
            })
        walk(node.get("children"), region)
        for key, sub in cfg.items():  # tables and data references keep their columns in the config (presets, detailsDisplay...)
            if isinstance(sub, (list, dict)):
                walk(sub, f"{region} / {key}" if region else key)

    out["config"] = {k: v for k, v in (meta.get("config") or {}).items() if isinstance(v, (str, bool, int, float))}
    walk(meta.get("children"), None)
    root = meta.get("config") if isinstance(meta.get("config"), dict) else {}
    listed = root.get("referenceList")
    if isinstance(listed, str) and listed.startswith("@P ") and root.get("children"):  # a table view (list of records)
        if isinstance(root.get("contextClass"), str):
            view_class = root["contextClass"]  # column labels belong to the listed records' class
        out["fields"].insert(0, {
            "property": listed[3:], "component": "SimpleTable", "label": _strip_label(root.get("heading") or root.get("targetClassLabel"), idx, view_class),
            "region": None, "read_only": str(root.get("renderMode")).lower() == "readonly", "required": None, "options": None, "config": {}})
        walk(root["children"], None)
    return out


def _cells(tree: Any, out: list) -> None:
    """Every layout cell (a page with ``pyCellId``) of a section or flow action, in order."""
    if isinstance(tree, dict):
        if "pyCellId" in tree:
            out.append(tree)
        for v in tree.values():
            _cells(v, out)
    elif isinstance(tree, list):
        for v in tree:
            _cells(v, out)


def _cell_screen(name: str, kind: str, rec: dict, tree: dict, idx: _Index, depth: int, seen: set) -> dict:
    ctx = _Index.class_of(rec)
    out: dict[str, Any] = {"kind": kind, "name": name, "class": ctx, "label": _scalars(tree).get("pyLabel"), "rule": rec.get("instance_key"),
                           "fields": [], "includes": []}
    cells: list[dict] = []
    _cells(tree, cells)
    for cell in cells:
        value, include = cell.get("pyValue"), cell.get("pyInclude")
        control = cell.get("pyControlDisplayTitle") or cell.get("pyLabelFor")
        control = control.strip() if isinstance(control, str) else None
        if isinstance(include, str) and include:
            out["includes"].append(_include(include, cell.get("pyUsingPageClass") or ctx, idx, depth, seen, None, _scalars(cell)))
        elif str(control or "").lower() in ("button", "link", "icon"):
            actions: list[dict] = []
            _behaviors(cell, actions)
            label = next((a.get("pyActionLabel") for a in actions if a.get("pyActionLabel")), None)
            out.setdefault("buttons", []).append({"component": control, "label": label, "actions": actions})
        elif isinstance(value, str) and value.startswith("."):
            out["fields"].append({
                "property": value, "component": cell.get("pyType"), "control": control, "options": _options(value, idx, ctx),
                "read_only": cell.get("pyReadOnly"), "required": cell.get("pyRequired"),
                "config": {k: v for k, v in _scalars(cell).items() if k not in ("pyValue",)},
            })
        elif cell.get("pyType") == "LABEL" and isinstance(value, str):
            out.setdefault("labels", []).append(value)
    return out


def _include(name: str, context_class: str, idx: _Index, depth: int, seen: set, region: str | None, cfg: dict) -> dict:
    """A screen nested in another one: a view first, then a section, of that name."""
    entry: dict[str, Any] = {"name": name, "region": region}
    if depth >= MAX_VIEW_DEPTH:
        entry["note"] = f"Not expanded: nesting deeper than {MAX_VIEW_DEPTH}."
        return entry
    for rule_class in ("RULE-UI-VIEW", "RULE-HTML-SECTION"):
        res = idx.resolve(rule_class, name, context_class)
        if res.get("record"):
            key = res["record"].get("instance_key")
            if key in seen:
                entry["note"] = "Already shown above (the screen includes itself)."
                return entry
            entry["screen"] = screen_of(res["record"], idx, depth + 1, seen | {key})
            return entry
    entry.update(_ref(idx.resolve("RULE-UI-VIEW", name, context_class)))
    entry["config"] = {k: v for k, v in cfg.items() if isinstance(v, (str, bool, int, float))}
    return entry


def screen_of(rec: dict, idx: _Index, depth: int = 0, seen: set | None = None) -> dict:
    seen = seen or {rec.get("instance_key")}
    cls = str(rec.get("instance_class") or "").upper()
    if cls == "RULE-UI-VIEW":
        return _view_screen(rec, idx, depth, seen)
    return _cell_screen(_Index.name_of(rec), "section" if cls == "RULE-HTML-SECTION" else "harness", rec, rec["decoded_tree"], idx, depth, seen)


def _action(name: str, context_class: str, idx: _Index) -> dict:
    """A flow action and the screen it shows: its view (``pyViewReference``), or its own layout and sections."""
    res = idx.resolve("RULE-OBJ-FLOWACTION", name, context_class)
    out: dict[str, Any] = {"name": name, **{k: v for k, v in _ref(res).items() if k != "name"}}
    rec = res.get("record")
    if not rec:
        return out
    tree = _scalars(rec["decoded_tree"])
    out["label"] = tree.get("pyLabel")
    out["local_action_activity"] = tree.get("pyLocalActionActivity")
    view_name = tree.get("pyViewReference")
    if view_name:
        view = idx.resolve("RULE-UI-VIEW", view_name, _Index.class_of(rec))
        out["screen"] = screen_of(view["record"], idx) if view.get("record") else {"kind": "view", "name": view_name, **_ref(view)}
    else:
        out["screen"] = _cell_screen(name, "flow_action", rec, rec["decoded_tree"], idx, 0, {rec.get("instance_key")})
    out["settings"] = _scalars(tree)
    return out


# --------------------------------------------------------------------------- flows and steps
def _unquote(value: Any) -> str:
    return str(value or "").strip().strip('"')


def _routing(shape: dict, params: dict) -> dict:
    """Who an assignment goes to, from the shape's own routing settings: a work queue, a user, the case creator, a property that holds the
    user, whoever is working the case, or a custom router. Nothing is assumed beyond what the shape states."""
    router = shape.get("pyRouterProp") if isinstance(shape.get("pyRouterProp"), dict) else {}
    router_name = router.get("pyImplementation")
    rparams = router.get("pyCallParams") if isinstance(router.get("pyCallParams"), dict) else {}
    route_to = str(shape.get("pyRouteTo") or "")
    kind_text = f"{route_to} {shape.get('pyImplementation')} {router_name}".lower()
    queue = _unquote(shape.get("pyWorkBasket") or rparams.get("Workbasket") or rparams.get("WorkBasket") or params.get("Workbasket"))
    operator = _unquote(shape.get("pyOperator") or shape.get("pyOperatorToAssign") or rparams.get("Operator") or rparams.get("OperatorID"))
    out: dict[str, Any] = {"queue_type": shape.get("pyImplementation"), "route_to": route_to or None, "router": router_name,
                           "router_parameters": {k: v for k, v in rparams.items() if isinstance(v, str)} or None}
    if "workbasket" in kind_text and queue:
        out.update(type="work_queue", work_queue=queue)
    elif route_to.lower() == "current operator" or operator == "pxRequestor.pxUserIdentifier":
        out.update(type="current_user")
    elif operator.lstrip(".") == "pxCreateOperator":
        out.update(type="case_creator")
    elif operator.startswith("."):
        out.update(type="property", property=operator.lstrip("."))
    elif operator:
        out.update(type="user", user=operator)
    elif router.get("pyIsCustomRouter") == "true" or (router_name and router_name.lower() != "toworklist"):
        out.update(type="custom_router")
    else:
        out.update(type="current_user", note="The shape names nobody; Pega leaves the work with the person processing the case.")
    return out


def _routing_text(r: dict) -> str:
    return {"work_queue": f"work queue `{r.get('work_queue')}`", "case_creator": "the person who created the case",
            "current_user": "the current user", "property": f"the user named in `.{r.get('property')}`", "user": f"user `{r.get('user')}`",
            "custom_router": f"custom router `{r.get('router')}`"}.get(r.get("type"), "not stated")


def _stage_ref(target: str, stages: list[dict]) -> dict:
    wanted = _unquote(target).lower()
    for st in map(_scalars, stages):
        if wanted and wanted in (str(st.get("pyStageID") or "").lower(), str(st.get("pyStageName") or "").lower()):
            return {"status": "resolved", "stage_id": st.get("pyStageID"), "stage": st.get("pyStageName")}
    return {"status": "target_is_a_property" if wanted.startswith(".") else "unknown_stage", "target": target}


JUMPS = {"pxchangetospecifiedstage": "stage", "pxchangetopreviousstage": "previous", "pxchangetonextstage": "next"}


def _link_special_steps(case: dict, stage_pages: list[dict], case_class: str, idx: _Index) -> None:
    """Resolve every stage jump to its stage and expand every approval step from its own parameters (approver, screen, outcomes)."""
    for stage in case["stages"] + case["alternate_stages"]:
        for proc in stage["processes"] + stage["optional_processes"]:
            for step in proc.get("steps") or []:
                impl = str((step.get("shape") or {}).get("pyImplementation") or "")
                params = step.get("parameters") or {}
                kind = JUMPS.get(impl.lower())
                if kind:
                    jump: dict[str, Any] = {"kind": kind}
                    if kind == "stage":
                        jump.update(_stage_ref(params.get("TargetStage") or "", stage_pages))
                    else:
                        jump["status"] = "resolved_at_run_time"
                    step["jump"] = jump
                if impl.lower() != "pxapproval":
                    continue
                approver = _unquote(params.get("OperatorID") or params.get("WorkBasket"))
                approval: dict[str, Any] = {
                    "approval_type": params.get("StepApprovalType"), "approver_type": params.get("ApproverType"), "approver": approver or None,
                    "on_approve": {"action": params.get("ApprovalAction"), "status": params.get("ApprovalStatus"), "metadata": params.get("ApprovalMetaData")},
                    "on_reject": {"action": params.get("RejectionAction"), "status": params.get("RejectionStatus"), "metadata": params.get("RejectionMetaData")},
                    "parameters": params,
                }
                target = _stage_ref(params.get("RejectionStatus") or "", stage_pages)
                if target["status"] == "resolved":
                    approval["on_reject"]["stage"] = {**target, "how": "the rejection setting names this stage; confirm in the application"}
                section = _unquote(params.get("pyApprovalSectionName"))
                if section:
                    approval["screen"] = {"name": section, "status": "not_in_export"}
                    for rule_class in ("RULE-UI-VIEW", "RULE-HTML-SECTION"):
                        res = idx.resolve(rule_class, section, case_class)
                        if res.get("record"):
                            approval["screen"] = screen_of(res["record"], idx)
                            break
                step["approval"] = approval


# Names whose values are credentials: reported as present, never copied out of the export.
_SECRET = re.compile(r"passw(or)?d|passwd|pwd$|passphrase|secret|(access|auth|bearer|refresh|api|session|id)[_-]?(token|key)|private[_-]?key"
                     r"|credential(?!type)|authorization|^cookie$|set-cookie|signature(?!.*method)", re.I)
# Properties that name another property, a header or a parameter, and the properties that then hold its value.
_NAME_KEYS = ("PropertiesName", "pyParameterName", "pyParametersParamName", "pyHeaderName", "pyName", "name", "key")
_VALUE_KEYS = ("PropertiesValue", "pyMapFromKey", "pyMapToKey", "pyParameterValue", "pyParametersParamValue", "pyHeaderValue", "pyValue", "value")
# Credentials written inside a longer text: a URL's user part and secret query values, an Authorization value, a quoted value in code.
_IN_TEXT = (
    (re.compile(r"(?<=://)[^/\s\"'@]+@"), "<redacted>@"),
    (re.compile(r"([?&;](?:[\w-]*(?:token|key|secret|passw(?:or)?d|pwd|signature|sig|auth)[\w-]*)=)[^&;\s\"']+", re.I), r"\1<redacted>"),
    (re.compile(r"\b(Bearer|Basic)\s+(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=])[A-Za-z0-9._~+/=-]{8,}"), r"\1 <redacted>"),
    # a quoted value assigned to a credential name, in code or configuration text
    (re.compile(r'((?:passw(?:or)?d|passwd|pwd|passphrase|secret|token|api[_-]?key|authorization|private[_-]?key|credential)\w*'
                r'["\']?\s*(?:\+?=|:|,)\s*)"(?:[^"\\\n]|\\.)*"', re.I), r'\1"<redacted>"'),
    # the value passed beside a credential header name: setHeader("Authorization", "...")
    (re.compile(r'(\(\s*"[\w-]*(?:passw(?:or)?d|secret|token|api-?key|authorization|cookie)[\w-]*"\s*,\s*)"(?:[^"\\\n]|\\.)*"', re.I),
     r'\1"<redacted>"'),
)
# Editor bookkeeping inside a rule page, not part of what the rule does.
_EDITOR_KEYS = {"pyStepsParamUI", "pyExpressionGadget", "pyTempPlaceHolder", "pyExpanded"}


def redact_text(text: str) -> str:
    for pattern, replacement in _IN_TEXT:
        text = pattern.sub(replacement, text)
    return text


def settings_of(value: Any, name: str = "") -> Any:
    """The part of a rule page that states behaviour: Pega bookkeeping and editor metadata dropped, empty values dropped, secrets redacted.
    This covers names that are recognised as credentials; a secret stored under an unrelated name cannot be told apart from data."""
    if name and _SECRET.search(name) and value not in (None, "", {}, []) and not name.endswith(("Type", "Selection", "Mode")):
        return "<redacted>"
    if isinstance(value, dict):
        names_a_secret = any(isinstance(value.get(k), str) and _SECRET.search(value[k]) for k in _NAME_KEYS)
        out = {}
        for key, item in value.items():
            if key.startswith(("px", "pz")) or key in _EDITOR_KEYS or (key.startswith("pyParametersParam") and key not in _VALUE_KEYS + _NAME_KEYS):
                continue
            cleaned = "<redacted>" if names_a_secret and key in _VALUE_KEYS and item not in (None, "") else settings_of(item, key)
            if cleaned not in (None, "", {}, []):
                out[key] = cleaned
        return out
    if isinstance(value, list):
        return [c for c in (settings_of(item) for item in value) if c not in (None, "", {}, [])]
    return redact_text(value) if isinstance(value, str) else value


def _activity_steps(rec: dict) -> list[dict]:
    """Every step of an activity, in order, with what it states: the method, the page it works on, its property assignments, its call
    parameters, its preconditions and loop, and any inline Java. This is what a developer (or a translator) has to reimplement."""
    steps = []
    for p in _pages(rec["decoded_tree"].get("pySteps")):
        assignments, arguments = [], []
        for item in _pages(p.get("pyParamArray")):
            cleaned = settings_of(item)
            if not isinstance(cleaned, dict) or not cleaned:
                continue
            if "PropertiesName" in cleaned:
                assignments.append({"to": cleaned["PropertiesName"], "from": cleaned.get("PropertiesValue")})
            else:
                arguments.append(cleaned)
        conditions = []
        for key in ("pyStepsPreCondParams", "pyStepsTransParams"):
            for page in _pages(p.get(key)):
                stated = {k: v for k, v in (settings_of(page) or {}).items() if not k.endswith(("WhenTrue", "WhenFalse"))}
                if stated:
                    conditions.append({"kind": "precondition" if key == "pyStepsPreCondParams" else "transition", **stated})
        text = _scalars(p)
        step = {
            "method": text.get("pyStepsActivityName"), "page": text.get("pyStepsStepPage"),
            "description": text.get("pyStepsDescription") or text.get("pyStepsDesc"), "assignments": assignments, "arguments": arguments,
            "parameters": settings_of(_dict(p.get("pyStepsCallParams"))), "conditions": conditions,
            "loop": settings_of(_dict(p.get("pyStepsRepeatDef"))), "java": redact_text(text.get("pyStepsJavaSource") or ""),
        }
        steps.append({k: v for k, v in step.items() if v not in (None, "", {}, [])})
    return steps


def _integrations(idx: _Index) -> tuple[list[dict], list[dict]]:
    """Every activity with its steps, and every connector with its settings."""
    activities = [{"name": _Index.name_of(r), "class": _Index.class_of(r), "rule": r.get("instance_key"), "steps": _activity_steps(r)}
                  for r in idx.records if str(r.get("instance_class") or "").upper() == "RULE-OBJ-ACTIVITY"]
    skip = {"pyClassName", "pyRuleName", "pyRuleSet", "pyRuleSetVersion", "pyLabel", "pyDescription", "pyXMLSignature", "pyRuleAvailable",
            "pyPreviousValues", "pyWarnings"}
    connectors = [{"name": _Index.name_of(r), "type": str(r["instance_class"]).upper().removeprefix("RULE-CONNECT-").lower(),
                   "class": _Index.class_of(r), "rule": r.get("instance_key"),
                   "settings": {k: v for k, v in settings_of(r["decoded_tree"]).items() if k not in skip}}
                  for r in idx.records if str(r.get("instance_class") or "").upper().startswith("RULE-CONNECT-")]
    order = lambda item: (str(item["class"]), str(item["name"]))  # noqa: E731
    return sorted(activities, key=order), sorted(connectors, key=order)


def _steps(flow_rec: dict, graphs: dict, idx: _Index) -> dict:
    graph = graphs.get((str(flow_rec["decoded_tree"].get("pyRuleName") or _Index.name_of(flow_rec)).upper(), _Index.class_of(flow_rec).upper()))
    if not graph:
        return {"steps": [], "note": "The flow's shapes were not decoded into a workflow graph."}
    nodes = {n["id"]: n for n in graph.get("nodes") or [] if isinstance(n, dict) and n.get("id")}
    out_edges: dict[str, list[dict]] = {}
    for e in graph.get("transitions") or graph.get("edges") or []:
        if isinstance(e, dict):
            out_edges.setdefault(e.get("from"), []).append(e)
    order, queue = [], [n for n in nodes if nodes[n].get("type") == "start"] or list(nodes)[:1]
    while queue:  # breadth first from the start shape, so steps read in the order they run
        nid = queue.pop(0)
        if nid in order or nid not in nodes:
            continue
        order.append(nid)
        queue.extend(e.get("to") for e in out_edges.get(nid, []))
    reached = set(order)
    order += [n for n in nodes if n not in reached]
    flow_class = _Index.class_of(flow_rec)
    shapes = _dict(_dict(flow_rec["decoded_tree"].get("pyModelProcess")).get("pyShapes"))
    steps = []
    for nid in order:
        n = nodes[nid]
        ops = n.get("operations") or {}
        shape = _scalars(shapes.get(nid) or {})
        step: dict[str, Any] = {"id": nid, "type": n.get("type"), "label": n.get("display_name") or n.get("name"),
                                "reachable_from_start": nid in reached}
        full = shapes.get(nid) if isinstance(shapes.get(nid), dict) else {}
        params = {k: v for k, v in full["pyCallParams"].items() if isinstance(v, str)} if isinstance(full.get("pyCallParams"), dict) else {}
        if params:
            step["parameters"] = params
        if n.get("type") == "assignment":
            step["assigned_to"] = _routing(full, params)  # pyImplementation is the queue type here (WorkList, WorkBasket), not a rule
        elif shape.get("pyImplementation"):
            # What the shape runs: a subprocess's flow, a utility's activity, ... (px*/pz* names are Pega platform rules).
            impl = shape["pyImplementation"]
            rule_class = {"subprocess": "RULE-OBJ-FLOW", "activity": "RULE-OBJ-ACTIVITY"}.get(str(n.get("type")))
            res = idx.resolve(rule_class, impl, flow_class) if rule_class else {}
            step["runs"] = {"name": impl, "platform_rule": impl.lower().startswith(("px", "pz")),
                            **{k: v for k, v in _ref(res).items() if k != "name"}}
            if res.get("record") and rule_class == "RULE-OBJ-ACTIVITY":
                step["runs"]["logic"] = _activity_steps(res["record"])
        if shape:
            step["shape"] = shape
        if ops.get("sla"):
            step["sla"] = ops["sla"]
        if ops.get("routing"):
            step["routing"] = ops["routing"]
        nexts, actions = [], []
        for e in out_edges.get(nid, []):
            cond = e.get("condition") if isinstance(e.get("condition"), dict) else None
            target = nodes.get(e.get("to")) or {}
            nexts.append({"to": e.get("to"), "to_label": target.get("display_name") or target.get("name"), "condition": cond})
            if cond and str(cond.get("type") or "").lower() == "action" and cond.get("when"):
                if cond["when"] not in [a["name"] for a in actions]:
                    actions.append(_action(cond["when"], flow_class, idx))
        step["next"] = nexts
        if actions:
            step["actions"] = actions
        steps.append(step)
    return {"steps": steps, "topology_status": graph.get("topology_status")}


def _process(page: dict, order: int, case_class: str, idx: _Index, graphs: dict, flow_sla: dict) -> dict:
    text = _scalars(page)
    flow_name = text.get("pyFlowName")
    res = idx.resolve("RULE-OBJ-FLOW", flow_name, case_class)
    proc: dict[str, Any] = {
        "order": order, "label": (text.get("pyLabel") or text.get("pyFlowLabel") or flow_name or "").strip() or None, "flow": flow_name,
        "start": text.get("pyStartType"),
        "condition": {k: v for k, v in {
            "type": text.get("pySkipOrAllowType"), "when_rule": text.get("pyWhenToSkip") or text.get("pyStartWhen"),
            "expression": text.get("pyExpressionToSkipOrAllow"), "readable": text.get("pyLabelRef")}.items() if v} or None,
        "launch_on_reentry": text.get("pyLaunchOnReentry"), "sla_setting": text.get("pySLAType"),
        "flow_rule": _ref(res), "settings": _scalars(page),
    }
    if res.get("record"):
        proc.update(_steps(res["record"], graphs, idx))
        if flow_sla.get(res["record"].get("instance_key")):
            proc["flow_sla"] = flow_sla[res["record"]["instance_key"]]
    return proc


def _stage(page: dict, order: int, kind: str, case_class: str, idx: _Index, graphs: dict, flow_sla: dict) -> dict:
    sla_named = {k: v for k, v in _scalars(page).items() if k != "pySLAType" and ("sla" in k.lower() or "servicelevel" in k.lower())}
    text = _scalars(page)
    return {
        "order": order, "kind": kind, "id": text.get("pyStageID"), "name": text.get("pyStageName"),
        "is_creation_stage": text.get("pyIsInitializationStage") == "true", "is_terminal": text.get("pyIsTerminalStage") == "true",
        "entry_status": text.get("pyStageEntryStatus"), "resolution_status": text.get("pyStageWorkStatus"),
        "transition": text.get("pyStageTransition"),
        "skip": {k: v for k, v in {"type": text.get("pySkipOrAllowType"), "when_rule": text.get("pyWhenToSkip"),
                                   "expression": text.get("pyExpressionToSkipOrAllow")}.items() if v} or None,
        "sla_setting": text.get("pySLAType"), "sla_named": sla_named or None,
        "processes": [_process(p, i, case_class, idx, graphs, flow_sla) for i, p in enumerate(_pages(page.get("pyProcesses")), 1)],
        "optional_processes": [_process(p, i, case_class, idx, graphs, flow_sla) for i, p in enumerate(_pages(page.get("pyOptionalProcesses")), 1)],
        "local_actions": [{"name": a.get("pyActionName"), "label": a.get("pyActionLabel")} for a in map(_scalars, _pages(page.get("pyLocalActions")))],
        "required_attachments": [_scalars(a) for a in _pages(page.get("pyRequiredCategories")) if len(_scalars(a)) > 1],
        "child_cases": {k: v for k, v in {"resolve_with_stage": text.get("pyResolveChildCases"),
                                          "status": text.get("pyChildCaseStatus")}.items() if v} or None,
        "settings": _scalars(page),
    }


# --------------------------------------------------------------------------- service levels
def _sla_rule(name: str | None, context_class: str, idx: _Index, sla_by_key: dict) -> dict:
    res = idx.resolve("RULE-OBJ-SERVICELEVEL", (name if isinstance(name, str) else "").strip().strip('"') or None, context_class)
    out = _ref(res)
    if res.get("record"):
        facts = sla_by_key.get(res["record"].get("instance_key")) or {}
        out.update({k: facts.get(k) for k in ("goal", "deadline", "passedDeadline", "urgency", "urgencyAfter", "escalations", "calculateTimesFrom") if k in facts})
    return out


def _model_sla_names(case_class: str, idx: _Index) -> list[dict]:
    """``.pySLAName`` set by a model (data transform) of the case class or its ancestors: the case's service level."""
    out = []
    for rec in idx.of_class("RULE-OBJ-MODEL"):
        if not case_class.upper().startswith(_Index.class_of(rec).upper()):
            continue
        for page in _pages(rec["decoded_tree"].get("pyProperties")):
            if str(page.get("pyPropertiesName") or "").lstrip(".").lower() == "pyslaname" and page.get("pyPropertiesValue"):
                out.append({"model": _Index.name_of(rec), "class": _Index.class_of(rec), "action": page.get("pyActionName"),
                            "value": page["pyPropertiesValue"].strip().strip('"'), "rule": rec.get("instance_key")})
    return sorted(out, key=lambda m: (len(m["class"]), m["model"].lower() == "pydefault"))  # the most specific default model last


def _service_levels(case: dict, case_class: str, case_tree: dict, idx: _Index, sla_by_key: dict) -> dict:
    """The service level at each level and which one applies there. Pega runs the case, stage and assignment service levels independently."""
    setting = _scalars(case_tree).get("pySLAType")
    named = _model_sla_names(case_class, idx)
    case_level: dict[str, Any] = {"setting": setting, "set_by_models": named}
    if setting and setting.lower() == "never":
        case_level.update(applies=False, why="The case type's service-level setting is Never.")
    elif named:
        rule = _sla_rule(named[-1]["value"], case_class, idx, sla_by_key)
        case_level.update(rule=rule, applies=rule.get("status") == "resolved",
                          why=f"The case type's setting is {setting!r} and the default model sets .pySLAName to {named[-1]['value']!r}.")
    elif not setting:
        case_level.update(applies=False, why="The case type states no service-level setting and no model in the export sets .pySLAName: "
                                             "no case-level service level is configured.")
    else:
        case_level.update(applies=None, why=f"The case type's setting is {setting!r} but no model in the export sets .pySLAName, so the rule is unknown.")

    used = []
    if case_level.get("applies"):
        used.append({"level": "case", "where": case["case_type"], **{k: case_level["rule"].get(k) for k in ("name", "goal", "deadline", "passedDeadline")}})
    stages, processes, steps = [], [], []
    for stage in case["stages"] + case["alternate_stages"]:
        s = {"stage": stage["name"], "setting": stage["sla_setting"]}
        for prop, value in (stage.get("sla_named") or {}).items():
            s.setdefault("named", []).append({"property": prop, **_sla_rule(value, case_class, idx, sla_by_key)})
        s["applies"] = bool(stage["sla_setting"]) and stage["sla_setting"].lower() != "never" or any(n.get("status") == "resolved" for n in s.get("named", []))
        stages.append(s)
        if s["applies"]:
            used.append({"level": "stage", "where": stage["name"], "setting": stage["sla_setting"]})
        for proc in stage["processes"] + stage["optional_processes"]:
            p = {"stage": stage["name"], "process": proc["label"], "setting": proc["sla_setting"], "flow_setting": proc.get("flow_sla")}
            p["applies"] = bool(proc["sla_setting"]) and proc["sla_setting"].lower() != "never" or bool(proc.get("flow_sla"))
            processes.append(p)
            if p["applies"]:
                used.append({"level": "process", "where": f"{stage['name']} / {proc['label']}", "setting": proc["sla_setting"]})
            for step in proc.get("steps") or []:
                if step.get("type") != "assignment":
                    continue
                sla = step.get("sla") or {}
                st = {"stage": stage["name"], "process": proc["label"], "step": step["label"], "setting": sla.get("type"), "status": sla.get("status"),
                      "rule": sla.get("serviceLevelRule"), "goal": sla.get("goal"), "deadline": sla.get("deadline")}
                st["applies"] = sla.get("status") == "configured" or bool(sla.get("serviceLevelRule"))
                steps.append(st)
                if st["applies"]:
                    used.append({"level": "step", "where": f"{stage['name']} / {proc['label']} / {step['label']}", "name": st["rule"],
                                 "goal": st["goal"], "deadline": st["deadline"]})
    used_names = {str(u.get("name") or "").upper() for u in used}
    rules = [{"name": _Index.name_of(r), "class": _Index.class_of(r), "used": _Index.name_of(r).upper() in used_names,
              **{k: (sla_by_key.get(r.get("instance_key")) or {}).get(k) for k in ("goal", "deadline", "passedDeadline")}}
             for r in idx.of_class("RULE-OBJ-SERVICELEVEL") if case_class.upper().startswith(_Index.class_of(r).upper())]
    return {"case": case_level, "stages": stages, "processes": processes, "steps": steps, "used": used, "rules_in_export": rules,
            "note": "Pega runs the case, stage and step (assignment) service levels independently of one another."}


# --------------------------------------------------------------------------- case types
def _statuses(case_class: str, idx: _Index) -> list[dict]:
    out = []
    for r in idx.of_class("RULE-OBJ-FIELDVALUE"):
        t = _scalars(r["decoded_tree"])
        if str(t.get("pyFieldName") or "").lower() == "pystatuswork" and case_class.upper().startswith(_Index.class_of(r).upper()):
            out.append({"value": t.get("pyFieldValue"), "label": t.get("pyLocalizedValue") or t.get("pyLabel"), "class": _Index.class_of(r)})
    return sorted(out, key=lambda s: str(s["value"]))


def _case_type(rec: dict, idx: _Index, graphs: dict, sla_by_key: dict, flow_sla: dict) -> dict:
    t = rec["decoded_tree"]
    text = _scalars(t)
    case_class = _Index.class_of(rec)
    case: dict[str, Any] = {
        "case_type": text.get("pyLabel") or case_class, "class": case_class, "rule": rec.get("instance_key"), "description": text.get("pyDescription"),
        "initial_urgency": text.get("pyInitialCaseUrgency"),
        "stages": [_stage(p, i, "primary", case_class, idx, graphs, flow_sla) for i, p in enumerate(_pages(t.get("pyStages")), 1)],
        "alternate_stages": [_stage(p, i, "alternate", case_class, idx, graphs, flow_sla) for i, p in enumerate(_pages(t.get("pyAlternateStages")), 1)],
        "case_wide_actions": [{"name": a.get("pyActionName"), "label": a.get("pyActionLabel"), "when": a.get("pyWhen")}
                              for a in map(_scalars, _pages(t.get("pyCaseWideLocalActions")))],
        "views": {k: _scalars(v) for k, v in (("create", t.get("pyCreateCaseView")), ("perform", t.get("pyPerformCaseView"))) if isinstance(v, dict)},
    }
    # Processes the case type lists (pyProcessList) that no stage names. One whose label is the name of a stage that has no process of
    # its own (typically the Create stage and its create flow) is shown under that stage, marked as linked by name.
    in_stages = {str(p["flow"] or "").upper() for s in case["stages"] + case["alternate_stages"] for p in s["processes"] + s["optional_processes"]}
    others = []
    for i, p in enumerate(_pages(t.get("pyProcessList")), 1):
        if str(p.get("pyFlowName") or "").upper() in in_stages:
            continue
        proc = _process(p, i, case_class, idx, graphs, flow_sla)
        label = str(_scalars(p).get("pyFlowLabel") or "").strip().lower()
        home = next((s for s in case["stages"] + case["alternate_stages"] if not s["processes"] and str(s["name"] or "").strip().lower() == label), None)
        if home:
            proc["linked_by"] = "the case type's process list names it with this stage's name"
            home["processes"].append(proc)
        else:
            others.append(proc)
    case["processes_outside_stages"] = others
    _link_special_steps(case, _pages(t.get("pyStages")) + _pages(t.get("pyAlternateStages")), case_class, idx)
    # The stage chevron: a Constellation case view draws it from these stages at run time (its "pyStages" region is a platform component).
    case["chevron"] = {
        "stages": [{"id": s["id"], "name": s["name"]} for s in case["stages"]],
        "alternate_stages": [{"id": s["id"], "name": s["name"]} for s in case["alternate_stages"]],
        "shown_by_views": sorted({_Index.name_of(r) for r in idx.of_class("RULE-UI-VIEW")
                                  if _Index.class_of(r).upper() == case_class.upper() and "pyStages" in str(r["decoded_tree"].get("pxViewMetadata"))}),
    }
    case["statuses"] = _statuses(case_class, idx)
    case["service_levels"] = _service_levels(case, case_class, t, idx, sla_by_key)
    case["settings"] = _scalars(t)
    return case


def _data_model(idx: _Index) -> list[dict]:
    by_class: dict[str, list[dict]] = {}
    for r in idx.of_class("RULE-OBJ-PROPERTY"):
        t = _scalars(r["decoded_tree"])
        by_class.setdefault(_Index.class_of(r), []).append({
            "name": t.get("pyPropertyName") or _Index.name_of(r), "label": t.get("pyLabel"), "mode": t.get("pyPropertyMode"),
            "type": t.get("pyStringType"), "page_class": t.get("pyPageClass"), "control": t.get("pyStreamName"),
            "description": t.get("pyDescription"), "rule": r.get("instance_key"),
        })
    return [{"class": c, "properties": sorted(p, key=lambda x: str(x["name"]).lower())} for c, p in sorted(by_class.items())]


def _when_rules(idx: _Index) -> list[dict]:
    out = []
    for r in idx.of_class("RULE-OBJ-WHEN"):
        t = _scalars(r["decoded_tree"])
        out.append({"name": _Index.name_of(r), "class": _Index.class_of(r), "logic": t.get("pyLogic"), "rule": r.get("instance_key"),
                    "conditions": [{"label": c.get("pyConditionLabel"), "expression": c.get("pyConditionValue1"), "operation": c.get("pyConditionOperation"),
                                    "value": c.get("pyConditionValue2"), "readable": c.get("pyConditionValue1String")}
                                   for c in map(_scalars, _pages(r["decoded_tree"].get("pyCondition")))]})
    return sorted(out, key=lambda w: (w["class"], w["name"]))


def build_case_design(records: list[dict], flow_graphs: list[dict]) -> dict:
    idx = _Index(records)
    graphs = {(str(g.get("flow_name") or "").upper(), str(g.get("class_name") or "").upper()): g for g in flow_graphs or [] if isinstance(g, dict)}
    sla_by_key = {r.get("instance_key"): rule_sla_facts(r.get("properties") or {}, rule_name=str(r.get("rule_name") or ""), service_level=r["service_level"])
                  for r in records or [] if r.get("service_level")}
    flow_sla = {r.get("instance_key"): (r.get("sla_scope") or {}).get("flow") for r in records or [] if (r.get("sla_scope") or {}).get("flow")}
    cases = [_case_type(r, idx, graphs, sla_by_key, flow_sla) for r in idx.of_class("RULE-OBJ-CASETYPE")]
    screens = [screen_of(r, idx) for r in idx.records if str(r.get("instance_class") or "").upper() in ("RULE-UI-VIEW", "RULE-HTML-SECTION")]
    activities, connectors = _integrations(idx)
    return {
        "version": CASE_DESIGN_VERSION,
        "case_types": sorted(cases, key=lambda c: str(c["class"])),
        "screens": sorted(screens, key=lambda s: (str(s["class"]), str(s["name"]))),
        "data_model": _data_model(idx),
        "when_rules": _when_rules(idx),
        "activities": activities,
        "connectors": connectors,
        "counts": {"case_types": len(cases), "screens": len(screens),
                   "properties": sum(1 for _ in idx.of_class("RULE-OBJ-PROPERTY"))},
    }


# --------------------------------------------------------------------------- report
def _fields_md(screen: dict | None, lines: list[str], indent: str) -> None:
    if not screen:
        return
    title = screen.get("label") or screen.get("name")
    if screen.get("status") and screen["status"] != "resolved":
        lines.append(f"{indent}- Screen `{screen.get('name')}`: {screen['status']}")
        return
    lines.append(f"{indent}- Screen **{title}** ({screen.get('kind')} `{screen.get('name')}`, class `{screen.get('class')}`)")
    for f in screen.get("fields") or []:
        flags = ", ".join(x for x, on in (("read-only", f.get("read_only") in (True, "true")), ("required", f.get("required") in (True, "true"))) if on)
        lines.append(f"{indent}  - `{f['property']}` {f.get('label') or ''} [{f.get('component') or f.get('control') or '?'}]" + (f" ({flags})" if flags else ""))
    for button in screen.get("buttons") or []:
        lines.append(f"{indent}  - {button['component']}: {button.get('label') or '(no label)'}")
    for inc in screen.get("includes") or []:
        if inc.get("screen"):
            _fields_md(inc["screen"], lines, indent + "  ")
        else:
            lines.append(f"{indent}  - includes `{inc.get('name')}`: {inc.get('status') or inc.get('note')}")


def render_markdown(design: dict) -> str:
    lines = ["# Case design", ""]
    for case in design["case_types"]:
        lines += [f"## {case['case_type']} (`{case['class']}`)", ""]
        flow = " → ".join(s["name"] or "?" for s in case["stages"])
        alt = ", ".join(s["name"] or "?" for s in case["alternate_stages"])
        lines += [f"Life cycle: {flow}", f"Alternate stages: {alt or 'none'}", ""]
        for stage in case["stages"] + case["alternate_stages"]:
            extra = []
            if stage["is_creation_stage"]:
                extra.append("creation stage")
            if stage["is_terminal"]:
                extra.append("resolves the case")
            lines.append(f"### {stage['kind'].title()} stage {stage['order']}: {stage['name']}" + (f" ({', '.join(extra)})" if extra else ""))
            lines.append(f"Entry status: {stage['entry_status'] or '-'} | resolution status: {stage['resolution_status'] or '-'} | "
                         f"moves on: {stage['transition'] or '-'} | SLA setting: {stage['sla_setting'] or '-'}")
            for proc in stage["processes"] + stage["optional_processes"]:
                cond = (proc.get("condition") or {}).get("readable") or (proc.get("condition") or {}).get("when_rule")
                lines.append(f"- Process **{proc['label']}** (flow `{proc['flow']}`, {proc.get('start') or 'start not stated'}"
                             + (f", when: {cond}" if cond else "") + f") [{proc['flow_rule'].get('status')}]")
                for step in proc.get("steps") or []:
                    if step["type"] in ("start", "end"):
                        continue
                    sla = step.get("sla") or {}
                    runs = step.get("runs") or {}
                    lines.append(f"  - Step {step['label']} [{step['type']}]"
                                 + (f" runs `{runs['name']}` [{runs.get('status') or 'platform rule'}]" if runs else "")
                                 + (f" assigned to {_routing_text(step['assigned_to'])}" if step.get("assigned_to") else "")
                                 + (f" SLA: {sla.get('type')} ({sla.get('status')})" if sla else ""))
                    jump = step.get("jump")
                    if jump:
                        target = ({"previous": "the previously visited stage", "next": "the next stage"}.get(jump["kind"])
                                  or f"stage **{jump.get('stage') or jump.get('target')}**")
                        lines.append(f"    - Jumps to {target}" + (f" (`{jump['stage_id']}`)" if jump.get("stage_id") else ""))
                    approval = step.get("approval")
                    if approval:
                        lines.append(f"    - Approval ({approval.get('approval_type')}) by {approval.get('approver_type')} `{approval.get('approver')}`")
                        rejected = approval["on_reject"]
                        lines.append(f"    - On approve: {approval['on_approve'].get('action')} | on reject: {rejected.get('action')} "
                                     f"{rejected.get('status') or ''} {rejected.get('metadata') or ''}".rstrip()
                                     + (f" → stage **{rejected['stage']['stage']}**" if rejected.get("stage") else ""))
                        _fields_md(approval.get("screen"), lines, "      ")
                    for nxt in step.get("next") or []:
                        c = nxt.get("condition") or {}
                        lines.append(f"    - → {nxt.get('to_label')}" + (f" on {c.get('type')} {c.get('when')}" if c else ""))
                    for act in step.get("actions") or []:
                        lines.append(f"    - Action `{act['name']}` [{act.get('status')}]")
                        _fields_md(act.get("screen"), lines, "      ")
            lines.append("")
        sl = case["service_levels"]
        lines += ["### Service levels", f"- Case: setting {sl['case'].get('setting')!r}; applies: {sl['case'].get('applies')}. {sl['case'].get('why')}"]
        for u in sl["used"]:
            lines.append(f"- In use at {u['level']} level ({u['where']}): {u.get('name') or u.get('setting')} goal {u.get('goal')} deadline {u.get('deadline')}")
        for r in sl["rules_in_export"]:
            lines.append(f"- Rule `{r['name']}` (goal {r['goal']}, deadline {r['deadline']}, late {r['passedDeadline']}): {'used' if r['used'] else 'not used by this case type'}")
        lines += ["", "### Statuses"] + [f"- {s['value']}" for s in case["statuses"]] + [""]
    reader = design.get("version_reader")
    if reader:
        lines += ["## What this reader could not take from the export", "",
                  f"Version: {reader.get('version') or 'unknown'} (line {reader.get('line')}, {reader.get('evidence_level')})", ""]
        lines += [f"- {i['kind'].replace('_', ' ')}: `{i['name']}` ({i['count']})" for i in reader["items"]] or ["- Nothing."]
        lines.append("")
    lines += ["## Data model", ""]
    for c in design["data_model"]:
        lines.append(f"- `{c['class']}`: " + ", ".join(f"{p['name']} ({p.get('type') or p.get('mode')})" for p in c["properties"]))
    return "\n".join(lines) + "\n"


def write_case_design(design: dict, directory: str | Path) -> tuple[Path, Path]:
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    json_path, md_path = directory / "case_design.json", directory / "case_design.md"
    json_path.write_text(json.dumps(design, indent=2, ensure_ascii=False), encoding="utf-8")
    md_path.write_text(render_markdown(design), encoding="utf-8")
    return json_path, md_path
