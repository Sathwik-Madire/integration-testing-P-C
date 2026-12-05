"""
Analyzer pipeline.
"""

import json
from pathlib import Path

from analyzers.dependency_analyzer import (
    analyze_dependencies,
)

from analyzers.manifest_analyzer import (
    analyze_manifest,
)

from analyzers.pega_analyzer import (
    analyze_pega_structure,
)

from analyzers.workflow_analyzer import (
    analyze_workflows,
)
from analyzers.pega_version_analyzer import analyze_pega_version
from versions import registry
from analyzers.case_design import build_case_design, write_case_design
from analyzers.version_reader import read_report


PARSED_RESULTS_PATH = Path(
    "output/parsed/parsed_results.json"
)

ANALYSIS_RESULTS_PATH = Path(
    "output/analysis/analysis_results.json"
)


async def analyze_project(
    parsed_results_path: str | Path = PARSED_RESULTS_PATH,
    output_path: str | Path = ANALYSIS_RESULTS_PATH,
) -> None:
    """
    Execute the analyzer pipeline.
    """

    parsed_results_path = Path(parsed_results_path)
    output_path = Path(output_path)

    if not parsed_results_path.exists():

        raise FileNotFoundError(
            "Parsed results file was not found."
        )

    with open(
        parsed_results_path,
        "r",
        encoding="utf-8",
    ) as file:

        parsed_results = json.load(
            file
        )

    all_indexed_instances = [
        instance
        for item in parsed_results
        if isinstance(item, dict)
        for instance in (item.get("instance_index", []) or [])
        if isinstance(instance, dict)
    ]
    all_rule_instances = [
        instance
        for item in parsed_results
        if isinstance(item, dict)
        for instance in (
            item.get("all_rule_index")
            if isinstance(item.get("all_rule_index"), list)
            else [
                row for row in (item.get("instance_index") or [])
                if isinstance(row, dict)
                and str(row.get("instance_class") or "").upper().startswith("RULE-")
            ]
        )
        if isinstance(instance, dict)
    ]
    # Keep total_rule_count meaningful across all Pega RULE-* families. The
    # legacy rule_index intentionally remains limited to RULE-OBJ-* for the
    # workflow parser and older consumers.
    total_rule_count = len(all_rule_instances)
    object_rule_count = sum(
        1 for instance in all_rule_instances
        if str(instance.get("instance_class") or "").upper().startswith("RULE-OBJ-")
    )
    rule_class_counts: dict[str, int] = {}
    for instance in all_rule_instances:
        rule_class = str(instance.get("instance_class") or "UNKNOWN")
        rule_class_counts[rule_class] = rule_class_counts.get(rule_class, 0) + 1

    instance_class_counts: dict[str, int] = {}
    instance_category_counts: dict[str, int] = {"rule": 0, "data": 0, "other": 0}
    for instance in all_indexed_instances:
        instance_class = str(instance.get("instance_class") or "UNKNOWN")
        instance_class_counts[instance_class] = instance_class_counts.get(instance_class, 0) + 1
        category = str(instance.get("category") or "other")
        instance_category_counts[category] = instance_category_counts.get(category, 0) + 1

    record_catalog = [
        record
        for item in parsed_results
        if isinstance(item, dict)
        for record in (item.get("record_catalog", []) or [])
        if isinstance(record, dict)
    ]
    business_rules = [record for record in record_catalog if record.get("is_business_rule")]
    business_rule_kind_counts: dict[str, int] = {}
    for record in business_rules:
        kind = str(record.get("rule_kind") or "other")
        business_rule_kind_counts[kind] = business_rule_kind_counts.get(kind, 0) + 1

    schema_objects = [
        obj
        for item in parsed_results
        if isinstance(item, dict)
        for obj in (item.get("schema_objects", []) or [])
        if isinstance(obj, dict)
    ]
    declared_schema_counts = [
        item["schema_object_count"]
        for item in parsed_results
        if isinstance(item, dict) and item.get("schema_object_count") is not None
    ]
    schema_object_count = max(
        len(schema_objects),
        sum(declared_schema_counts) if declared_schema_counts else 0,
    )

    manifest_info = analyze_manifest(parsed_results)
    raw_manifest_count = manifest_info.get("Instance-Count") if isinstance(manifest_info, dict) else None
    try:
        manifest_instance_count = int(str(raw_manifest_count).strip())
    except (TypeError, ValueError):
        manifest_instance_count = None

    indexed_instance_count = len(all_indexed_instances)
    reconciliation_delta = (
        indexed_instance_count - manifest_instance_count
        if manifest_instance_count is not None
        else None
    )

    analysis_results = {
        "inventory": {
            "total_rule_count": total_rule_count,
            "all_rule_count": total_rule_count,
            "object_rule_count": object_rule_count,
            "rule_family_count": len(rule_class_counts),
            "rule_record_matched_count": sum(
                1 for record in record_catalog
                if record.get("category") == "rule" and record.get("decoded")
            ),
            "rule_record_unmatched_count": sum(
                1 for record in record_catalog
                if record.get("category") == "rule" and not record.get("decoded")
            ),
            "rule_class_counts": dict(sorted(rule_class_counts.items())),
            "archive_instance_count": manifest_instance_count,
            "indexed_instance_count": indexed_instance_count,
            "instance_count_reconciled": (
                manifest_instance_count == indexed_instance_count
                if manifest_instance_count is not None
                else None
            ),
            "instance_count_delta": reconciliation_delta,
            "instance_category_counts": instance_category_counts,
            "instance_class_counts": dict(sorted(instance_class_counts.items())),
            "instances": all_indexed_instances,
            "schema_object_count": schema_object_count,
            "schema_objects": schema_objects,
            "total_pega_records": indexed_instance_count + schema_object_count,
            "decoded_record_count": sum(1 for r in record_catalog if r.get("decoded")),
            "business_rule_count": len(business_rules),
            "business_rule_kind_counts": dict(sorted(business_rule_kind_counts.items())),
            "records": record_catalog,
        },
        "pega_version": analyze_pega_version(parsed_results),
        "pega_application": (
            analyze_pega_structure(
                parsed_results
            )
        ),

        "dependencies": (
            analyze_dependencies(
                parsed_results
            )
        ),

        "manifest": manifest_info,

        "workflows": (
            analyze_workflows(
                parsed_results
            )
        ),
    }

    analysis_results["case_design"] = build_case_design(
        record_catalog, analysis_results["workflows"].get("flow_graphs") or []
    )

    analysis_results["case_design"]["version_reader"] = read_report(
        analysis_results["case_design"], analysis_results["pega_version"]
    )

    # A version line may have its own analysis module (versions/overrides); none exists until a real export shows a difference.
    version_override = registry.override_for(analysis_results["pega_version"].get("line"))
    if version_override is not None:
        analysis_results = version_override(analysis_results, parsed_results)

    output_path.parent.mkdir(
        parents=True,
        exist_ok=True,
    )

    with open(
        output_path,
        "w",
        encoding="utf-8",
    ) as file:

        json.dump(
            analysis_results,
            file,
            indent=4,
            ensure_ascii=False,
        )

    case_json, case_md = write_case_design(analysis_results["case_design"], output_path.parent)
    print(f"Case design: {case_md}")
    print(f"Case design JSON: {case_json}")

    print(
        "Analysis completed."
    )