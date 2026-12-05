"""Generic extraction of every record in a Pega instances .bin file.

The flow decoder in instances_parser only resolves RULE-OBJ-* rules. This module
resolves *every* record listed in contents.txt to its PR7d block and extracts a
uniform summary (identity, audit fields, property map, business-rule details),
so the UI and assistant can see all records and business rules.
"""

from __future__ import annotations

from parsers import pr7d
from parsers.instances_parser import parse_record_sections
from parsers.flow_pages import decode_pages
from parsers.operations import decode_service_level, decode_sla_scope
from parsers.record_structure import decode_decision_table

# Rule types that carry business logic, mapped to a business-rule kind.
BUSINESS_RULE_KINDS = {
    "RULE-DECLARE-DECISIONTABLE": "decision_table",
    "RULE-DECLARE-DECISIONTREE": "decision_tree",
    "RULE-DECLARE-MAPVALUE": "map_value",
    "RULE-DECLARE-EXPRESSIONS": "declare_expression",
    "RULE-DECLARE-CONSTRAINTS": "constraint",
    "RULE-DECLARE-ONCHANGE": "declare_on_change",
    "RULE-DECLARE-TRIGGER": "declare_trigger",
    "RULE-DECLARE-PAGES": "declare_pages",
    "RULE-OBJ-WHEN": "when_rule",
    "RULE-OBJ-VALIDATE": "validate",
    "RULE-EDIT-VALIDATE": "edit_validate",
    "RULE-OBJ-ACTIVITY": "activity",
    "RULE-OBJ-MODEL": "data_transform",
    "RULE-OBJ-FLOW": "flow",
    "RULE-OBJ-FLOWACTION": "flow_action",
    "RULE-OBJ-PROPERTY": "property",
    "RULE-OBJ-CASETYPE": "case_type",
    "RULE-OBJ-SLA": "sla",
    "RULE-OBJ-SERVICELEVEL": "sla",
    "RULE-OBJ-CORRESPONDENCE": "correspondence",
    "RULE-OBJ-CORR": "correspondence",  # the name Pega's own export writes
    "RULE-OBJ-REPORT-DEFINITION": "report_definition",
    "RULE-OBJ-LISTVIEW": "list_view",
    "RULE-OBJ-WORKPARTIES": "work_parties",
    "RULE-DECISION-STRATEGY": "strategy",
    "RULE-UTILITY-FUNCTION": "function",
    "RULE-UTILITY-LIBRARY": "function_library",
    "RULE-OBJ-ROUTER": "router",
    "RULE-ACCESS-ROLE-OBJ": "access_role_object",
    "RULE-ACCESS-DENY-OBJ": "access_deny",
    "RULE-OBJ-DECISION": "decision",
}

# Rules that are decisions/logic a business analyst would call a "business rule".
CORE_BUSINESS_KINDS = {
    "decision_table", "decision_tree", "map_value", "declare_expression",
    "constraint", "declare_on_change", "declare_trigger", "when_rule",
    "validate", "edit_validate", "activity", "data_transform", "sla",
    "strategy", "function", "decision", "router", "flow", "flow_action",
    "case_type", "report_definition", "access_deny",
}

# Record classes the case design (analyzers/case_design.py) reads, beyond the business kinds: their decoded tree is kept too.
CASE_DESIGN_CLASSES = {
    "RULE-OBJ-CASETYPE", "RULE-OBJ-FLOW", "RULE-OBJ-FLOWACTION", "RULE-OBJ-MODEL", "RULE-OBJ-SERVICELEVEL",
    "RULE-UI-VIEW", "RULE-HTML-SECTION", "RULE-HTML-HARNESS", "RULE-OBJ-PROPERTY", "RULE-OBJ-FIELDVALUE",
}

