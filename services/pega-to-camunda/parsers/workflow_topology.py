"""
Generic Pega workflow topology reconstruction.

This module contains NO application-specific or workflow-specific names.

The workflow graph is reconstructed from generic Pega evidence:

- RULE-OBJ-FLOW metadata
- referenced RULE-OBJ-FLOWACTION rules
- display labels
- task identifiers
- process-model markers
- gateway/decision evidence
- compact FromToTask transition records

Important distinction:

    Visible workflow reconstruction
        !=
    Low-level compact binary decoding

A workflow may be reconstructed correctly while some compact binary
transition records remain unresolved. We report those states separately.
"""

from __future__ import annotations

import re
from difflib import SequenceMatcher

from parsers.operations import shape_operations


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

ASSIGNMENT_RE = re.compile(
    r"^(?:Assignment|ASSIGNMENT)[A-Za-z0-9_-]*$",
    re.I,
)

END_RE = re.compile(
    r"^END[A-Za-z0-9_-]+$",
    re.I,
)

# Pega reserves the "py"/"px" prefixes for its own built-in and system
# (exposed/internal) properties across every application. A bare compact
# identifier in this shape is schema-level Pega evidence, never real
# business/display text, regardless of which project produced the export.
PEGA_RESERVED_TOKEN_RE = re.compile(
    r"^p[xy][A-Z][A-Za-z0-9]*$"
)

CONDITION_VALUES = {
    "ALWAYS",
    "TRUE",
    "FALSE",
    "NEVER",
}

DISPLAY_PROPERTIES = (
    "pyActionPrompt",
    "pyCaption",
    "pyButtonLabel",
    "pyShapeDisplayName",
    "pyLabel",
)

TITLE_VALUES = {
    "[END]",
    "[DECISION]",
}

# Reserved Pega serialization property/keyword tokens. These are schema-level
# identifiers emitted by the Pega engine itself (never application data), so
# a serialized value that collapses onto one of these tokens is evidence of
# a missing/empty property rather than a real task name, label, or condition.
RESERVED_PROPERTY_NAMES = {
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
    "pyPropertySet",
    "pyPropertiesName",
    "pyPropertiesValue",
    "pyHistoryText",
    "pyOnlyGoingBack",
    "pyStartActivity",
    "pyEndingActivities",
}


# ---------------------------------------------------------------------------
# Generic helpers
# ---------------------------------------------------------------------------


def clean(value: str | None) -> str | None:
    """Normalize a string value."""

    if value is None:
        return None

    value = value.strip()

    return value or None


def normalize(value: str | None) -> str:
    """Normalize text for comparison."""

    if not value:
        return ""

    return re.sub(
        r"[^a-z0-9]+",
        "",
        value.lower(),
    )


def _is_control(value: str | None) -> bool:
    """Return True when the value is a serialized Pega control token."""

    if not value:
        return True

    return value.startswith(CONTROL_PREFIXES)


def human(value: str | None) -> bool:
    """
    Determine whether a value looks like human-facing workflow text.
    """

    if not value:
        return False

    value = value.strip()

    if not value:
        return False

    if value.upper() in CONDITION_VALUES:
        return False

    if value.upper() in TITLE_VALUES:
        return False

    if value in RESERVED_PROPERTY_NAMES:
        return False

    if PEGA_RESERVED_TOKEN_RE.fullmatch(value):
        return False

    if value.startswith(CONTROL_PREFIXES):
        return False

    if value.startswith(
        (
            "PYACTIONPROMPT!",
            "PYCAPTION!",
        )
    ):
        return False

    if re.fullmatch(
        r"[-+]?\d+(?:\.\d+)?",
        value,
    ):
        return False

    if re.fullmatch(
        r"\d{8}T\d{6}(?:\.\d+)?(?:\s+GMT)?",
        value,
    ):
        return False

    return True


def _valid_task_id(value: str | None) -> bool:
    """
    Like human(), but for pyFromTaskName/pyToTasks specifically.

    Unlike the compact/positional evidence format (where a bare number
    is genuinely ambiguous and human()'s numeric exclusion protects
    against misreading one), these fields are explicitly labeled, and
    Pega frequently assigns bare-integer internal shape ids there --
    rejecting them as "not human" silently dropped real transitions.
    The one real hazard the numeric exclusion guarded against (a
    stray pyLikelihood percentage swept into the target scan) is
    handled at the source by skipping that value pair directly -- see
    the pyLikelihood handling in extract_from_task_relationships.
    """

    if not value:
        return False

    value = value.strip()

    if not value:
        return False

    if value.upper() in TITLE_VALUES:
        return False

    if value in RESERVED_PROPERTY_NAMES:
        return False

    if PEGA_RESERVED_TOKEN_RE.fullmatch(value):
        return False

    if value.startswith(CONTROL_PREFIXES):
        return False

    if value.startswith(
        (
            "PYACTIONPROMPT!",
            "PYCAPTION!",
        )
    ):
        return False

    if re.fullmatch(
        r"\d{8}T\d{6}(?:\.\d+)?(?:\s+GMT)?",
        value,
    ):
        return False

    return True


def _is_end(value: str | None) -> bool:
    """Return True when the value represents an internal END node."""

    return bool(
        value
        and END_RE.fullmatch(
            value.strip()
        )
    )


def dedupe(values: list[str]) -> list[str]:
    """Remove duplicate values while preserving order."""

    result: list[str] = []
    seen: set[str] = set()

    for value in values:

        key = normalize(value)

        if not key:
            continue

        if key in seen:
            continue

        seen.add(key)
        result.append(value)

    return result


# ---------------------------------------------------------------------------
# Flow metadata extraction
# ---------------------------------------------------------------------------


def _reference_boundary(
    strings: list[str],
) -> int:
    """
    Find the beginning of the Pega rule-reference section.
    """

    for index, value in enumerate(strings):

        if value == "pxRuleReferences":
            return index

    return len(strings)


def extract_display_labels(
    strings: list[str],
) -> list[str]:
    """
    Extract human-facing workflow labels.

    Labels are derived from serialized Pega properties rather than
    application-specific names.
    """

    boundary = _reference_boundary(
        strings
    )

    labels: list[str] = []

    for value in strings:

        for prefix in DISPLAY_PROPERTIES:

            marker = prefix + " "

            if not value.startswith(marker):
                continue

            candidate = clean(
                value[len(marker):]
            )

            if human(candidate):
                labels.append(candidate)

            break

    # Some flow records expose task names before the rule-reference
    # section.
    for index, value in enumerate(
        strings[:boundary]
    ):

        if value not in {
            "pyTaskName",
            "pyTaskWhen",
            "pyFlowType",
        }:
            continue

        if index + 1 >= boundary:
            continue

        candidate = clean(
            strings[index + 1]
        )

        if (
            human(candidate)
            and not ASSIGNMENT_RE.match(candidate)
        ):
            labels.append(candidate)

    # Some exports serialize display properties as separate
    # property/value entries rather than a single "property value" string.
    for index, value in enumerate(
        strings[:-1],
    ):
        if value not in DISPLAY_PROPERTIES:
            continue

        candidate = clean(
            strings[index + 1]
        )

        if human(candidate):
            labels.append(candidate)

    return dedupe(labels)


def resolve_action_label(
    action_name: str,
    labels: list[str],
) -> str:
    """
    Resolve an internal flow-action name to its human-facing label.

    Resolution is evidence-based:

    1. Exact normalized match.
    2. Unique token match for short names.
    3. Similarity match for longer names.
    """

    key = normalize(action_name)

    if not key:
        return action_name

    # Exact match.
    for label in labels:

        if normalize(label) == key:
            return label

    # Short identifier -> unique token.
    if len(key) <= 7:

        token_matches: list[str] = []

        for label in labels:

            tokens = [
                normalize(part)
                for part in re.findall(
                    r"[A-Za-z0-9]+",
                    label,
                )
            ]

            if key in tokens:
                token_matches.append(label)

        if len(token_matches) == 1:
            return token_matches[0]

        return action_name

    # Similarity fallback.
    candidates: list[
        tuple[float, str]
    ] = []

    for label in labels:

        label_key = normalize(label)

        if not label_key:
            continue

        score = SequenceMatcher(
            None,
            key,
            label_key,
        ).ratio()

        if (
            key in label_key
            or label_key in key
        ):
            score += 0.25

        candidates.append(
            (
                score,
                label,
            )
        )

    if candidates:

        candidates.sort(
            reverse=True
        )

        if candidates[0][0] >= 0.70:
            return candidates[0][1]

    return action_name


