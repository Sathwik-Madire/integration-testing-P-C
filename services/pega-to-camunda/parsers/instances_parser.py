"""
Pega binary instance parsing and workflow extraction.
"""

from __future__ import annotations

import re
import struct

from parsers import pr7d
from parsers.pega_rule_model import build_rule_model


RECORD_MAGIC = b"PR7d"

SECTION_MARKERS = {
    "P",
    "S",
    "L",
    "M",
    "H",
}

FLOW_RULE_TYPE = (
    "RULE-OBJ-FLOW"
)

PROPERTY_NAMES = {
    "pyFromTaskName",
    "pyToTasks",
    "pyID",
    "pyTaskWhen",
    "pyTaskStatus",
    "pyTaskStatusOrWhen",
    "pyLikelihood",
    "pyFlowAction",
    "pyShapeDisplayName",
    "pyTaskName",
    "pyTaskID",
    "pyFlowKey",
    "pyFlowType",
    "pyLabel",
    "pyCaption",
    "pyButtonLabel",
    "pyActionPrompt",
    "pyBusinessLogicDecisionTree",
    "pyConnectorType",
    "pyConditionType",
    "pyFrom",
    "pyTo",
    "pyExpression",
    "pyMOName",
    "pyMOId",
    "pyFromClass",
    "pyStartingHarness",
    "pyRouter",
    "pyRouteTo",
    "pyHarnessPurpose",
    "pxObjClass",
    "pxInsName",
    "pyRuleName",
    "pzInsKey",
    "pyStatus",
    "pyWorkStatus",
    "pyUseCaseName",
    "pyApplicationName",
    "pyWorkTypeName",
    "pyLinkedClassName",
}

CONTROL_PREFIXES = (
    "@Z:",
    "Embed-",
    "Data-MO-",
    "Rule-Obj-",
    "Rule-HTML-",
)

TRANSITION_RE = re.compile(
    r"^Transition[A-Za-z0-9_-]+$",
    re.I,
)

END_RE = re.compile(
    r"^END[A-Za-z0-9_-]+$",
    re.I,
)


# ---------------------------------------------------------------------------
# Generic helpers
# ---------------------------------------------------------------------------


def _clean(
    value: str | None,
) -> str | None:

    if value is None:
        return None

    value = value.strip()

    return value or None


def _is_control(
    value: str | None,
) -> bool:

    if not value:
        return True

    return value.startswith(
        CONTROL_PREFIXES
    )


def _is_end(
    value: str | None,
) -> bool:

    return bool(
        value
        and END_RE.fullmatch(
            value.strip()
        )
    )


def _dedupe(
    values: list[str],
) -> list[str]:

    result = []
    seen = set()

    for value in values:

        if value and value not in seen:

            seen.add(value)
            result.append(value)

    return result


# ---------------------------------------------------------------------------
# Binary record parsing
# ---------------------------------------------------------------------------


def parse_record_sections(
    content: bytes,
    offset: int,
) -> dict:

    if (
        offset < 0
        or offset + 8 > len(content)
    ):
        raise ValueError(
            "Invalid record offset."
        )

    record_size = struct.unpack(
        ">I",
        content[
            offset:
            offset + 4
        ],
    )[0]

    if (
        record_size <= 0
        or offset + record_size > len(content)
    ):
        raise ValueError(
            "Invalid PR7d record size."
        )

    if (
        content[
            offset + 4:
            offset + 8
        ]
        != RECORD_MAGIC
    ):
        raise ValueError(
            "Invalid PR7d record magic."
        )

    headers = []

    position = offset + 8

    while (
        position + 5
        <= min(
            offset + 128,
            offset + record_size,
        )
    ):

        section_offset = struct.unpack(
            ">I",
            content[
                position:
                position + 4
            ],
        )[0]

        marker = chr(
            content[
                position + 4
            ]
        )

        if (
            marker
            not in SECTION_MARKERS
            or section_offset >= record_size
        ):
            break

        headers.append(
            {
                "name": marker,
                "offset": section_offset,
            }
        )

        position += 5

    headers.sort(
        key=lambda item:
        item["offset"]
    )

    sections = {}

    for index, header in enumerate(
        headers
    ):

        start = header[
            "offset"
        ]

        end = (
            headers[index + 1][
                "offset"
            ]
            if index + 1 < len(headers)
            else record_size
        )

        sections[
            header["name"]
        ] = content[
            offset + start:
            offset + end
        ]

    return {
        "record_size":
            record_size,
        "sections":
            sections,
    }


