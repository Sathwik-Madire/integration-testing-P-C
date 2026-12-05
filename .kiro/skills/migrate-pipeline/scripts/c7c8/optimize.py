"""Stage 9 (opt-in) optimization PROPOSALS. Migration stays faithful: nothing here is applied automatically.

Rules (each confirmed against docs.camunda.io, Camunda 8.9 docs, at implementation time):

* script-task-to-feel: a scriptTask implemented as a job worker (zeebe:taskDefinition) can instead carry a
  zeebe:script FEEL expression evaluated by the engine, no worker needed.
  https://docs.camunda.io/docs/components/modeler/bpmn/script-tasks/
* call-activity-scoped-mappings: calledElement propagateAllChildVariables defaults to true; with output
  mappings only the mapped variables come back (and input mappings scope what the child sees).
  https://docs.camunda.io/docs/components/modeler/bpmn/call-activities/

Both are 'behavioural': the BPMN alone cannot prove the worker script / variable usage is equivalent.
No transformation is safely mechanical, so apply() enforces approval and then refuses every kind.
"""
from __future__ import annotations

from dataclasses import dataclass

from lxml import etree
from .common import parse_safe

from .common import NS, Project, iter_files, local_name, q

Z = NS["zeebe"]
SCRIPT_DOCS = "https://docs.camunda.io/docs/components/modeler/bpmn/script-tasks/"
CALL_DOCS = "https://docs.camunda.io/docs/components/modeler/bpmn/call-activities/"


@dataclass
class Suggestion:
    id: str
    elementId: str
    kind: str
    rationale: str
    docsUrl: str
    equivalence: str  # "provable" | "behavioural"
    risk: str


def _zeebe(el, local):
    ext = el.find(q("bpmn", "extensionElements"))
    return ext.find(f"{{{Z}}}{local}") if ext is not None else None


def _suggestion(kind, eid, rationale, docs, risk) -> Suggestion:
    return Suggestion(f"OPT-{kind}-{eid}", eid, kind, rationale, docs, "behavioural", risk)


def analyze(project: Project) -> list[Suggestion]:
    out: list[Suggestion] = []
    if not project.resources.is_dir():
        return out
    for f in iter_files(project.resources):
        if not f.name.endswith((".bpmn", ".bpmn20.xml")):
            continue
        root = parse_safe(f).getroot()
        for el in root.iter():
            if not isinstance(el.tag, str):
                continue
            name, eid = local_name(el.tag), el.get("id")
            if not eid:
                continue
            if name == "scriptTask" and _zeebe(el, "taskDefinition") is not None and _zeebe(el, "script") is None:
                hdrs = {h.get("key"): h.get("value") for h in el.iter(f"{{{Z}}}header")}
                fmt = hdrs.get("c7ScriptFormat", "unknown")
                out.append(_suggestion(
                    "script-task-to-feel", eid,
                    f"Script task runs as a job worker (C7 script format: {fmt}). If the body is expressible in FEEL, "
                    "a zeebe:script expression with resultVariable is evaluated by the engine and needs no worker.",
                    SCRIPT_DOCS, "Script semantics must be re-expressed in FEEL by hand; verify with parity and CPT."))
            elif name == "callActivity":
                ce = _zeebe(el, "calledElement")
                io = _zeebe(el, "ioMapping")
                has_out = io is not None and io.find(f"{{{Z}}}output") is not None
                if ce is not None and ce.get("propagateAllChildVariables", "true") != "false" and not has_out:
                    out.append(_suggestion(
                        "call-activity-scoped-mappings", eid,
                        "All child variables flow back to the caller (propagateAllChildVariables defaults to true) "
                        "and there are no output mappings; scoped output mappings avoid accidental overwrites.",
                        CALL_DOCS, "Which variables the parent really reads cannot be derived from BPMN alone."))
    return sorted(out, key=lambda s: s.id)


def apply(project: Project, suggestion_id: str, approved: bool) -> None:
    """Approval is checked first, before anything is read or written."""
    if approved is not True:
        raise PermissionError("applying an optimization requires explicit user approval (approved=True)")
    ids = {s.id for s in analyze(project)}
    if suggestion_id not in ids:
        raise KeyError(f"unknown suggestion id: {suggestion_id}")
    raise NotImplementedError(
        "no optimization kind is provably equivalent and mechanical; apply the change by hand, "
        "then re-run quality gate, migration_check, runtime_smoke and CPT")