# ---------------------------------------------------------------------------
# Compact FromToTask extraction
# ---------------------------------------------------------------------------


def extract_compact_block(
    strings: list[str],
) -> list[str]:
    """
    Extract the serialized FromToTask block.

    This function does NOT interpret the binary transitions.
    It only isolates the evidence for later analysis.
    """

    start = next(
        (
            index + 1
            for index, value in enumerate(strings)
            if value.startswith(
                "@Z:G*NEmbed-Rule-Obj-Flow-FromToTask:"
            )
        ),
        None,
    )

    if start is None:
        return []

    end = next(
        (
            index
            for index in range(
                start,
                len(strings),
            )
            if strings[index].startswith(
                "@Z:L*NEmbed-Rule-Obj-Flow-FromTasks:"
            )
        ),
        len(strings),
    )

    return [
        value
        for value in strings[start:end]
        if (
            value
            and not value.startswith("@Z:")
            and value
            not in {
                "pyPropertiesValue",
                "pyPropertySet",
            }
        )
    ]


def _transition_ids(
    block: list[str],
) -> list[str]:
    """Return unique compact transition identifiers."""

    def transition_number(
        value: str,
    ) -> int:

        match = re.search(
            r"\d+",
            value,
        )

        return (
            int(match.group())
            if match
            else 0
        )

    return sorted(
        {
            value
            for value in block
            if TRANSITION_RE.fullmatch(value)
        },
        key=transition_number,
    )


def extract_internal_task_map(
    strings: list[str],
) -> dict[str, str]:
    """
    Resolve internal task identifiers where the export exposes
    sufficient local metadata.
    """

    mapping: dict[str, str] = {}

    last_task_name: str | None = None

    for index, value in enumerate(
        strings
    ):

        if (
            value == "pyTaskName"
            and index + 1 < len(strings)
        ):

            candidate = clean(
                strings[index + 1]
            )

            if human(candidate):
                last_task_name = candidate

        elif (
            value == "pyTaskID"
            and index + 1 < len(strings)
        ):

            candidate = clean(
                strings[index + 1]
            )

            if candidate and not _is_control(candidate):
                if last_task_name:
                    mapping[
                        candidate
                    ] = last_task_name

        elif value == "pyTaskWhen":
            # pyTaskWhen is transition condition evidence, not a task caption.
            # Treating arbitrary condition text as a task-map display label made
            # conditional sources appear renamed after round-trip parsing.
            # Ownership stays with the transition block decoded elsewhere.
            continue

        elif (
            value == "pyFlowType"
            and index + 1 < len(strings)
        ):

            candidate = clean(
                strings[index + 1]
            )

            if human(candidate):

                for next_value in strings[
                    index + 2:index + 7
                ]:

                    if ASSIGNMENT_RE.match(
                        next_value or ""
                    ):

                        mapping.setdefault(
                            next_value,
                            candidate,
                        )

                        break

    return mapping


# ---------------------------------------------------------------------------
# Process model
# ---------------------------------------------------------------------------


def extract_process_model_signals(
    strings: list[str],
) -> dict:
    """
    Extract generic process-model evidence.
    """

    text = " ".join(strings)

    gateway_types = [
        value
        for value in strings
        if value.startswith(
            "Data-MO-Gateway-"
        )
    ]

    gateway_labels: list[str] = []
    expressions: list[str] = []

    for index, value in enumerate(
        strings[:-1]
    ):

        candidate = clean(
            strings[index + 1]
        )

        if (
            value
            in {
                "pyCaption",
                "pyActionPrompt",
            }
            and candidate
            and any(
                key in candidate.lower()
                for key in (
                    "decision",
                    "gateway",
                )
            )
        ):

            gateway_labels.append(
                candidate
            )

        if (
            value == "pyOnlyGoingBack"
            and candidate
            and any(
                operator in candidate
                for operator in (
                    "==",
                    "!=",
                    ">",
                    "<",
                )
            )
        ):

            expressions.append(
                candidate
            )

    activity_count = sum(
        value.startswith(
            "Data-MO-Activity-"
        )
        for value in strings
    )

    connector_count = sum(
        value
        == "Data-MO-Connector-Transition"
        for value in strings
    )

    start_activity = None
    ending_activities: list[str] = []

    for index, value in enumerate(strings[:-1]):
        if value == "pyStartActivity":
            # A blank pyStartActivity serializes as the property name
            # with nothing after it -- the next token is then the
            # FOLLOWING property's key, not a value. Reading it
            # unguarded (as this used to) picks up things like
            # "pyCanStartInteractively" as if it were the actual first
            # shape's id, which then blocks the boundary-start edge
            # synthesis in _ensure_boundary_nodes since it never
            # matches a real root node. _next_value already knows how
            # to recognize "next token is really another property key"
            # and returns None in that case.
            candidate = _next_value(
                strings,
                index + 1,
            )
            if candidate:
                start_activity = candidate
                break

    for index, value in enumerate(strings[:-1]):
        if value == "pyEndingActivities":
            candidate = _next_value(
                strings,
                index + 1,
            )
            if candidate:
                ending_activities.append(candidate)

    return {
        "has_start": (
            "Data-MO-Event-Start"
            in text
        ),
        "has_end": (
            "Data-MO-Event-End"
            in text
        ),
        "start_activity": start_activity,
        "ending_activities": dedupe(
            ending_activities
        ),
        "gateway_types": dedupe(
            gateway_types
        ),
        "gateway_labels": dedupe(
            gateway_labels
        ),
        "expressions": expressions,
        "activity_reference_count": (
            activity_count
        ),
        "connector_reference_count": (
            connector_count
        ),
    }


# ---------------------------------------------------------------------------
# Explicit task relationships
# ---------------------------------------------------------------------------


def _next_value(
    values: list[str],
    start: int,
    *,
    stop_values: set[str] | None = None,
) -> str | None:
    """Return the next usable serialized value."""

    stop_values = stop_values or set()

    for value in values[start:]:
        candidate = clean(value)

        if not candidate:
            continue

        if candidate in stop_values:
            return None

        if candidate.startswith("@Z:"):
            continue

        if candidate.startswith("Embed-"):
            continue

        # A reserved property token in the "value" position means the
        # current property has no serialized value (the next property's
        # key immediately follows it) rather than a usable value.
        if (
            candidate in RESERVED_PROPERTY_NAMES
            or PEGA_RESERVED_TOKEN_RE.fullmatch(candidate)
        ):
            return None

        return candidate

    return None