def extract_utf16_strings(
    content: bytes,
) -> list[str]:

    pattern = re.compile(
        rb"(?:\x00[\x20-\x7e]){2,}"
    )

    result = []

    for match in pattern.finditer(
        content
    ):

        try:

            value = match.group().decode(
                "utf-16-be",
                errors="ignore",
            ).strip()

        except Exception:

            continue

        if value:
            result.append(value)

    return result


# ---------------------------------------------------------------------------
# Property extraction
# ---------------------------------------------------------------------------


def _property_value(
    strings: list[str],
    name: str,
    start: int = 0,
    window: int = 12,
) -> str | None:

    for index in range(
        start,
        len(strings),
    ):

        if strings[index] != name:
            continue

        if name == "pxObjClass":
            # The class text itself looks like control text ("Rule-Obj-Flow"), so skipping control text here read a
            # value from a LATER string (the next property's). Take what immediately follows, or nothing.
            following = _clean(strings[index + 1]) if index + 1 < len(strings) else None
            if following and following not in PROPERTY_NAMES:
                return following
            continue

        for candidate in strings[
            index + 1:
            index + 1 + window
        ]:

            candidate = _clean(
                candidate
            )

            if (
                not candidate
                or candidate
                in PROPERTY_NAMES
                or _is_control(candidate)
            ):
                continue

            return candidate

    return None


def _all_property_values(
    strings: list[str],
    name: str,
) -> list[str]:

    values = []

    for index, value in enumerate(
        strings
    ):

        if value != name:
            continue

        # Start AT this occurrence: starting after it read the value of the NEXT
        # occurrence of the name, so the first (often the only) value was lost.
        candidate = _property_value(
            strings,
            name,
            index,
            8,
        )

        if candidate:
            values.append(candidate)

    return _dedupe(values)


def extract_properties(
    strings: list[str],
) -> dict:

    result = {}

    for name in PROPERTY_NAMES:

        values = _all_property_values(
            strings,
            name,
        )

        if values:

            result[name] = (
                values[0]
                if len(values) == 1
                else values
            )

    return result


def _record_metadata(
    strings: list[str],
) -> dict:

    def direct(
        name: str,
    ) -> str | None:

        for index, value in enumerate(
            strings[:-1]
        ):

            if value != name:
                continue

            candidate = _clean(
                strings[index + 1]
            )

            if candidate:
                return candidate

        return None

    return {
        "pxInsName":
            direct("pxInsName"),
        "pxObjClass":
            direct("pxObjClass"),
        "pyRuleName":
            direct("pyRuleName"),
        "pzInsKey":
            direct("pzInsKey"),
    }


# ---------------------------------------------------------------------------
# Record indexing
# ---------------------------------------------------------------------------


def build_record_index(
    content: bytes,
) -> list[dict]:
    """
    Build a record index once.
    """

    records = []

    position = 0

    while True:

        magic_position = content.find(
            RECORD_MAGIC,
            position,
        )

        if magic_position < 4:

            if magic_position < 0:
                break

            position = (
                magic_position + 4
            )

            continue

        offset = (
            magic_position - 4
        )

        try:

            parsed = (
                parse_record_sections(
                    content,
                    offset,
                )
            )

            rule_model = build_rule_model(parsed["sections"])
            strings = rule_model["strings"] or extract_utf16_strings(b"".join(parsed["sections"].values()))

            metadata = _record_metadata(strings)

            records.append(
                {
                    "offset": offset,
                    "record_size":
                        parsed[
                            "record_size"
                        ],
                    "metadata":
                        metadata,
                    "strings":
                        strings,
                    "sections": parsed["sections"],
                    "rule_model": rule_model,
                }
            )

        except Exception:
            pass

        position = (
            magic_position + 4
        )

    return records


