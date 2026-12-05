#!/usr/bin/env python3
"""Pega activity -> normalised steps (shared by the Python and Java code generators).

`normalize(P, name)` takes the decoded properties of one Rule-Obj-Activity (the parser's `properties`) and returns

  {"name", "class", "parameters": [names], "steps": [step, ...]}   step = {
      "n", "method", "page", "description", "params": {name: text}, "assign": [(target, value)],
      "when": {"expr", "true", "false"} | None, "transition": {...} | None, "repeat": {...} | None,
      "java": source | None, "children": [step, ...]}

Everything is read from the rule's own properties (pySteps ...). Nothing is guessed: a field that is absent stays absent.
Precondition / transition action codes ("1" exit activity, "2" continue, "3" skip the step) are taken from the archives
that were available (when the code is 3 on the false branch the step is skipped); any other code is kept as-is and the
code generators refuse to convert it.
"""
import re

SKIP_PARAM = ("pyTempPlaceHolder", "pyStepsParamUI", "pyExpressionGadget")


def _pages(v):
    return [x for x in (v if isinstance(v, list) else [v]) if isinstance(x, dict)]


def _find(d, key):
    """First value stored under `key` anywhere inside dict d (preconditions keep the when text under a gadget)."""
    if isinstance(d, dict):
        if key in d and isinstance(d[key], str):
            return d[key]
        for v in d.values():
            r = _find(v, key)
            if r is not None:
                return r
    elif isinstance(d, list):
        for v in d:
            r = _find(v, key)
            if r is not None:
                return r
    return None


def _strip_time(key):
    return re.sub(r"\s#\d{8}T\d{6}\.\d{3} GMT$", "", key or "")


def _step(n, st):
    call = st.get("pyStepsCallParams") if isinstance(st.get("pyStepsCallParams"), dict) else {}
    method = (st.get("pyStepsActivityName") or "").strip() or None
    pre = _pages(st.get("pyStepsPreCondParams"))
    when = None
    flag = str(st.get("pyStepsPreCondition", "")).lower()
    expr = _find(pre, "pyStepsPreCondParamsWhen")
    if flag != "false" and (expr or flag == "true"):
        p0 = pre[0] if pre else {}
        when = {"expr": expr, "true": p0.get("pyStepsPreCondParamsWhenTrue"), "false": p0.get("pyStepsPreCondParamsWhenFalse")}
        if not expr:
            when["unresolved"] = "the precondition is switched on but names no condition"
    tr = _pages(st.get("pyStepsTransParams"))
    transition = None
    if str(st.get("pyStepsTransition", "")).lower() not in ("", "false", "0") or _find(tr, "pyStepsTransParamsWhen"):
        transition = {"enabled": str(st.get("pyStepsTransition")), "when": _find(tr, "pyStepsTransParamsWhen"),
                      "true": tr[0].get("pyStepsTransParamsWhenTrue") if tr else None,
                      "false": tr[0].get("pyStepsTransParamsWhenFalse") if tr else None}
    rep = st.get("pyStepsRepeatDef") if isinstance(st.get("pyStepsRepeatDef"), dict) else {}
    repeat = None
    if rep.get("pyStepsRepeatDefHasRepeat") or rep.get("pyForEachProperty"):
        repeat = {"kind": rep.get("pyStepsRepeatDefHasRepeat"), "property": rep.get("pyForEachProperty")}
    kids = [_step(i, c) for i, c in enumerate(_pages(st.get("pySteps")), 1)]
    return {"n": n, "method": method, "page": st.get("pyStepsObjectName") or None,
            "description": st.get("pyStepsDescription") or None,
            "params": {k: v for k, v in call.items() if k not in SKIP_PARAM and not k.startswith(("px", "pz")) and isinstance(v, str)},
            "assign": [(r["PropertiesName"], r.get("PropertiesValue", "")) for r in _pages(st.get("pyParamArray")) if r.get("PropertiesName")],
            "pass_params": str(st.get("pyPassCurrentParameterPage")).lower() == "true",
            "when": when, "transition": transition, "repeat": repeat,
            "java": st.get("pyStepsJavaSource") or None, "children": kids}


def normalize(P, name=None):
    steps = [_step(i, s) for i, s in enumerate(_pages(P.get("pySteps")), 1)]
    return {"name": name or P.get("pyActivityName") or P.get("pyRuleName"), "class": P.get("pyClassName"),
            "ruleset": P.get("pyRuleSet"), "type": P.get("pyActivityType"), "steps": steps}


def summarize_for_extract(P, name=None):
    """What the parser stores in the activity_logic category."""
    return normalize(P, name)


def key_name(key):
    """'RULE-OBJ-ACTIVITY CLASS NAME #ts' -> 'NAME' (class names never contain spaces)."""
    parts = _strip_time(key).split(" ")
    return parts[-1] if parts else key