def extract_from_task_relationships(
    strings: list[str],
) -> list[dict]:
    """
    Decode explicit Pega FromTasks relationships.

    Pega stores a task relationship as a serialized block containing
    pyFromTaskName, pyToTasks and pyID. These fields are the strongest
    available topology evidence and are preferred over action ordering.
    """

    relationships: list[dict] = []

    block_starts = [
        index
        for index, value in enumerate(strings)
        if value == "Embed-Rule-Obj-Flow-FromTasks"
    ]

    for block_start in block_starts:
        end = next(
            (
                index
                for index in range(block_start + 1, len(strings))
                if strings[index]
                == "Embed-Rule-Obj-Flow-FromTasks"
                or strings[index]
                == "@Z:L*NEmbed-Rule-Obj-Flow-FromTasks:"
            ),
            len(strings),
        )

        block = strings[block_start:end]

        from_index = next(
            (
                index
                for index, value in enumerate(block)
                if value == "pyFromTaskName"
            ),
            None,
        )

        if from_index is None:
            continue

        source = _next_value(
            block,
            from_index + 1,
        )

        to_index = next(
            (
                index
                for index in range(from_index + 1, len(block))
                if block[index] == "pyToTasks"
            ),
            None,
        )

        if source is None or to_index is None:
            continue

        # A source task identifier is never a reserved Pega token or
        # other non-identifier serialization noise (bare integers ARE
        # allowed -- see _valid_task_id). The "ALWAYS"/"TRUE"/"FALSE"/
        # "NEVER" markers are the one legitimate exception: they
        # represent the implicit start boundary and are handled
        # explicitly below.
        if (
            source.upper() not in CONDITION_VALUES
            and not _valid_task_id(source)
        ):
            continue

        transition_index = next(
            (
                index
                for index in range(to_index + 1, len(block))
                if block[index] == "pyID"
            ),
            None,
        )

        target_values: list[str] = []

        if transition_index is None:
            target_end = len(block)
        else:
            target_end = transition_index

        target_slice = block[to_index + 1:target_end]
        slice_index = 0

        while slice_index < len(target_slice):
            candidate = clean(target_slice[slice_index])

            # pyLikelihood's percentage value is routing metadata, not
            # a candidate target task id -- skip the marker AND its
            # paired value so it never becomes a phantom edge target
            # (this is what makes it safe to allow bare-integer task
            # ids everywhere else in this loop).
            if candidate == "pyLikelihood":
                slice_index += 2
                continue

            if not candidate:
                slice_index += 1
                continue

            if candidate.startswith("@Z:"):
                slice_index += 1
                continue

            if candidate.startswith("Embed-"):
                slice_index += 1
                continue

            if candidate in {
                "pyPropertySet",
                "pyPropertiesName",
                "pyPropertiesValue",
                "pyHistoryText",
            }:
                break

            if candidate == "pyToTasks":
                break

            target_values.append(candidate)
            slice_index += 1

        transition_id = None

        if transition_index is not None:
            transition_id = _next_value(
                block,
                transition_index + 1,
            )

        # Conditions are stored in the same serialized task block.
        condition_type = None
        condition_when = None
        condition_status = None

        for index, value in enumerate(block):
            if value != "pyTaskStatusOrWhen":
                continue

            status_index = index + 1
            status_value = _next_value(
                block,
                status_index,
            )

            if status_value:
                condition_type = status_value

        for index, value in enumerate(block):
            if value != "pyTaskWhen":
                continue

            candidate = _next_value(
                block,
                index + 1,
            )
            if candidate:
                condition_when = candidate

        for index, value in enumerate(block):
            if value != "pyTaskStatus":
                continue

            candidate = _next_value(
                block,
                index + 1,
            )
            if candidate:
                condition_status = candidate

        # "ALWAYS" is Pega's serialized marker for an unconditional
        # transition. It carries no decision-branch information, so it
        # is treated the same way compact transition evidence already
        # treats it elsewhere in this module: as no condition at all.
        if (
            condition_type
            and condition_type.upper() == "ALWAYS"
        ):
            condition_type = None

        condition = None

        if condition_type or condition_when or condition_status:
            condition = {
                "type": condition_type,
                "when": condition_when,
                "status": condition_status,
            }

        for target in dedupe(target_values):
            # A real target task identifier is never a reserved Pega
            # token or other non-identifier serialization noise (bare
            # integers ARE allowed -- see _valid_task_id). The
            # terminal END marker is the other exception.
            if not _is_end(target) and not _valid_task_id(target):
                continue

            if _is_end(target):
                target_value = "__END__"
            else:
                target_value = target

            source_value = (
                "__START__"
                if source.upper() in CONDITION_VALUES
                else source
            )

            relationships.append(
                {
                    "id": transition_id,
                    "from": source_value,
                    "to": target_value,
                    "condition": condition,
                    "evidence_type": "explicit_task_properties",
                    "verified": True,
                    "evidence": {
                        "source": "pyFromTaskName",
                        "target": "pyToTasks",
                        "transition": "pyID",
                    },
                }
            )

    return relationships


# ---------------------------------------------------------------------------
# Connector/router transition evidence
# ---------------------------------------------------------------------------


def extract_connector_relationships(
    strings: list[str],
) -> list[dict]:
    """
    Decode Pega process-model connector/router transitions.

    Many modern Pega flows (case-stage flows, and flows built with
    gateway/router/split shapes) express a shape-to-shape transition
    through a `Data-MO-Connector-Transition` block carrying `pyFrom` /
    `pyTo` (and sometimes `pyRouteTo`) rather than the classic
    `Embed-Rule-Obj-Flow-FromTasks` `pyFromTaskName` / `pyToTasks` /
    `pyID` triple `extract_from_task_relationships` reads. Both the block
    marker and the property names are Pega-platform-reserved (already
    tracked generically elsewhere in this module/`PROPERTY_NAMES`), used
    identically across every Pega application -- this is not specific to
    any one project, it is a second, equally generic evidence pattern for
    the same underlying fact (one shape routes to another).
    """

    relationships: list[dict] = []

    for block in _extract_marker_blocks(
        strings,
        "Data-MO-Connector-Transition",
    ):
        source = _block_property(block, "pyFrom")
        target = (
            _block_property(block, "pyTo")
            or _block_property(block, "pyRouteTo")
        )

        if not source or not target:
            continue

        if source.upper() not in CONDITION_VALUES and not _valid_task_id(source):
            continue

        if not _is_end(target) and not _valid_task_id(target):
            continue

        condition_type = _block_property(block, "pyConditionType")
        condition_when = _block_property(block, "pyExpression")

        condition = None
        if condition_type and condition_type.upper() != "ALWAYS":
            condition = {"type": condition_type, "when": condition_when}
        elif condition_when:
            condition = {"type": None, "when": condition_when}

        transition_id = _block_property(block, "pyID") or _block_property(block, "pyMOId")

        relationships.append(
            {
                "id": transition_id,
                "from": "__START__" if source.upper() in CONDITION_VALUES else source,
                "to": "__END__" if _is_end(target) else target,
                "condition": condition,
                "evidence_type": "connector_transition",
                "verified": True,
                "evidence": {
                    "source": "pyFrom",
                    "target": "pyTo/pyRouteTo",
                    "marker": "Data-MO-Connector-Transition",
                },
            }
        )

    return relationships


# ---------------------------------------------------------------------------
# Compact transition evidence
# ---------------------------------------------------------------------------


def extract_compact_relationships(
    block: list[str],
) -> list[dict]:
    """
    Decode compact FromToTask triples conservatively.

    A compact transition is accepted only when the transition identifier
    has a usable predecessor and successor. Condition-only entries such as
    `TransitionX -> ALWAYS` are retained as evidence but are not promoted
    to visible graph edges.
    """

    relationships: list[dict] = []

    for index, value in enumerate(block):
        if not TRANSITION_RE.fullmatch(value):
            continue

        left_index = index - 1
        right_index = index + 1

        left = (
            clean(block[left_index])
            if left_index >= 0
            else None
        )
        right = (
            clean(block[right_index])
            if right_index < len(block)
            else None
        )

        if not left or not right:
            continue

        if left.upper() in CONDITION_VALUES:
            continue

        if right.upper() in CONDITION_VALUES:
            continue

        # A real task identifier is never a bare number or other
        # non-identifier serialization noise (for example a
        # `pyLikelihood` percentage sitting next to a transition marker).
        if not human(left):
            continue

        if not human(right):
            continue

        # A neighbor that is itself a transition identifier means this
        # occurrence sits between two consecutive transition markers
        # rather than between a real from-task and to-task. Treating it
        # as a usable predecessor/successor would fabricate a task node
        # out of another transition's own identifier.
        if TRANSITION_RE.fullmatch(left):
            continue

        if TRANSITION_RE.fullmatch(right):
            continue

        # Pega END identifiers are terminal when they appear as the
        # destination. Preserve an END-named source as serialized because
        # some exports use that identifier as an intermediate task key.
        # A serialized END marker is a terminal destination, never a
        # legitimate outgoing source. Treating it as a source is what can
        # create impossible edges such as ENDxx -> ServiceDate.
        if _is_end(left):
            continue

        # A condition is written as a property followed by its quoted value
        # (.Flag "True"). That pair is the transition's condition, never a step.
        if _is_condition_pair(block, left_index) or _is_condition_pair(block, right_index):
            continue

        source = left

        if _is_end(right):
            target = "__END__"
        else:
            target = right

        if _is_serialization_noise(source) or _is_serialization_noise(target):
            continue

        relationships.append(
            {
                "id": value,
                "from": source,
                "to": target,
                "condition": None,
                "evidence_type": "compact_from_to_task",
                "verified": True,
                "evidence": {
                    "type": "compact_from_to_task",
                    "source_position": left_index,
                    "transition_position": index,
                    "target_position": right_index,
                },
            }
        )

    return relationships


