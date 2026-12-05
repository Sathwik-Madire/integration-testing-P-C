"""Operational facts of a flow step or a rule: service level (goal, deadline, passed deadline), urgency, routing, timers, escalation.

Read only from what the export states: the scalar properties of a decoded flow shape (Data-MO-* page) and the properties of a
Rule-Obj-ServiceLevel record. A property is classified by its NAME (goal, deadline, passed, urgency, ...); its value is copied
verbatim. Nothing is computed, defaulted or invented: a duration the export does not state stays ``None`` and the fact says
why (``status``). Every fact carries ``confidence`` (1.0 only for a value read verbatim from a decoded page), ``provenance``
and ``evidence`` (the property names and the shape id; the caller adds the record).
"""
from __future__ import annotations

import re

FACTS_VERSION = "1.0"

# Properties of a shape that decide who works on an assignment (exact names seen in Pega flow shapes).
ROUTING_PROPERTIES = {
    "route_to": "pyRouteTo", "router": "pyRouter", "work_basket": "pyWorkBasket", "operator": "pyOperator",
    "display": "pyDisplayRouteTo",
}
# Extra routing flags kept verbatim when present.
_ROUTING_FLAGS = ("pyUseCurOperIfBasketNotFound", "pySkipAssignment", "pyDoNotPerform")