def _expected_ins_name(
    rule: dict,
) -> str:

    class_name = (
        rule.get(
            "class_name",
            "",
        ).strip()
    )

    rule_name = (
        rule.get(
            "rule_name",
            "",
        ).strip()
    )

    if class_name and rule_name:
        return f"{class_name}!{rule_name}"

    # RULE-OBJ-CLASS records have no rule_name — pxInsName IS the class name.
    if class_name and rule.get("rule_type") == "RULE-OBJ-CLASS":
        return class_name

    return ""


def resolve_rule_record(
    record_index: list[dict],
    rule: dict,
) -> dict | None:
    """Resolve one rule only from rule-specific binary identity evidence.

    Generic rule type/class markers are never sufficient.  If the best
    evidence is tied across multiple PR7d records, resolution is ambiguous and
    therefore fails safely instead of choosing an arbitrary offset.
    """
    candidates: list[tuple[int, dict]] = []
    for record in record_index:
        score = _record_match_score(record, rule)
        if score > 0:
            candidates.append((score, record))

    if not candidates:
        return None

    best_score = max(score for score, _ in candidates)
    best = [record for score, record in candidates if score == best_score]
    if len(best) != 1:
        return None
    return best[0]


# ---------------------------------------------------------------------------
# Workflow graph
# ---------------------------------------------------------------------------


from parsers.workflow_topology import (
    reconstruct_topology,
)


def build_flow_graph(
    strings: list[str],
    rule: dict,
    flow_action_lookup: dict | None = None,
    rule_model: dict | None = None,
) -> dict:
    """
    Build a semantic workflow graph.

    No workflow-specific topology is encoded here.
    """

    topology = reconstruct_topology(
        strings,
        rule,
        flow_action_lookup,
        rule_model,
    )

    is_system_flow = bool(
        rule.get(
            "rule_name"
        )
        and rule.get(
            "rule_name",
            "",
        ).upper().startswith(
            "PY"
        )
    )

    return {
        "flow_name":
            rule.get(
                "rule_name",
                "",
            ),

        "display_name":
            topology.get(
                "display_name"
            )
            or rule.get(
                "rule_name",
                "",
            ),

        "display_name_source":
            topology.get(
                "display_name_source",
                "unknown",
            ),

        "class_name":
            rule.get(
                "class_name"
            ),

        "rule_version":
            rule.get(
                "rule_version"
            ),

        "ruleset":
            rule.get(
                "ruleset"
            ),

        "is_system_flow":
            is_system_flow,

        "nodes":
            topology["nodes"],

        "transitions":
            topology["edges"],

        "edges":
            topology["edges"],

        "workflow_evidence": {
            "flow_labels":
                topology["labels"],

            "compact_values":
                topology.get(
                    "compact_candidates",
                    [],
                ),

            "compact_candidates":
                topology.get(
                    "compact_candidates",
                    [],
                ),

            "resolved_compact_candidates":
                topology.get(
                    "resolved_compact_candidates",
                    [],
                ),

            "unresolved_compact_candidates":
                topology.get(
                    "unresolved_candidates",
                    [],
                ),

            "task_id_resolution":
                topology.get(
                    "task_map",
                    {},
                ),

            "process_model":
                topology.get(
                    "process_model",
                    {},
                ),
        },

        "topology_status": {
            "status": (
                "system_flow_discovered"
                if is_system_flow
                else topology[
                    "topology_status"
                ]
            ),

            "topology_expected":
                not is_system_flow,

            "resolved_edge_count":
                len(
                    topology["edges"]
                ),

            "binary_compact_discovered_count":
                topology.get(
                    "binary_compact_discovered_count",
                    0,
                ),

            "binary_compact_resolved_count":
                topology.get(
                    "binary_compact_resolved_count",
                    0,
                ),

            "binary_compact_unresolved_count":
                topology.get(
                    "binary_compact_unresolved_count",
                    0,
                ),

            "topology_unresolved_count": (
                0
                if is_system_flow
                else topology.get(
                    "topology_unresolved_count",
                    0,
                )
            ),

            "visual_unresolved_count":
                None,

            "topology_source":
                topology.get(
                    "topology_source",
                    "unknown",
                ),

            "process_model_activity_reference_count":
                topology[
                    "process_model"
                ].get(
                    "activity_reference_count",
                    0,
                ),

            "process_model_connector_reference_count":
                topology[
                    "process_model"
                ].get(
                    "connector_reference_count",
                    0,
                ),
        },
    }