# Pega task identifiers are plain names such as "Assignment1" or ".AppealLevel".
# Binary record fragments ("r@Z:L*NEmbed-Rule-Obj-Flow-FromTasks:") carry these
# characters or markers and are never a workflow step, wherever they start.
_SERIALIZATION_NOISE_RE = re.compile(r"[@*:\\]|Embed-|Rule-Obj")


def _is_serialization_noise(value: str) -> bool:
    return bool(_SERIALIZATION_NOISE_RE.search(value))


def _is_condition_pair(block: list[str], index: int) -> bool:
    """True when block[index] is a ".Property" directly followed by a quoted value."""
    token = (block[index] or "").strip()

    return (
        token.startswith(".")
        and index + 1 < len(block)
        and (block[index + 1] or "").strip().startswith('"')
    )


def _relationship_key(
    relationship: dict,
) -> tuple[str, str, str]:
    """Create a normalized relationship identity."""

    condition = relationship.get("condition")

    if isinstance(condition, dict):
        condition_key = "|".join(
            str(condition.get(key) or "").lower()
            for key in ("type", "when", "status")
        )
    else:
        condition_key = str(condition or "").lower()

    return (
        normalize(relationship.get("from")),
        normalize(relationship.get("to")),
        condition_key,
    )


def _merge_relationships(
    explicit: list[dict],
    compact: list[dict],
) -> tuple[list[dict], list[dict]]:
    """
    Merge explicit and compact evidence.

    Explicit task properties always win when both sources describe the
    same relationship. Compact relationships are used only when they add
    a new edge.
    """

    result: list[dict] = []
    unresolved: list[dict] = []
    seen: set[tuple[str, str, str]] = set()

    for relationship in explicit + compact:
        source = relationship.get("from")
        target = relationship.get("to")

        if not source or not target:
            unresolved.append(relationship)
            continue

        key = _relationship_key(relationship)

        if key in seen:
            continue

        seen.add(key)
        result.append(relationship)

    return result, unresolved


# ---------------------------------------------------------------------------
# Process-model evidence
# ---------------------------------------------------------------------------


def _extract_marker_blocks(
    strings: list[str],
    prefix: str,
) -> list[list[str]]:
    """Extract marker blocks without letting unrelated objects leak in."""
    starts = [index for index, value in enumerate(strings) if value.startswith(prefix)]
    blocks: list[list[str]] = []
    for start in starts:
        end = len(strings)
        for index in range(start + 1, len(strings)):
            value = strings[index]
            # Any new serialized object starts a new ownership scope. A matching
            # @Z:L close also ends this block even if no next object follows.
            if value.startswith(("Data-MO-", "Embed-", "Rule-Obj-", "Rule-HTML-")):
                end = index; break
            if value.startswith("@Z:L*"):
                end = index; break
        blocks.append(strings[start:end])
    return blocks

def _block_property(
    block: list[str],
    property_name: str,
) -> str | None:
    """Read the first usable property value from a serialized block."""

    for index, value in enumerate(block[:-1]):
        if value != property_name:
            continue

        candidate = clean(block[index + 1])

        if (
            candidate
            and not candidate.startswith("@Z:")
            and not candidate.startswith("Embed-")
        ):
            return candidate

    return None


def _canonical_activity_type(object_type: str) -> str:
    """Map a native Pega activity marker to the canonical graph type.

    This uses only structural type evidence encoded in the current rule; it
    never depends on application/workflow/node names. Unknown markers retain
    the generic process_model_activity type rather than being guessed.
    """
    marker = str(object_type or "").lower()
    if any(token in marker for token in ("router", "gateway", "decision", "split")):
        return "decision"
    if "assignment" in marker:
        return "assignment"
    if any(token in marker for token in ("subprocess", "sub-process", "subflow")):
        return "subprocess"
    if marker.endswith("-activity") or "-activity-utility" in marker:
        return "activity"
    return "process_model_activity"


# Pega names generated shapes "<Kind><number>": Assignment1, Utility23, Router2.
_SHAPE_ID_RE = re.compile(r"[A-Za-z]+\d+")


def _compact_shape_id(block: list[str]) -> str | None:
    """The shape id of a compact-layout block.

    The compact layout drops property names, so the first value after a
    Data-MO-Activity-* marker is the shape's own id (for example "Assignment1").
    Anything that is not shaped like a generated id is not taken.
    """
    for value in block[1:3]:
        candidate = clean(value)

        if (
            candidate
            and _SHAPE_ID_RE.fullmatch(candidate)
            and not TRANSITION_RE.fullmatch(candidate)
            and not _is_end(candidate)
            and _valid_task_id(candidate)
        ):
            return candidate

    return None


def _task_map_shapes(
    task_map: dict[str, str],
    known_ids: set[str],
) -> list[dict]:
    """Shapes the flow itself declares through pyTaskID / pyTaskName pairs."""
    shapes = []

    for task_id, task_name in task_map.items():
        if task_id in known_ids or not _SHAPE_ID_RE.fullmatch(task_id):
            continue

        object_type = "Data-MO-Activity-" + re.match(r"[A-Za-z]+", task_id).group(0)

        shapes.append(
            {
                "id": task_id,
                "name": task_name,
                "display_name": task_name,
                "object_type": object_type,
                "type": _canonical_activity_type(object_type),
                "evidence_type": "task_map",
            }
        )

    return shapes


def extract_process_model_activities(
    strings: list[str],
) -> list[dict]:
    """
    Extract visible process-model activities without assuming application
    names or a fixed Pega project shape.
    """

    activities: list[dict] = []

    for block in _extract_marker_blocks(
        strings,
        "Data-MO-Activity-",
    ):
        object_type = block[0]

        display_name = (
            _block_property(
                block,
                "pyShapeDisplayName",
            )
            or _block_property(
                block,
                "pyFlowAction",
            )
            or _block_property(
                block,
                "pyBusinessLogicDecisionTree",
            )
            or _block_property(
                block,
                "pyTaskName",
            )
        )

        explicit_identity = (
            _block_property(block, "pyID")
            or _block_property(block, "pyMOId")
            or _block_property(block, "pyActivityID")
        )
        # A bare Data-MO-Activity-* type token is a schema reference, not proof
        # of a concrete shape instance. Only materialize a node when this block
        # exposes an object identity or a human-facing shape/action value.
        compact_identity = None

        if not explicit_identity:
            compact_identity = _compact_shape_id(block)
            explicit_identity = compact_identity

        if not explicit_identity and not display_name:
            continue

        if not display_name:
            display_name = explicit_identity

        # Connector records refer to the serialized object identity, not the
        # human-readable caption. Preserve that identity whenever the rule
        # exposes it; display_name remains presentation-only.
        internal_id = explicit_identity or display_name
        # Marker blocks in older PR7d layouts can contain a following flow
        # transition before the next activity marker. A transition identifier
        # is not an activity identity.
        if str(internal_id).lower().startswith("transition"):
            internal_id = display_name

        activities.append(
            {
                "id": internal_id,
                "name": display_name,
                "display_name": display_name,
                "object_type": object_type,
                "type": _canonical_activity_type(object_type),
                "evidence_type": (
                    "compact_shape"
                    if compact_identity
                    else "process_model_activity"
                ),
            }
        )

    return dedupe_records(activities)