_SLA_TOKENS = {"sla", "goal", "deadline", "urgency", "overdue", "passed", "escalation", "escalations", "escalate", "servicelevel"}
_TOKEN = re.compile(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+")
_TIMER_NAME = re.compile(r"^p[xyz].*(wait|timer)", re.I)
_NEVER = {"never", "none", "no service level"}
_CREATE_PREFIX = ("pxCreate", "pxUpdate")
# Properties that hold the NAME of a service-level rule. Pega's help states that a case references its service level through the
# standard property .pySLAName (https://community.pega.com/sites/default/files/help_v71/definitions/s/servicelevel2.htm, fetched and read).
# That the same name is used on a stage or a flow page is UNVERIFIED, so a name found there is reported as stated, never assumed.
_SLA_NAME_PROPERTIES = {"pyslaname", "pxslaname"}


def _clean(value) -> str | None:
    if isinstance(value, list):
        value = "; ".join(str(v) for v in value if v not in (None, ""))
    text = str(value).strip() if value is not None else ""
    return text[:500] or None


def _tokens(name: str) -> list[str]:
    """Camel-case words of a property name: ``pyGoalMessageType`` -> goal, message, type (so ``pyClassLabel`` is not an SLA)."""
    words = [t.lower() for t in _TOKEN.findall(re.sub(r"^p[xyz](?=[A-Z])", "", name))]
    return words + ["servicelevel"] * ("service" in words and "level" in words)


def _is_sla_property(name: str) -> bool:
    return bool(set(_tokens(name)) & _SLA_TOKENS)


def classify_properties(properties: dict) -> dict:
    """Group the properties whose names state a service level. ``raw`` keeps every one verbatim."""
    out: dict = {"raw": {}, "type": None, "goal": None, "deadline": None, "passedDeadline": None, "urgency": None,
                 "serviceLevel": None, "escalation": None}
    for name in sorted(properties or {}):
        if name.startswith(_CREATE_PREFIX):
            continue
        value = _clean(properties[name])
        if value is None or not _is_sla_property(name):
            continue
        low = name.lower()
        words = set(_tokens(name))
        out["raw"][name] = value
        if words & {"message", "label", "id", "max"}:
            continue  # a message type or caption, not an interval: kept in raw only
        if low == "pyslatype":
            out["type"] = value
        elif "escalat" in low:
            out["escalation"] = out["escalation"] or value
        elif "passed" in low or "overdue" in low:
            out["passedDeadline"] = out["passedDeadline"] or value
        elif "goal" in low:
            out["goal"] = out["goal"] or value
        elif "deadline" in low:
            out["deadline"] = out["deadline"] or value
        elif "urgency" in low:
            out["urgency"] = out["urgency"] or value
        elif "servicelevel" in low or low in _SLA_NAME_PROPERTIES:
            out["serviceLevel"] = out["serviceLevel"] or value
    return out


def _sla_status(found: dict) -> str:
    kind = (found["type"] or "").strip().lower()
    stated = [found[k] for k in ("goal", "deadline", "passedDeadline", "urgency", "serviceLevel", "escalation")]
    if kind in _NEVER and not any(stated):
        return "not_set_on_step"
    if kind or any(stated):
        return "configured"
    return "not_in_export"


def _is_assignment(object_class: str) -> bool:
    return "assignment" in (object_class or "").lower()


def shape_operations(shape: dict) -> dict | None:
    """Facts of one decoded flow shape (``flow_pages.flow_page_model`` shape dict), or ``None`` when the shape states none
    and is not an assignment (no claim is made about shapes that cannot carry a service level)."""
    props = shape.get("properties") or {}
    object_class = str(shape.get("object_class") or "")
    shape_id = shape.get("id")
    result: dict = {}

    found = classify_properties(props)
    if _is_assignment(object_class) or found["raw"]:
        status = _sla_status(found)
        sla = {
            "status": status,
            "type": found["type"], "goal": found["goal"], "deadline": found["deadline"],
            "passedDeadline": found["passedDeadline"], "urgency": found["urgency"],
            "serviceLevelRule": found["serviceLevel"], "escalation": found["escalation"],
            "source": "export", "provenance": "export",
            "confidence": 1.0 if status != "not_in_export" else 0.0,
            "evidence": {"shape": shape_id, "objectClass": object_class, "properties": found["raw"]},
        }
        if status == "configured" and not (found["goal"] or found["deadline"]):
            sla["durationSource"] = "service_level_rule"
            sla["note"] = "The step names a service level but the shape states no goal or deadline; they are defined in the service-level rule."
        if status == "not_set_on_step":
            sla["note"] = ("The step's own service-level setting is Never: it starts no service level of its own. A service level can still apply "
                           "from the case type, a stage or the default model (see the case-level service level).")
        if status == "not_in_export":
            sla["note"] = "The step carries no service-level property in the export."
        result["sla"] = sla

    routing = {key: _clean(props.get(prop)) for key, prop in ROUTING_PROPERTIES.items() if _clean(props.get(prop))}
    if routing:
        routing["flags"] = {p: _clean(props.get(p)) for p in _ROUTING_FLAGS if _clean(props.get(p))}
        routing.update({"source": "export", "provenance": "export", "confidence": 1.0,
                        "evidence": {"shape": shape_id, "properties": sorted({ROUTING_PROPERTIES[k] for k in routing if k in ROUTING_PROPERTIES})}})
        result["routing"] = routing

    timer_props = {n: _clean(v) for n, v in sorted(props.items()) if _TIMER_NAME.search(n) and _clean(v)}
    if timer_props or re.search(r"wait|timer", object_class, re.I):
        result["timer"] = {"kind": object_class, "properties": timer_props, "source": "export", "provenance": "export",
                           "confidence": 1.0, "evidence": {"shape": shape_id, "objectClass": object_class, "properties": sorted(timer_props)}}
    return result or None


def _scalar(page: dict, name: str) -> str | None:
    entry = (page.get("properties") or {}).get(name)
    return _clean(entry.get("value")) if entry and entry.get("kind") == "s" else None


def _int(value: str | None) -> int:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return 0


def _interval(days: int, hours: int, minutes: int, seconds: int = 0) -> dict:
    """The parts as stated plus an ISO 8601 duration; ``iso`` is None when every part is zero (no interval stated)."""
    iso = None
    if days or hours or minutes or seconds:
        iso = "P" + (f"{days}D" if days else "") + ("T" if hours or minutes or seconds else "") + (f"{hours}H" if hours else "")               + (f"{minutes}M" if minutes else "") + (f"{seconds}S" if seconds else "")
    return {"days": days, "hours": hours, "minutes": minutes, "seconds": seconds, "iso": iso}


def _page_interval(page: dict) -> dict:
    return _interval(_int(_scalar(page, "pyDays")), _int(_scalar(page, "pyHours")), _int(_scalar(page, "pyMinutes")), _int(_scalar(page, "pySeconds")))


def decode_service_level(pages: list[dict] | None) -> dict | None:
    """Goal, deadline and passed-deadline (late) intervals, urgencies and escalation actions of a Rule-Obj-ServiceLevel record, read
    from its decoded page structure (``flow_pages.decode_pages``). ``None`` when the record has no service-level page.

    Where each value lives (read from real exports): the record's own page holds ``py{Goal,Deadline,Late}Default{Days,Hours,Minutes,Seconds}``
    (the "default time" fields) and the initial urgencies ``pyUrgencySLA*``; its escalation pages (``Embed-SLEscalation``, named by
    ``pxSubscript`` Goal, Deadline or Late) hold the interval after which each stage fires (``pyDays`` ... ``pySeconds``) and the urgency
    it raises to (``pyEscalationUrgency``). A default time other than zero wins; otherwise the escalation page's interval is the interval,
    and ``intervalSource`` says which of the two it was, so the reader can see it."""
    main = next((p for p in pages or [] if _scalar(p, "pxObjClass") == "Rule-Obj-ServiceLevel"), None)
    if main is None:
        return None
    out: dict = {"name": _scalar(main, "pyRuleName") or _scalar(main, "pyServiceLevelName"), "calculateTimesFrom": _scalar(main, "pyCalculateTimesFrom"),
                 "maxLateEvents": _scalar(main, "pyMaxLateEvents")}
    by_stage: dict[str, dict] = {}
    escalations, actions = [], []
    for page in pages or []:
        cls = _scalar(page, "pxObjClass")
        if cls == "Embed-SLEscalation":
            stage = (_scalar(page, "pxSubscript") or "").strip().lower()
            interval = _page_interval(page)
            urgency = _int(_scalar(page, "pyEscalationUrgency"))
            if stage in {"goal", "deadline", "late"} and stage not in by_stage:
                by_stage[stage] = {"after": interval, "urgency": urgency, "inBusinessDays": _scalar(page, "pyInBusinessDays")}
            if interval["iso"] or urgency:
                applies = [w for w, prop in (("goal", "pyGoalMessageType"), ("deadline", "pyDeadlineMessageType")) if _scalar(page, prop)]
                escalations.append({"stage": stage or None, "after": interval, "urgency": urgency, "messageTypeOf": applies,
                                    "notifyCreator": _scalar(page, "pyNotifyCreator"), "notifyParty": _scalar(page, "pyNotifyParty"), "property": _scalar(page, "pyEscalationProperty")})
        elif cls == "Embed-EscalationAction":
            chosen = {n: _scalar(page, n) for n in ("pyActionSelect", "pyStepActionSelect", "pyActionWhen", "pyActivityName") if _scalar(page, n)}
            if chosen:
                actions.append(chosen)
    for key, prefix, stage in (("goal", "Goal", "goal"), ("deadline", "Deadline", "deadline"), ("passedDeadline", "Late", "late")):
        default = _interval(*(_int(_scalar(main, f"py{prefix}Default{unit}")) for unit in ("Days", "Hours", "Minutes", "Seconds")))
        escalation = by_stage.get(stage)
        if default["iso"]:
            interval, source = default, f"py{prefix}Default*"
        elif escalation and escalation["after"]["iso"]:
            interval, source = escalation["after"], f"escalation page '{prefix}'"
        else:
            interval, source = default, None
        from_property = _scalar(main, f"py{prefix}TimeProperty")
        # Pega lets the goal and deadline be a fixed interval or the value of a DateTime property (Pega help, Service level form,
        # General tab, fetched and read). A property-based time is known only when a case runs: it is not an interval and not "none".
        if source:
            kind = "static"
        elif from_property:
            kind, source = "property", f"property {from_property}"
        else:
            kind = "not_stated"
        out[key] = {**interval, "intervalSource": source, "intervalKind": kind, "businessDays": _scalar(main, f"py{prefix}InBusinessDays") or (escalation or {}).get("inBusinessDays"),
                    "fromProperty": from_property, "activity": _scalar(main, f"py{prefix}Activity"),
                    "urgencyAfter": (escalation or {}).get("urgency")}
    out["urgency"] = {"initial": _int(_scalar(main, "pyUrgencySLA")), "goal": _int(_scalar(main, "pyUrgencySLAGoal")),
                      "deadline": _int(_scalar(main, "pyUrgencySLADeadline")), "passedDeadline": _int(_scalar(main, "pyUrgencySLALate"))}
    out["escalations"] = escalations
    out["escalationActions"] = actions
    return out


_SCOPE_PROPS = ("pySLAType", "pyReference", "pyInitialCaseUrgency")


def decode_sla_scope(pages: list[dict] | None) -> dict | None:
    """Where a service level is attached outside the flow shapes, read from a record's decoded pages: the case type's own setting and
    initial urgency, each stage's setting, defaults a model sets for the service level or urgency (``.pySLAName``), and SLA-named
    parameters of a flow's steps. ``None`` when the record states none of them."""
    out: dict = {"caseType": None, "stages": [], "modelDefaults": [], "parameters": [], "flow": None, "caseTypeProperties": {}}
    for page in pages or []:
        cls = _scalar(page, "pxObjClass")
        if cls == "Rule-Obj-CaseType":
            case = {k: _scalar(page, k) for k in _SCOPE_PROPS if _scalar(page, k)}
            out["caseType"] = case or None
            # Any other property whose name states a goal, deadline or service level (for instance the goal and deadline settings a
            # Constellation case type exports; whether and how it exports them is UNVERIFIED): kept verbatim as evidence, never read as a value.
            raw = classify_properties({n: _scalar(page, n) for n in (page.get("properties") or {}) if _scalar(page, n)})["raw"]
            out["caseTypeProperties"] = {n: v for n, v in raw.items() if n not in _SCOPE_PROPS}
        elif cls == "Embed-Stage":
            found = classify_properties({n: _scalar(page, n) for n in (page.get("properties") or {}) if _scalar(page, n)})
            if _scalar(page, "pySLAType") or found["serviceLevel"]:
                stage = {"name": _scalar(page, "pyStageName"), "slaType": _scalar(page, "pySLAType")}
                if found["serviceLevel"]:
                    stage["serviceLevelRule"] = found["serviceLevel"]
                extra = {n: v for n, v in found["raw"].items() if n != "pySLAType"}
                if extra:
                    stage["properties"] = extra
                out["stages"].append(stage)
        elif cls == "Rule-Obj-Flow":
            # Process (flow) level: a service level the flow itself names. Only a type or a rule name counts as a statement.
            found = classify_properties({n: _scalar(page, n) for n in (page.get("properties") or {}) if _scalar(page, n)})
            if _scalar(page, "pySLAType") or found["serviceLevel"]:
                out["flow"] = {"name": _scalar(page, "pyRuleName"), "slaType": _scalar(page, "pySLAType"),
                               "serviceLevelRule": found["serviceLevel"], "properties": found["raw"]}
        elif cls == "Embed-ModelParams":
            name = _scalar(page, "pyPropertiesName")
            if name and _is_sla_property(name):
                out["modelDefaults"].append({"property": name, "value": _scalar(page, "pyPropertiesValue")})
        elif cls == "Embed-MethodParams":
            name, desc = _scalar(page, "pyParametersParamName"), _scalar(page, "pyParametersParamDesc")
            if any(t and "sla" in _tokens(t.replace(" ", "")) for t in (name, desc)):
                out["parameters"].append({"name": name, "description": desc, "default": _scalar(page, "pyParametersParamValue")})
    return out if any(out[k] for k in out) else None


def rule_sla_facts(properties: dict, *, rule_name: str = "", service_level: dict | None = None) -> dict:
    """Facts of a service-level rule record. With the decoded ``service_level`` (``decode_service_level``) the intervals are read
    exactly; otherwise only the properties whose names state a service level are kept, verbatim."""
    found = classify_properties(properties)
    if service_level:
        intervals = {k: service_level[k]["iso"] for k in ("goal", "deadline", "passedDeadline")}
        urgencies = service_level["urgency"]
        kinds = {k: service_level[k].get("intervalKind") or ("static" if intervals[k] else "not_stated") for k in intervals}
        stated = (any(intervals.values()) or any(v == "property" for v in kinds.values()) or any(urgencies.values())
                  or bool(service_level["escalations"] or service_level["escalationActions"]))
        sources = {k: service_level[k]["intervalSource"] for k in intervals if service_level[k]["intervalSource"]}
        return {
            "intervalKinds": kinds, "intervalProperties": {k: service_level[k].get("fromProperty") for k in intervals if kinds[k] == "property"},
            "status": "configured" if stated else "no_interval_stated",
            "name": service_level.get("name") or rule_name,
            "goal": intervals["goal"], "deadline": intervals["deadline"], "passedDeadline": intervals["passedDeadline"],
            "urgency": urgencies, "urgencyAfter": {k: service_level[k]["urgencyAfter"] for k in intervals},
            "calculateTimesFrom": service_level["calculateTimesFrom"], "maxLateEvents": service_level.get("maxLateEvents"),
            "escalations": service_level["escalations"], "escalationActions": service_level["escalationActions"],
            "detail": {k: service_level[k] for k in ("goal", "deadline", "passedDeadline")},
            "source": "export", "provenance": "export", "confidence": 0.95 if any("escalation page" in v for v in sources.values()) else 1.0,
            "intervalSources": sources,
            "evidence": {"rule": rule_name, "decoded": "service-level page structure", "properties": found["raw"]},
        }
    stated = any(found[k] for k in ("goal", "deadline", "passedDeadline", "urgency", "escalation"))
    return {
        "status": "configured" if stated else "no_interval_property_found",
        "goal": found["goal"], "deadline": found["deadline"], "passedDeadline": found["passedDeadline"],
        "urgency": found["urgency"], "escalation": found["escalation"],
        "source": "export", "provenance": "export", "confidence": 1.0 if stated else 0.0,
        "evidence": {"rule": rule_name, "properties": found["raw"]},
    }
