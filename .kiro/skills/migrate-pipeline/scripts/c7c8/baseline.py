"""Compare a Camunda 7 baseline result with a Camunda 8 run (end events + variables).

Conservative: when unsure, report a mismatch rather than equate.
Input shape for both sides: {"endEvents": [str, ...], "variables": {name: value}}.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

_DATE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?$")


@dataclass
class Mismatch:
    kind: str  # "end-event" | "missing-variable" | "extra-variable" | "value"
    name: str | None
    expected: Any
    actual: Any
    message: str


def _parse_date(s: str):
    m = _DATE.match(s)
    if not m:
        return None
    y, mo, d, h, mi, sec, frac, tz = m.groups()
    micro = int((frac or "0").ljust(6, "0")[:6])
    try:
        dt = datetime(int(y), int(mo), int(d), int(h), int(mi), int(sec), micro)
    except ValueError:
        return None
    if tz is None:
        return ("naive-date", dt.isoformat())
    if tz == "Z":
        off = timedelta(0)
    else:
        sign = -1 if tz[0] == "-" else 1
        digits = tz[1:].replace(":", "")
        off = sign * timedelta(hours=int(digits[:2]), minutes=int(digits[2:]))
    return ("instant", dt.replace(tzinfo=timezone(off)).astimezone(timezone.utc).isoformat())


def normalize(value: Any) -> Any:
    """Canonical comparable form. Tagged tuples keep bools and dates distinct from numbers/strings."""
    if isinstance(value, bool):
        return ("bool", value)
    if isinstance(value, str):
        date = _parse_date(value)
        return date if date else value
    if isinstance(value, dict):
        return ("map", tuple(sorted((str(k), normalize(v)) for k, v in value.items())))
    if isinstance(value, (list, tuple)):
        return ("list", tuple(normalize(v) for v in value))
    return value  # int/float compare numerically; None as-is


def compare(baseline: dict, c8: dict, ignore: set[str],
            ignore_values: frozenset[str] | set[str] = frozenset()) -> list[Mismatch]:
    """`ignore` drops a variable by name in both directions; `ignore_values` keeps the variable
    required on both sides (missing/extra still reported) but skips comparing its value, for
    legitimately run-specific values such as wall-clock timestamps."""
    out: list[Mismatch] = []
    be, ce = set(baseline.get("endEvents", [])), set(c8.get("endEvents", []))
    if be != ce:
        out.append(Mismatch("end-event", None, sorted(be), sorted(ce),
                            f"end events differ: baseline {sorted(be)}, C8 {sorted(ce)}"))
    bv = {k: v for k, v in baseline.get("variables", {}).items() if k not in ignore}
    cv = {k: v for k, v in c8.get("variables", {}).items() if k not in ignore}
    for name in sorted(bv):
        if name not in cv:
            out.append(Mismatch("missing-variable", name, bv[name], None,
                                f"variable {name}: in baseline ({bv[name]!r}) but missing in C8"))
        elif name not in ignore_values and normalize(bv[name]) != normalize(cv[name]):
            out.append(Mismatch("value", name, bv[name], cv[name],
                                f"variable {name}: baseline {bv[name]!r}, C8 {cv[name]!r}"))
    for name in sorted(set(cv) - set(bv)):
        out.append(Mismatch("extra-variable", name, None, cv[name],
                            f"variable {name}: only in C8 ({cv[name]!r})"))
    return out