def extract_model_activities(
    rule_model: dict | None,
) -> list[dict]:
    """Extract activities from section-aware decoded blocks.

    Older logic only looked for plain ``Data-MO-Activity-*`` strings. In
    many PR7d exports the marker is embedded in an ``@Z:G*`` token, so the
    workflow had real shapes but the scanner reported zero nodes.
    """
    activities = []
    for block in (rule_model or {}).get("blocks", []):
        marker = str(block.get("marker") or "")
        if not marker.startswith("Data-MO-Activity-"):
            continue
        props = block.get("properties") or {}

        def first(*names):
            for name in names:
                values = props.get(name) or []
                if values:
                    value = clean(str(values[0]))
                    if value:
                        return value
            return None

        identity = first("pyID", "pyMOId", "pyActivityID", "pyTaskID", "pyTaskName")
        display = first(
            "pyShapeDisplayName", "pyCaption", "pyLabel", "pyFlowAction",
            "pyBusinessLogicDecisionTree", "pyTaskName"
        ) or identity
        if not identity and not display:
            continue
        identity = identity or display
        if str(identity).lower().startswith("transition"):
            continue
        activities.append({
            "id": str(identity),
            "name": str(display),
            "display_name": str(display),
            "object_type": marker,
            "type": _canonical_activity_type(marker),
            "evidence_type": "decoded_rule_model_activity",
        })
    return dedupe_records(activities)


def dedupe_records(
    records: list[dict],
) -> list[dict]:
    """Deduplicate records by normalized identifier."""

    result: list[dict] = []
    seen: set[str] = set()

    for record in records:
        identifier = (
            record.get("id")
            or record.get("name")
        )

        key = normalize(str(identifier or ""))

        if not key or key in seen:
            continue

        seen.add(key)
        result.append(record)

    return result


# ---------------------------------------------------------------------------
# Generic graph construction
# ---------------------------------------------------------------------------


def _display_for(
    value: str,
    labels: list[str],
    task_map: dict[str, str] | None = None,
) -> str:
    """Resolve an internal name to the best available Pega label."""

    if value in {"__START__", "__END__"}:
        return {
            "__START__": "Start",
            "__END__": "End",
        }[value]

    if task_map and value in task_map:
        value = task_map[value]

    return resolve_action_label(
        value,
        labels,
    )


def _node(
    node_id: str,
    name: str,
    node_type: str,
    evidence: str,
    *,
    display_name: str | None = None,
    verified: bool = True,
) -> dict:
    return {
        "id": node_id,
        "name": name,
        "display_name": display_name or name,
        "type": node_type,
        "evidence_type": evidence,
        "verified": verified,
    }


def _edge(
    edge_id: str,
    source: str,
    target: str,
    *,
    condition: object | None = None,
    evidence: str,
    verified: bool = True,
) -> dict:
    result = {
        "id": edge_id,
        "from": source,
        "to": target,
        "evidence_type": evidence,
        "verified": verified,
    }

    if condition:
        result["condition"] = condition

    return result


def _build_graph_nodes(
    relationships: list[dict],
    activities: list[dict],
    labels: list[str],
    process: dict,
    task_map: dict[str, str] | None = None,
) -> list[dict]:
    """
    Build nodes strictly from relationship/process-model evidence.
    """

    node_ids: dict[str, dict] = {}

    def add(
        identifier: str,
        *,
        node_type: str = "task",
        evidence: str = "relationship",
        display_name: str | None = None,
        verified: bool = True,
    ) -> None:
        if not identifier:
            return

        if identifier not in node_ids:
            node_ids[identifier] = _node(
                identifier,
                identifier,
                node_type,
                evidence,
                display_name=display_name or _display_for(
                    identifier,
                    labels,
                    task_map,
                ),
                verified=verified,
            )
            return

        existing = node_ids[identifier]

        if existing["type"] in {"task", "process_model_activity"} and node_type not in {"task", "process_model_activity"}:
            # Relationship evidence establishes identity before the decoded
            # activity block is visited. Preserve the more specific canonical
            # type carried by that native activity marker instead of leaving
            # every connected activity flattened to generic ``task``.
            existing["type"] = node_type

        if display_name and existing["display_name"] == identifier:
            existing["display_name"] = display_name

    if process.get("has_start") or any(
        relationship.get("from") == "__START__"
        for relationship in relationships
    ):
        add(
            "__START__",
            node_type="start",
            evidence="process_model",
            display_name="Start",
        )

    for relationship in relationships:
        source = relationship.get("from")
        target = relationship.get("to")

        if source and source != "__END__":
            add(
                source,
                evidence=relationship.get(
                    "evidence_type",
                    "relationship",
                ),
            )

        if target and target != "__START__":
            if target == "__END__":
                add(
                    "__END__",
                    node_type="end",
                    evidence="process_model",
                    display_name="End",
                )
            else:
                add(
                    target,
                    evidence=relationship.get(
                        "evidence_type",
                        "relationship",
                    ),
                )

    for activity in activities:
        identifier = str(
            activity.get("id")
            or activity.get("name")
            or ""
        )

        if not identifier:
            continue

        add(
            identifier,
            node_type=str(
                activity.get(
                    "type",
                    "process_model_activity",
                )
            ),
            evidence="process_model_activity",
            display_name=str(
                activity.get(
                    "display_name"
                )
                or activity.get("name")
                or identifier
            ),
        )

    # Shapes read from the page structure carry their own caption and class. They
    # replace whatever a connector-only lookup produced for the same id.
    for activity in activities:
        if activity.get("evidence_type") != "decoded_flow_page":
            continue

        node = node_ids.get(str(activity.get("id")))

        if not node:
            continue

        node["display_name"] = activity["display_name"]
        node["type"] = activity["type"]
        node["object_type"] = activity.get("object_type")
        node["evidence_type"] = "decoded_flow_page"

        if activity.get("operations"):
            node["operations"] = activity["operations"]

    # A node with multiple outgoing relationships or explicit conditions
    # is semantically a routing decision even if the Pega export does not
    # expose a dedicated gateway object.
    outgoing_counts: dict[str, int] = {}
    conditional_sources: set[str] = set()

    for relationship in relationships:
        source = relationship.get("from")

        if not source or source in {"__START__", "__END__"}:
            continue

        outgoing_counts[source] = (
            outgoing_counts.get(source, 0) + 1
        )

        if relationship.get("condition"):
            conditional_sources.add(source)

    for source in set(outgoing_counts) | conditional_sources:
        node = node_ids.get(source)

        if not node:
            continue

        # A shape whose class was read from the record is never re-typed.
        if node.get("evidence_type") == "decoded_flow_page":
            continue

        if (
            outgoing_counts.get(source, 0) > 1
            or source in conditional_sources
        ):
            # Preserve stronger native shape evidence. A serialized
            # Data-MO-Activity-Assignment remains an assignment even when an
            # outgoing transition is conditional; topology semantics must not
            # erase the source artifact's explicit object kind. Only generic
            # activity/task nodes are upgraded when no stronger type evidence
            # exists.
            if str(node.get("type") or "") in {
                "", "task", "activity", "process_model_activity", "unknown"
            }:
                node["type"] = "decision"

    return list(node_ids.values())