_NAME_CHARS = "A-Za-z0-9_"
_OWN_TYPE = re.compile(r"^.{0,2}?((?:RULE|DATA|LINK)(?:-[A-Z0-9]+)+) ")


def _own_rule_type(key: str) -> str:
    """The rule type a record's own key starts with (the serializer may put one or two length bytes first), else ''."""
    match = _OWN_TYPE.match(str(key or "").upper())
    return match.group(1) if match else ""


def _names(blob: str, name: str) -> bool:
    """``name`` occurs in ``blob`` as a whole name: not inside a longer one (``MAKERREVIEW`` is not in ``MAKERREVIEW_FLOW``)."""
    return re.search(rf"(?<![{_NAME_CHARS}]){re.escape(name)}(?![{_NAME_CHARS}])", blob) is not None


def _record_match_score(
    record: dict,
    rule: dict,
) -> int:
    """Score a PR7d record against one contents.txt rule without reusing
    generic metadata as proof. The old resolver could map multiple FLOW
    rules to the same first weakly-matching record, which is exactly how
    distinct workflows ended up with the identical record offset.
    """
    metadata = record.get("metadata", {})
    strings = record.get("strings", []) or []
    ins_name = str(metadata.get("pxInsName") or "")
    obj_class = str(metadata.get("pxObjClass") or "").lower()
    py_rule_name = str(metadata.get("pyRuleName") or "")
    pz_key = str(metadata.get("pzInsKey") or "")
    rule_name = str(rule.get("rule_name") or "").strip()
    rule_type = str(rule.get("rule_type") or "").strip()
    class_name = str(rule.get("class_name") or "").strip()
    expected = _expected_ins_name(rule)
    blob = "\n".join(strings)
    score = 0

    if obj_class == "history-rule" or ins_name.startswith("HISTORY-RULE ") or pz_key.startswith("HISTORY-RULE "):
        return -100000

    # A record that states its own key names the rule it is. A rule of another type never takes it, however much of its name the text
    # contains (a flow action called "Review" must not take the record of the flow "Review_Flow").
    own_type = _own_rule_type(pz_key) or _own_rule_type(ins_name)
    if own_type and rule_type and own_type != rule_type.upper():
        return 0

    # Generic class/type markers are useful supporting evidence but can never
    # identify a specific rule by themselves. Without at least one rule-name
    # or instance-name match, assigning this record would risk borrowing a
    # different workflow's topology.
    identity_evidence = False
    if expected and ins_name == expected:
        score += 10000
        identity_evidence = True
    if expected and _names(blob, expected):
        score += 4000
        identity_evidence = True
    if rule_name and py_rule_name == rule_name:
        score += 3000
        identity_evidence = True
    if rule_name and rule_name in strings:
        score += 1800
        identity_evidence = True
    if rule_name and _names(blob, rule_name):
        score += 500
        identity_evidence = True
    if class_name and class_name in strings:
        score += 400
        # RULE-OBJ-CLASS records carry no rule_name — the class name IS the
        # full identity. Treat a direct class-name match in the binary strings
        # as sufficient identity evidence so these records are not abandoned.
        if rule_type == "RULE-OBJ-CLASS":
            identity_evidence = True
    if rule_type == FLOW_RULE_TYPE:
        if "Rule-Obj-Flow" in blob or "RULE-OBJ-FLOW" in blob:
            score += 250
        if rule_name and any(marker in blob for marker in (
            "Embed-Rule-Obj-Flow-FromTasks",
            "Embed-Rule-Obj-Flow-FromToTask",
            "Embed-Rule-Obj-Flow-ProcessModel",
            "Data-MO-Activity-",
            "Data-MO-Connector-Transition",
        )):
            score += 100

    return score if identity_evidence else 0


