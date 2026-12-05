"""One reader for every Pega version, and a report of what it could not read.

Nothing in the parser branches on the version: a different release shows up as something the reader does not recognise. This report names
the release line, how far it is verified (``versions/evidence``), the kind of user interface found, and every such item, so a new release
(or an unusual application) is visible on its first extraction and nothing is silently dropped.
"""

from __future__ import annotations

from collections import Counter

from versions import registry

KNOWN_STEP_TYPES = {"start", "end", "assignment", "decision", "activity", "subprocess"}


def _walk_screens(screen: dict | None, found: Counter) -> None:
    if not screen:
        return
    if screen.get("note") and not screen.get("fields"):
        found[("screen_without_layout", screen.get("name"))] += 1
    for include in screen.get("includes") or []:
        if include.get("screen"):
            _walk_screens(include["screen"], found)
        elif include.get("status") and include["status"] != "resolved":
            found[("included_screen_" + include["status"], include.get("name"))] += 1


def read_report(design: dict, pega_version: dict) -> dict:
    found: Counter = Counter()
    for case in design.get("case_types") or []:
        if not case["stages"]:
            found[("case_type_without_stages", case["class"])] += 1
        for stage in case["stages"] + case["alternate_stages"]:
            for process in stage["processes"] + stage["optional_processes"]:
                if (process.get("flow_rule") or {}).get("status") != "resolved":
                    found[("flow_not_read", process.get("flow"))] += 1
                for step in process.get("steps") or []:
                    if step.get("type") not in KNOWN_STEP_TYPES:
                        found[("unrecognised_step_type", step.get("type"))] += 1
                    runs = step.get("runs") or {}
                    if runs.get("platform_rule"):
                        found[("pega_platform_rule", runs.get("name"))] += 1
                    elif runs.get("status") in ("not_in_export", "ambiguous"):
                        found[("rule_" + runs["status"], runs.get("name"))] += 1
                    for action in step.get("actions") or []:
                        if action.get("status") != "resolved":
                            found[("action_" + str(action.get("status")), action.get("name"))] += 1
                        _walk_screens(action.get("screen"), found)
    screens = design.get("screens") or []
    kinds = Counter(s.get("kind") for s in screens)
    line = pega_version.get("line")
    report = {
        "line": line, "version": pega_version.get("display"),
        "evidence_level": registry.evidence_level(line) if line in registry.load_profiles() else "unknown_line",
        "user_interface": {"constellation_views": kinds.get("view", 0), "sections": kinds.get("section", 0)},
        "case_types": len(design.get("case_types") or []),
        "items": [{"kind": kind, "name": name, "count": count} for (kind, name), count in sorted(found.items(), key=lambda i: (i[0][0], str(i[0][1])))],
    }
    return report