AUDIT_FIELDS = {
    "pxCreateDateTime": "created",
    "pxCreateOpName": "created_by",
    "pxUpdateDateTime": "updated",
    "pxUpdateOpName": "updated_by",
    "pyRuleSet": "ruleset",
    "pyRuleSetVersion": "ruleset_version",
    "pyLabel": "label",
    "pyDescription": "description",
    "pyRuleAvailable": "availability",
    "pxInsName": "ins_name",
    "pzInsKey": "ins_key",
}


def _summarise(instance: dict, record: dict | None, content: bytes | None = None, decoded: "pr7d.Record | None" = None) -> dict:
    rule_type = str(instance.get("rule_type") or instance.get("instance_class") or "").upper()
    kind = BUSINESS_RULE_KINDS.get(rule_type)
    summary = {
        "instance_key": instance.get("instance_key"),
        "instance_class": instance.get("instance_class"),
        "category": instance.get("category"),
        "class_name": instance.get("class_name"),
        "rule_name": instance.get("rule_name") or instance.get("instance_name"),
        "ruleset": instance.get("ruleset"),
        "storage_file": instance.get("storage_file"),
        "rule_kind": kind,
        "is_business_rule": kind in CORE_BUSINESS_KINDS,
        "decoded": record is not None,
        # decoded | partial | not_decoded, with the reasons for anything but decoded.
        "decode_status": "not_decoded",
        "decode_reasons": [],
        "decoder": None,
        "record_offset": record["offset"] if record else None,
        "record_size": record["record_size"] if record else None,
        "audit": {},
        "properties": {},
        "embedded_objects": [],
    }
    if record is None or decoded is None:
        return summary

    props, embedded = pr7d.flatten(decoded)
    summary["decoder"] = "pr7d"
    summary["decode_status"], summary["decode_reasons"] = pr7d.assess(decoded)
    if kind in CORE_BUSINESS_KINDS or rule_type in CASE_DESIGN_CLASSES or rule_type.startswith("RULE-CONNECT-"):
        summary["decoded_tree"] = pr7d.to_tree(decoded.root)
    summary["audit"] = {
        label: props[name][0] for name, label in AUDIT_FIELDS.items() if props.get(name)
    }
    summary["properties"] = {name: values[0] if len(values) == 1 else values for name, values in props.items()}
    summary["embedded_objects"] = embedded
    if kind in {"sla", "case_type", "data_transform", "flow"}:
        try:
            pages = decode_pages(record["sections"]) or pr7d_pages(decoded)
            service_level = decode_service_level(pages) if kind == "sla" else None
            scope = decode_sla_scope(pages) if kind != "sla" else None
        except Exception:
            service_level = scope = None
        if service_level:
            summary["service_level"] = service_level
        if scope:
            summary["sla_scope"] = scope
    if kind == "decision_table" and content is not None:
        blob = content[record["offset"]:record["offset"] + record["record_size"]]
        summary["structure"] = decode_decision_table(blob)
    return summary


def _live_sla_facts(records: list[dict]) -> dict[str, dict]:
    """Service-level facts read from the live (non-history) block of each rule, keyed by the rule's own key.

    A rule saved several times leaves history snapshots that carry the same key; the instance catalog may pair an instance with one of
    those older blocks. Service levels are therefore read from the block that is the rule itself (its first page is not History-Rule)."""
    found: dict[str, tuple] = {}
    for record in records:
        try:
            pages = decode_pages(record["sections"]) or pr7d_pages(record.get("decoded"))
        except Exception:
            continue
        if not pages or _page_value(pages[0], "pxObjClass") == "History-Rule":
            continue
        root = next((p for p in pages if (_page_value(p, "pxObjClass") or "").startswith("Rule-")), None)
        if root is None:
            continue
        kind = BUSINESS_RULE_KINDS.get((_page_value(root, "pxObjClass") or "").upper())
        if kind not in {"sla", "case_type", "data_transform", "flow"}:
            continue
        key = (_page_value(root, "pzInsKey") or "").strip().upper()
        if not key:
            continue
        facts = {"service_level": decode_service_level(pages)} if kind == "sla" else {"sla_scope": decode_sla_scope(pages)}
        base, _, stamp = key.partition(" #")
        if base not in found or stamp >= found[base][0]:
            found[base] = (stamp, {k: v for k, v in facts.items() if v})
    return {base: facts for base, (_stamp, facts) in found.items()}