def resolve_rules_records(
    record_index: list[dict],
    rules: list[dict],
) -> dict[int, dict]:
    """Resolve a binary file's rules as a one-to-one assignment.

    Pega storage files can contain several PR7d records. Resolving each rule
    independently allowed the same weak candidate to be selected repeatedly.
    We first lock high-confidence exact matches, then assign remaining rules
    to the best unused evidence-backed record. This preserves the actual
    record identity and never fabricates a workflow from another rule.
    """
    candidates = []
    for rule_i, rule in enumerate(rules):
        for rec_i, record in enumerate(record_index):
            score = _record_match_score(record, rule)
            if score > 0:
                candidates.append((score, rule_i, rec_i))

    candidates.sort(key=lambda item: item[0], reverse=True)
    assigned = {}
    used_records = set()

    # Exact/high-confidence candidates first.
    for score, rule_i, rec_i in candidates:
        if rule_i in assigned or rec_i in used_records:
            continue
        assigned[rule_i] = record_index[rec_i]
        used_records.add(rec_i)

    return assigned

# ---------------------------------------------------------------------------
# Public record parser
# ---------------------------------------------------------------------------


def parse_instance_record(
    content: bytes,
    rule: dict,
    record: dict,
    flow_action_lookup: dict | None = None,
) -> dict:

    strings = record[
        "strings"
    ]

    metadata = record[
        "metadata"
    ]

    result = {
        "instance_key":
            rule.get(
                "instance_key"
            ),

        "storage_file":
            rule.get(
                "storage_file"
            ),

        "record_offset":
            record["offset"],

        "record_size":
            record[
                "record_size"
            ],

        "record_metadata":
            metadata,

        "sections": {
            name: len(data)
            for name, data
            in record[
                "sections"
            ].items()
        },

        "properties":
            extract_properties(
                strings
            ),

        "decoded_strings": strings,

        "rule_model": record.get("rule_model", {}),

        "flow_graph":
            None,

        "error":
            None,
    }

    if (
        rule.get(
            "rule_type"
        )
        == FLOW_RULE_TYPE
    ):

        result[
            "flow_graph"
        ] = build_flow_graph(
            strings,
            rule,
            flow_action_lookup,
            record.get("rule_model"),
        )

        # Preserve parser-proven native provenance on the canonical workflow.
        # Native export can then target the exact PR7d record that parsing
        # already proved, instead of re-solving identity from serialized
        # cross-references.  These values are discovered per export and are
        # never fixed offsets or application-specific assumptions.
        if result["flow_graph"] is not None:
            result["flow_graph"]["source_record_offset"] = record.get("offset")
            result["flow_graph"]["source_record_size"] = record.get("record_size")
            result["flow_graph"]["source_storage_file"] = rule.get("storage_file")
            result["flow_graph"]["source_instance_key"] = rule.get("instance_key")

    return result


def parse_instances_binary(
    content: bytes,
    rules: list[dict],
    flow_action_lookup: dict | None = None,
) -> list[dict]:
    """
    Parse current Pega rule records.
    """

    record_index = (
        build_record_index(
            content
        )
    )

    results = []
    assignments = resolve_rules_records(record_index, rules)

    # A rule the text scoring could not place is looked up by its exact key in the structural decoder's records.
    if len(assignments) < len(rules):
        offsets = {rec.key.strip().upper(): rec.offset for rec in pr7d.decode_bin(content, "").records}
        by_offset = {record["offset"]: record for record in record_index}
        for position, rule in enumerate(rules):
            offset = offsets.get(str(rule.get("instance_key") or "").strip().upper())
            if position not in assignments and offset in by_offset:
                assignments[position] = by_offset[offset]

    for rule_index_position, rule in enumerate(rules):

        record = assignments.get(rule_index_position)

        if record is None:

            results.append(
                {
                    "instance_key":
                        rule.get(
                            "instance_key"
                        ),
                    "storage_file":
                        rule.get(
                            "storage_file"
                        ),
                    "record_offset":
                        None,
                    "record_size":
                        None,
                    "sections":
                        {},
                    "properties":
                        {},
                    "decoded_strings":
                        [],
                    "flow_graph":
                        None,
                    "error":
                        (
                            "Current rule "
                            "record could not "
                            "be resolved."
                        ),
                }
            )

            continue

        results.append(
            parse_instance_record(
                content,
                rule,
                record,
                flow_action_lookup,
            )
        )

    return results