def _build_graph_edges(
    relationships: list[dict],
) -> list[dict]:
    """Convert evidence relationships into canonical graph edges."""

    edges: list[dict] = []
    seen: set[tuple[str, str, str]] = set()

    for index, relationship in enumerate(relationships):
        source = relationship.get("from")
        target = relationship.get("to")

        if not source or not target:
            continue

        key = _relationship_key(relationship)

        if key in seen:
            continue

        seen.add(key)

        edges.append(
            _edge(
                str(
                    relationship.get("id")
                    or f"edge-{index + 1}"
                ),
                source,
                target,
                condition=relationship.get(
                    "condition"
                ),
                evidence=relationship.get(
                    "evidence_type",
                    "relationship",
                ),
                verified=bool(
                    relationship.get(
                        "verified",
                        True,
                    )
                ),
            )
        )

    return edges


def _ensure_boundary_nodes(
    nodes: list[dict],
    edges: list[dict],
    process: dict,
    task_map: dict[str, str] | None = None,
    *,
    connect_boundaries: bool = True,
) -> None:
    """
    Add boundary nodes and only connect them when the serialized evidence
    identifies an unambiguous boundary.

    We intentionally do not connect every root/sink automatically. A
    Pega export can contain disconnected process-model evidence, and
    inventing Start/End edges would make the graph look complete when it
    is not.
    """

    node_map = {
        node["id"]: node
        for node in nodes
    }

    if process.get("has_start") or "__START__" in node_map:
        if "__START__" not in node_map:
            nodes.insert(
                0,
                _node(
                    "__START__",
                    "Start",
                    "start",
                    "process_model",
                    display_name="Start",
                ),
            )
            node_map["__START__"] = nodes[0]

    if process.get("has_end") or "__END__" in node_map:
        if "__END__" not in node_map:
            nodes.append(
                _node(
                    "__END__",
                    "End",
                    "end",
                    "process_model",
                    display_name="End",
                )
            )
            node_map["__END__"] = nodes[-1]

    # When the connectors themselves were read, they already say what touches
    # Start and End; nothing more is added.
    if not connect_boundaries:
        return

    existing = {
        (edge["from"], edge["to"])
        for edge in edges
    }

    # All decoded non-boundary shapes participate in connectivity analysis.
    real_ids = {
        node["id"]
        for node in nodes
        if node["id"] not in {"__START__", "__END__"}
    }

    incoming = {
        node_id: 0
        for node_id in real_ids
    }

    outgoing = {
        node_id: 0
        for node_id in real_ids
    }

    for edge in edges:
        if edge["to"] in incoming:
            incoming[edge["to"]] += 1

        if edge["from"] in outgoing:
            outgoing[edge["from"]] += 1

    # A shape with no connection at all is evidence of a shape, not of where
    # the flow begins or ends, so it takes no part in choosing the boundary.
    roots = [
        node_id
        for node_id in real_ids
        if incoming[node_id] == 0 and outgoing[node_id] > 0
    ]

    sinks = [
        node_id
        for node_id in real_ids
        if outgoing[node_id] == 0 and incoming[node_id] > 0
    ]

    start_activity = process.get("start_activity")

    # Prefer an explicitly serialized start activity even when other
    # disconnected evidence creates additional roots. Only fall back to a
    # single root when the export provides no explicit target.
    start_target = None
    if start_activity:
        start_target = str(start_activity)
        if start_target not in real_ids and task_map:
            mapped = task_map.get(start_target)
            if mapped in real_ids:
                start_target = mapped
            else:
                start_target = None

    if start_target is None and len(roots) == 1:
        start_target = roots[0]

    if "__START__" in node_map and start_target in real_ids:
        if ("__START__", start_target) not in existing:
            edges.append(
                _edge(
                    "boundary-start-" + normalize(start_target),
                    "__START__",
                    start_target,
                    evidence="explicit_start_boundary",
                )
            )

    ending_activities = {
        str(value)
        for value in process.get(
            "ending_activities",
            [],
        )
    }

    end_targets = {
        str(value)
        for value in ending_activities
        if str(value) in real_ids
    }

    end_source = None
    if len(end_targets) == 1:
        end_source = next(iter(end_targets))
    elif len(sinks) == 1:
        end_source = sinks[0]

    if "__END__" in node_map and end_source in real_ids:
        if (end_source, "__END__") not in existing:
            edges.append(
                _edge(
                    "boundary-end-" + normalize(end_source),
                    end_source,
                    "__END__",
                    evidence="explicit_end_boundary",
                )
            )


def _extract_workflow_display_name(
    strings: list[str],
    flow_name: str,
) -> tuple[str, str]:
    """
    Resolve the best human-facing workflow name from serialized Pega
    display properties.

    The resolver is project-agnostic: it ranks labels by similarity to
    the actual workflow rule name and never contains workflow-specific
    mappings.
    """

    candidates: list[tuple[float, int, str, str]] = []

    property_priority = {
        "pyLabel": 5,
        "pyCaption": 4,
        "pyShapeDisplayName": 3,
        "pyActionPrompt": 2,
        "pyButtonLabel": 2,
    }

    flow_key = normalize(flow_name)

    def add_candidate(
        value: str | None,
        property_name: str,
    ) -> None:
        candidate = clean(value)

        if not candidate or not human(candidate):
            return

        candidate_key = normalize(candidate)

        if not candidate_key or len(candidate_key) < 2:
            return

        score = SequenceMatcher(
            None,
            flow_key,
            candidate_key,
        ).ratio()

        if (
            flow_key in candidate_key
            or candidate_key in flow_key
        ):
            score += 0.30

        candidates.append(
            (
                score,
                property_priority.get(
                    property_name,
                    1,
                ),
                candidate,
                property_name,
            )
        )

    # Standard serialized property/value pairs.
    for index, value in enumerate(strings[:-1]):
        if value in property_priority:
            add_candidate(
                strings[index + 1],
                value,
            )

    # Compact Pega reference strings can store the property and value in
    # one serialized string, e.g. "pyLabel Customer Request".
    for value in strings:
        for property_name in property_priority:
            prefix = property_name + " "

            if value.startswith(prefix):
                add_candidate(
                    value[len(prefix):],
                    property_name,
                )

    if candidates:
        candidates.sort(
            key=lambda item: (
                item[0],
                item[1],
                -len(item[2]),
            ),
            reverse=True,
        )

        best_score, _, best_value, source = candidates[0]

        if best_score >= 0.70:
            return best_value, "pega_" + source

    # Pega upper-cases rule names in instance keys, but the record also holds
    # the name as typed ("OrderIntake"). Use that casing so word breaks survive.
    cased_name = flow_name or ""

    for index, value in enumerate(strings[:-1]):
        if value == "pyRuleName":
            typed = clean(strings[index + 1])

            if typed and normalize(typed) == flow_key:
                cased_name = typed
                break

    readable = re.sub(
        r"[_-]+",
        " ",
        cased_name,
    )

    readable = re.sub(
        r"(?<=[a-z0-9])(?=[A-Z])",
        " ",
        readable,
    )

    # "XMLExport" -> "XML Export": split an acronym from the word after it.
    readable = re.sub(
        r"(?<=[A-Z])(?=[A-Z][a-z])",
        " ",
        readable,
    )

    readable = re.sub(
        r"\s+",
        " ",
        readable,
    ).strip()

    # Only re-case names that carry no casing of their own.
    if readable and (readable.isupper() or readable.islower()):
        readable = readable.title()

    return (
        readable or flow_name,
        "deterministic",
    )


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def _topology_metrics(
    nodes: list[dict],
    edges: list[dict],
) -> dict[str, int | bool]:
    """Calculate graph-connectivity facts without inventing edges."""
    node_ids = {
        str(node.get("id"))
        for node in nodes
        if node.get("id") is not None
    }
    adjacency = {node_id: set() for node_id in node_ids}

    for edge in edges:
        source = str(edge.get("from") or "")
        target = str(edge.get("to") or "")
        if source in adjacency and target in adjacency:
            adjacency[source].add(target)
            adjacency[target].add(source)

    components = 0
    visited: set[str] = set()

    for start in node_ids:
        if start in visited:
            continue
        components += 1
        stack = [start]
        visited.add(start)
        while stack:
            current = stack.pop()
            for neighbor in adjacency[current]:
                if neighbor not in visited:
                    visited.add(neighbor)
                    stack.append(neighbor)

    incoming = {node_id: 0 for node_id in node_ids}
    outgoing = {node_id: 0 for node_id in node_ids}
    for edge in edges:
        source = str(edge.get("from") or "")
        target = str(edge.get("to") or "")
        if source in outgoing:
            outgoing[source] += 1
        if target in incoming:
            incoming[target] += 1

    real_ids = node_ids - {"__START__", "__END__"}
    roots = sum(1 for node_id in real_ids if incoming[node_id] == 0)
    sinks = sum(1 for node_id in real_ids if outgoing[node_id] == 0)

    return {
        "connected_components": components,
        "isolated_node_count": sum(
            1 for node_id in node_ids
            if not adjacency[node_id]
        ),
        "root_count": roots,
        "sink_count": sinks,
        "has_start_edge": any(
            edge.get("from") == "__START__"
            for edge in edges
        ),
        "has_end_edge": any(
            edge.get("to") == "__END__"
            for edge in edges
        ),
    }