def pr7d_pages(record: "pr7d.Record | None") -> list[dict]:
    """The record's pages (root first, then every embedded page in order) from the structural decoder, in the shape
    ``flow_pages.decode_pages`` returns. Used when that older page reader cannot read a record's layout (it returns no pages for
    some records, for example a default model that sets ``.pySLAName``), so the service-level facts are not lost."""
    if record is None:
        return []
    pages: list[dict] = []

    def walk(nodes) -> None:
        page = {"index": len(pages), "properties": {}}
        pages.append(page)
        for kind, name, _typ, val in nodes:
            if kind == "s" and isinstance(val, str):
                page["properties"][name] = {"kind": "s", "value": val}
        for kind, _name, _typ, val in nodes:
            if kind == "P" and isinstance(val, list):
                walk(val)
            elif kind == "L" and isinstance(val, list):
                for sub in val:
                    walk(sub)

    walk(record.root)
    return pages


def _page_value(page: dict, name: str) -> str | None:
    entry = (page.get("properties") or {}).get(name)
    value = entry.get("value") if entry and entry.get("kind") == "s" else None
    return value.strip() if isinstance(value, str) and value.strip() else None


def _legacy_view(rec: "pr7d.Record", content: bytes) -> dict:
    """The record in the shape the family-specific decoders (flow, SLA, decision table) read."""
    try:
        sections = parse_record_sections(content, rec.offset)["sections"]
    except Exception:
        sections = {}
    return {"offset": rec.offset, "record_size": rec.size, "sections": sections, "strings": [], "metadata": {}}


def _apply_live(summaries: list[dict], live: dict) -> None:
    if not live:
        return
    for summary in summaries:
        if summary.get("rule_kind") in {"sla", "case_type", "data_transform", "flow"}:
            base = str(summary.get("instance_key") or "").upper().split(" #")[0].strip()
            facts = live.get(base)
            if facts:
                summary.pop("service_level", None)
                summary.pop("sla_scope", None)
                summary.update(facts)


def extract_all_records(content: bytes, instances: list[dict], bin_name: str | None = None, decoded: "pr7d.BinDecode | None" = None) -> list[dict]:
    """Decode every instance stored in one binary file.

    The file is read structurally (``parsers.pr7d``) and each instance is paired with its record by its exact key. An instance with no
    record, or every instance of a file whose framing cannot be read, is reported ``not_decoded`` with the reason, never guessed.
    """
    if not instances:
        return []
    if bin_name is None:
        bin_name = str(instances[0].get("storage_file") or "").replace("\\", "/").rsplit("/", 1)[-1]
    bd = decoded if decoded is not None else pr7d.decode_bin(content, bin_name)

    by_key: dict[str, list] = {}
    for rec in bd.records:
        by_key.setdefault(rec.key.strip().upper(), []).append(rec)
    views = {rec.offset: {**_legacy_view(rec, content), "decoded": rec} for rec in bd.records}

    summaries = []
    for inst in instances:
        bucket = by_key.get(str(inst.get("instance_key") or "").strip().upper())
        if bucket:
            rec = bucket.pop(0)
            summaries.append(_summarise(inst, views[rec.offset], content, decoded=rec))
            continue
        summary = _summarise(inst, None, content)
        if bd.framing_error:
            summary["decode_reasons"] = [f"binary file cannot be read: {bd.framing_error}"]
        elif bd.failures:
            summary["decode_reasons"] = [f"no record with this key; {len(bd.failures)} record(s) of this file failed to decode"]
        else:
            summary["decode_reasons"] = ["no record with this key in the binary file"]
        summaries.append(summary)
    _apply_live(summaries, _live_sla_facts(list(views.values())))
    return summaries
