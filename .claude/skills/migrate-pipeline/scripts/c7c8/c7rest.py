"""Pure helpers: Camunda 7 REST payloads -> baseline entry {"endEvents": [...], "variables": {...}}.

No network here (.claude/skills/c7-test-to-cpt/scripts/c7_baseline.py does the I/O), so everything is unit-testable.

Value representation (so `baseline.compare` normalizes them against C8):
  * String/Integer/Long/Double/Boolean/Null -> the plain JSON value.
  * Date -> the ISO-8601 string C7 returns (e.g. "2024-05-01T10:00:00.000+0000"); compare()
    parses offsets with or without a colon, and C8 FEEL/Jackson ISO strings equal it.
  * Object (e.g. a java.util.HashMap) -> read with deserializeValues=true (discovered live: the
    Java-serialized HashMap comes back as base64 with =false but as {"riskLevel": ..} with =true),
    so the value is already a JSON dict/list. Json (Spin) values arrive as a JSON string -> decoded.
    An Object that still arrives as an opaque string is reported in `problems`.
  * Anything else (Bytes, File, Xml, Object with another format) -> reported in `problems`,
    never silently equated.
"""
from __future__ import annotations

import json
from typing import Any

END_EVENT_TYPES = frozenset({
    "noneEndEvent", "errorEndEvent", "messageEndEvent", "signalEndEvent", "escalationEndEvent",
    "terminateEndEvent", "cancelEndEvent", "compensationEndEvent"})
PLAIN_TYPES = frozenset({"String", "Integer", "Long", "Short", "Double", "Boolean", "Null", "Date"})


def end_events(activity_instances: list[dict]) -> list[str]:
    """Activity ids of end events that completed (canceled ones excluded), in end-time order, de-duplicated."""
    done = [a for a in activity_instances
            if a.get("activityType") in END_EVENT_TYPES and not a.get("canceled") and a.get("endTime")]
    done.sort(key=lambda a: (a["endTime"], a.get("startTime") or ""))
    out: list[str] = []
    for a in done:
        if a["activityId"] not in out:
            out.append(a["activityId"])
    return out


def decode_variable(vi: dict) -> tuple[Any, str | None]:
    """(python value, problem|None) for one history variable-instance (deserializeValues=true)."""
    typ, val, info = vi.get("type"), vi.get("value"), vi.get("valueInfo") or {}
    if typ in PLAIN_TYPES:
        return val, None
    if typ == "Object" and not isinstance(val, str):
        return val, None  # deserializeValues=true: the engine already returns the deserialized JSON value
    if typ == "Json" or (typ == "Object" and info.get("serializationDataFormat") == "application/json"):
        if val is None or not isinstance(val, str):
            return val, None
        try:
            return json.loads(val), None
        except ValueError:
            return val, f"variable {vi.get('name')}: {typ} value is not valid JSON"
    return val, f"variable {vi.get('name')}: unsupported C7 type {typ!r}; cannot be compared"


def variables(var_instances: list[dict]) -> tuple[dict, list[str]]:
    """({name: value}, problems) from /history/variable-instance items (deleted ones dropped)."""
    out, problems, scopes = {}, [], {}
    for vi in var_instances:
        if vi.get("state") == "DELETED":
            continue
        name = vi["name"]
        value, problem = decode_variable(vi)
        if problem:
            problems.append(problem)
        is_proc_scope = vi.get("executionId") == vi.get("processInstanceId")
        if name in out and scopes[name] and not is_proc_scope:
            continue  # keep the process-scope value; a local shadow is not an instance result
        out[name], scopes[name] = value, is_proc_scope
    return out, problems


def baseline_entry(activity_instances: list[dict], var_instances: list[dict]) -> tuple[dict, list[str]]:
    vars_, problems = variables(var_instances)
    return {"endEvents": end_events(activity_instances), "variables": vars_}, problems


def to_c7_variables(values: dict | None) -> dict:
    """{name: value} -> C7 REST typed variables. Dict/list values are sent as Json."""
    out = {}
    for k, v in (values or {}).items():
        out[k] = ({"value": json.dumps(v), "type": "Json"} if isinstance(v, (dict, list)) else {"value": v})
    return out