def _model_relationships(rule_model: dict | None) -> tuple[list[dict], list[dict]]:
    """Decode topology from marker-owned property blocks.

    Unlike legacy string scanning, values can only be paired with properties
    from the same decoded object block.
    """
    explicit: list[dict] = []
    connectors: list[dict] = []
    for block in (rule_model or {}).get("blocks", []):
        marker = block.get("marker")
        props = block.get("properties") or {}
        if marker and marker.rstrip(":") == "Embed-Rule-Obj-Flow-FromTasks":
            sources = props.get("pyFromTaskName", [])
            targets = props.get("pyToTasks", [])
            tid = (props.get("pyID") or [None])[0]
            if sources and targets:
                source = sources[0]
                condition_type = (props.get("pyTaskStatusOrWhen") or [None])[0]
                condition_when = (props.get("pyTaskWhen") or [None])[0]
                condition_status = (props.get("pyTaskStatus") or [None])[0]
                condition = None if (condition_type or "").upper() == "ALWAYS" else {"type": condition_type, "when": condition_when, "status": condition_status} if any([condition_type, condition_when, condition_status]) else None
                for target in targets:
                    if target == "pyLikelihood" or target in RESERVED_PROPERTY_NAMES:
                        continue
                    if (source.upper() in CONDITION_VALUES or _valid_task_id(source)) and (_is_end(target) or _valid_task_id(target)):
                        explicit.append({"id": tid, "from": "__START__" if source.upper() in CONDITION_VALUES else source, "to": "__END__" if _is_end(target) else target, "condition": condition, "evidence_type": "structured_task_block", "verified": True, "evidence": {"marker": marker, "ownership": "decoded_block"}})
        elif marker and marker.rstrip(":") == "Data-MO-Connector-Transition":
            source = (props.get("pyFrom") or [None])[0]
            target = (props.get("pyTo") or props.get("pyRouteTo") or [None])[0]
            if source and target and (source.upper() in CONDITION_VALUES or _valid_task_id(source)) and (_is_end(target) or _valid_task_id(target)):
                ctype=(props.get("pyConditionType") or [None])[0]; cwhen=(props.get("pyExpression") or [None])[0]
                condition=None if (ctype or "").upper()=="ALWAYS" and not cwhen else {"type": ctype, "when": cwhen}
                connectors.append({"id": (props.get("pyID") or props.get("pyMOId") or [None])[0], "from": "__START__" if source.upper() in CONDITION_VALUES else source, "to": "__END__" if _is_end(target) else target, "condition": condition, "evidence_type": "structured_connector_block", "verified": True, "evidence": {"marker": marker, "ownership": "decoded_block"}})
    return explicit, connectors


def _boundary_kind(object_class: str | None) -> str | None:
    """``start`` / ``end`` for the flow's boundary event shapes, from the shape's native class."""
    text = str(object_class or "").lower()

    if text.startswith("data-mo-event-start"):
        return "start"

    if text.startswith("data-mo-event-end"):
        return "end"

    return None


def _page_flow_evidence(
    page_model: dict | None,
) -> tuple[list[dict], list[dict], dict]:
    """Shapes and connectors read from the record's page structure.

    This is the strongest evidence there is: every connector names its own source
    and target shape, and every shape carries its own caption, so nothing is
    paired by position or guessed from neighbouring strings.
    """
    shapes = (page_model or {}).get("shapes") or []
    connectors = (page_model or {}).get("connectors") or []

    boundary: dict[str, str] = {}
    activities: list[dict] = []

    for shape in shapes:
        identifier = shape.get("id")
        kind = _boundary_kind(shape.get("object_class"))

        if not identifier:
            continue

        if kind:
            boundary[identifier] = "__START__" if kind == "start" else "__END__"
            continue

        object_class = str(shape.get("object_class") or "")
        caption = (
            shape.get("label")
            or shape.get("shape_label")
            or shape.get("implementation")
            or identifier
        )

        activities.append(
            {
                "id": identifier,
                "name": identifier,
                "display_name": caption,
                "object_type": object_class,
                "type": _canonical_activity_type(object_class),
                "evidence_type": "decoded_flow_page",
                "implementation": shape.get("implementation"),
                "position": {"x": shape.get("x"), "y": shape.get("y")},
                "operations": shape_operations(shape),
            }
        )

    relationships: list[dict] = []

    for connector in connectors:
        source = boundary.get(connector["from"], connector["from"])
        target = boundary.get(connector["to"], connector["to"])

        condition_type = (connector.get("condition_type") or "").strip()
        expression = connector.get("expression")
        label = (connector.get("label") or "").strip()

        if condition_type.lower() in {"", "always"} and not expression:
            condition = None
        else:
            condition = {
                "type": condition_type or None,
                "when": expression,
                "label": None if label.strip("[]").lower() in {"", "always"} else label,
            }

        relationships.append(
            {
                "id": connector.get("id"),
                "from": source,
                "to": target,
                "condition": condition,
                "evidence_type": "decoded_flow_page",
                "verified": True,
                "evidence": {
                    "source": "flow page structure",
                    "connector_type": connector.get("connector_type"),
                    "object_class": connector.get("object_class"),
                },
            }
        )

    has_start = "__START__" in boundary.values()
    has_end = "__END__" in boundary.values()

    return activities, relationships, {"has_start": has_start, "has_end": has_end}


def infer_process_model_relationships(
    activities: list[dict],
    process: dict,
) -> list[dict]:
    """Last-resort, explicitly labelled topology inference.

    Some PR7d versions expose activity objects but omit readable connector
    endpoints from printable tokens.  Returning an empty graph is less useful
    than preserving the only ordering evidence available.  This never claims
    to be a verified Pega connector: every edge is marked inferred.
    """
    ordered=[]
    seen=set()
    for activity in activities:
        ident=str(activity.get("id") or "").strip()
        if not ident or ident in seen or ident.startswith("Data-MO-Activity-"):
            continue
        seen.add(ident); ordered.append(ident)
    # With several shapes, the order they are stored in says nothing about the
    # order they run in, so chaining them would draw connections that are not
    # in the export. Only a single shape has one unambiguous place.
    if len(ordered) != 1:
        return []
    rel=[]
    if process.get("has_start"):
        rel.append({"id":"inferred-start","from":"__START__","to":ordered[0],
                    "condition":None,"evidence_type":"process_model_order_inference",
                    "verified":False,"evidence":{"source":"activity_order"}})
    for a,b in zip(ordered, ordered[1:]):
        rel.append({"id":f"inferred-{a}-{b}","from":a,"to":b,
                    "condition":None,"evidence_type":"process_model_order_inference",
                    "verified":False,"evidence":{"source":"activity_order"}})
    if process.get("has_end"):
        rel.append({"id":"inferred-end","from":ordered[-1],"to":"__END__",
                    "condition":None,"evidence_type":"process_model_order_inference",
                    "verified":False,"evidence":{"source":"activity_order"}})
    return rel

def _align_shapes_with_connections(
    activities: list[dict],
    relationships: list[dict],
    task_map: dict[str, str],
) -> list[dict]:
    """Draw each step once: reconcile shape records with the connections' names.

    A connection may name a step by its id ("Assignment1") while its shape record
    carries only the caption, or the other way round. The flow's own id/caption
    pairs say they are one step, so the shape takes the name the connections use.
    A shape found only by its id or by a task-map entry is then added just when no
    connection already refers to it.
    """
    endpoint_by_key = {
        normalize(str(end)): str(end)
        for relationship in relationships
        for end in (relationship.get("from"), relationship.get("to"))
        if end and end not in {"__START__", "__END__"}
    }
    alias_to_endpoint: dict[str, str] = {}

    for task_id, task_name in task_map.items():
        id_key, name_key = normalize(task_id), normalize(task_name)

        if id_key in endpoint_by_key:
            alias_to_endpoint.setdefault(name_key, endpoint_by_key[id_key])

        if name_key in endpoint_by_key:
            alias_to_endpoint.setdefault(id_key, endpoint_by_key[name_key])

    renamed = []

    for activity in activities:
        key = normalize(str(activity.get("id") or ""))

        if key not in endpoint_by_key and key in alias_to_endpoint:
            activity = {**activity, "id": alias_to_endpoint[key]}

        renamed.append(activity)

    connected = set(endpoint_by_key)

    return [
        activity
        for activity in dedupe_records(renamed)
        if activity.get("evidence_type") not in {"task_map", "compact_shape"}
        or not (
            {
                normalize(str(activity.get("id") or "")),
                normalize(str(activity.get("display_name") or "")),
                normalize(task_map.get(str(activity.get("id"))) or ""),
            }
            & connected
        )
    ]


def reconstruct_topology(
    strings: list[str],
    rule: dict,
    flow_action_lookup: dict | None = None,
    rule_model: dict | None = None,
) -> dict:
    """
    Reconstruct workflow topology from the strongest available Pega
    evidence. No project-specific workflow names are used.
    """

    flow_name = rule.get(
        "rule_name",
        "",
    )

    is_system = bool(
        flow_name
        and flow_name.upper().startswith("PY")
    )

    labels = extract_display_labels(
        strings
    )

    process = extract_process_model_signals(
        strings
    )

    workflow_display_name, display_name_source = (
        _extract_workflow_display_name(
            strings,
            flow_name,
        )
    )

    task_map = extract_internal_task_map(
        strings
    )

    # Decode marker-owned blocks first. Legacy scanning remains only as a
    # compatibility fallback for records where object boundaries cannot yet be recovered.
    structured_explicit, structured_connectors = _model_relationships(rule_model)
    explicit_relationships = structured_explicit or extract_from_task_relationships(strings)

    # A second, equally explicit/labeled evidence source: connector-style
    # (router/gateway/case-stage) transitions, for flows that route via
    # pyFrom/pyTo instead of the classic pyFromTaskName/pyToTasks blocks.
    connector_relationships = structured_connectors or extract_connector_relationships(strings)

    compact_block = extract_compact_block(
        strings
    )

    compact_relationships = (
        extract_compact_relationships(
            compact_block
        )
    )

    relationships, unresolved = _merge_relationships(
        explicit_relationships + connector_relationships,
        compact_relationships,
    )

    activities = dedupe_records(
        extract_model_activities(rule_model)
        + extract_process_model_activities(strings)
    )
    activities += _task_map_shapes(
        task_map,
        {str(activity.get("id")) for activity in activities},
    )

    # Read straight from the record's page structure when it validated. Those
    # shapes and connectors replace what the string heuristics found: the page
    # structure lists every shape and connector with its own endpoints.
    page_activities, page_relationships, page_boundary = _page_flow_evidence(
        (rule_model or {}).get("page_model")
    )
    from_pages = bool(page_activities or page_relationships)

    if from_pages:
        activities = page_activities
        relationships = page_relationships
        unresolved = []
        process = {
            **{key: value for key, value in process.items() if key not in {"start_activity", "ending_activities"}},
            "has_start": page_boundary["has_start"],
            "has_end": page_boundary["has_end"],
        }
    else:
        activities = _align_shapes_with_connections(
            activities,
            relationships,
            task_map,
        )

    inferred_relationships = []
    if not relationships:
        inferred_relationships = infer_process_model_relationships(
            activities,
            process,
        )
        relationships = inferred_relationships

    # Do not visualize internal/system rules as business workflows.
    if is_system:
        return {
            "flow_name": flow_name,
            "display_name": workflow_display_name,
            "display_name_source": display_name_source,
            "nodes": [],
            "edges": [],
            "labels": [],
            "compact_candidates": compact_relationships,
            "resolved_compact_candidates": [],
            "unresolved_candidates": unresolved,
            "task_map": task_map,
            "process_model": {
                **process,
                "activities": activities,
            },
            "topology_source": "system_flow_discovered",
            "topology_status": "system_flow_discovered",
            "topology_unresolved_count": 0,
            "binary_compact_discovered_count": len(
                _transition_ids(compact_block)
            ),
            "binary_compact_resolved_count": 0,
            "binary_compact_unresolved_count": len(
                compact_relationships
            ),
        }

    nodes = _build_graph_nodes(
        relationships,
        activities,
        labels,
        process,
        task_map,
    )

    edges = _build_graph_edges(
        relationships
    )

    _ensure_boundary_nodes(
        nodes,
        edges,
        process,
        task_map,
        connect_boundaries=not from_pages,
    )

    # Preserve every decoded shape/activity. Partial connector recovery must
    # never change the workflow inventory or delete valid visual evidence.

    topology_unresolved = len(unresolved)
    connectivity = _topology_metrics(nodes, edges)

    return {
        "flow_name": flow_name,
        "display_name": workflow_display_name,
        "display_name_source": display_name_source,
        "nodes": nodes,
        "edges": edges,
        "labels": [
            node["display_name"]
            for node in nodes
            if node["type"] not in {"start", "end"}
        ],
        "compact_candidates": compact_relationships,
        "resolved_compact_candidates": [
            item
            for item in compact_relationships
            if any(
                _relationship_key(item)
                == _relationship_key(edge)
                for edge in edges
            )
        ],
        "unresolved_candidates": unresolved,
        "task_map": extract_internal_task_map(strings),
        "process_model": {
            **process,
            "activities": activities,
        },
        "connectivity": connectivity,
        "topology_source": (
            "decoded_flow_pages"
            if from_pages
            else "explicit_task_evidence"
            if explicit_relationships
            else (
                "connector_transition_evidence"
                if connector_relationships
                else (
                    "compact_transition_evidence"
                    if compact_relationships
                    else (
                        "process_model_order_inference"
                        if inferred_relationships
                        else "no_verified_topology"
                    )
                )
            )
        ),
        "topology_status": (
            "decoded_from_evidence"
            if from_pages and edges
            else "inferred_from_process_model"
            if inferred_relationships
            else (
                "decoded_from_evidence"
                if edges and not unresolved
                else ("partially_decoded" if edges else "topology_incomplete")
            )
        ),
        "topology_unresolved_count": topology_unresolved,
        "binary_compact_discovered_count": len(
            _transition_ids(compact_block)
        ),
        "binary_compact_resolved_count": sum(
            1
            for item in compact_relationships
            if any(
                _relationship_key(item)
                == _relationship_key(edge)
                for edge in edges
            )
        ),
        "binary_compact_unresolved_count": max(
            0,
            len(_transition_ids(compact_block))
            - sum(
                1
                for item in compact_relationships
                if any(
                    _relationship_key(item)
                    == _relationship_key(edge)
                    for edge in edges
                )
            ),
        ),
    }
