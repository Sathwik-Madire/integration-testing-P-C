"""
Pega JAR parser.
"""

from __future__ import annotations

import json
import re
import zipfile
from pathlib import Path

from parsers import pr7d
from projects import check_archive_size
from parsers.record_extractor import extract_all_records
from parsers.instances_parser import (
    parse_instances_binary,
)


TEXT_EXTENSIONS = {
    ".txt",
    ".json",
    ".xml",
    ".properties",
    ".mf",
}

BINARY_EXTENSIONS = {
    ".bin",
    ".ser",
    ".class",
}

ARCHIVE_EXTENSIONS = {
    ".jar",
    ".zip",
    ".sar",
    ".par",
}


def parse_text_content(
    file_name: str,
    content: bytes,
):
    suffix = Path(
        file_name
    ).suffix.lower()

    decoded = content.decode(
        "utf-8",
        errors="ignore",
    )

    if suffix == ".json":

        try:
            return json.loads(
                decoded
            )

        except Exception:
            return decoded

    return decoded


def parse_instance_key(
    instance_key: str,
) -> dict:

    parts = instance_key.split()

    if len(parts) < 2:

        return {
            "rule_type": "",
            "class_name": "",
            "rule_name": "",
            "rule_version": "",
        }

    rule_type = parts[0]
    class_name = parts[1]

    remainder = parts[2:]

    rule_name = " ".join(
        remainder
    )

    rule_version = ""

    match = re.search(
        r"\s+(#\d{8}T\d{6}(?:\.\d+)?\s+GMT)\s*$",
        rule_name,
        flags=re.I,
    )

    if match:

        rule_version = (
            match.group(1)
        )

        rule_name = (
            rule_name[
                :match.start()
            ].strip()
        )

    return {
        "rule_type":
            rule_type,

        "class_name":
            class_name,

        "rule_name":
            rule_name,

        "rule_version":
            rule_version,
    }


def parse_contents_instances(
    content: str,
) -> list[dict]:
    """Parse every indexed Pega instance from ``contents.txt``.

    ``Instance-Count`` describes exported instances, not only RULE-OBJ-*
    records.  Older Parser-Graphify builds filtered contents.txt at parse time
    and therefore discarded the evidence needed to reconcile the manifest.
    Keep the full native index and classify entries without assuming that
    every instance is a rule.
    """

    instances: list[dict] = []

    for line_number, line in enumerate(content.splitlines(), start=1):
        line = line.strip()
        if not line or line.lower().startswith("instance key"):
            continue

        parts = [part.strip() for part in line.split("*")]
        if len(parts) < 5 or not parts[0]:
            continue

        instance_key = parts[0]
        parsed = parse_instance_key(instance_key)
        instance_class = str(parsed.get("rule_type") or "")
        upper_class = instance_class.upper()
        if upper_class.startswith("RULE-"):
            category = "rule"
        elif upper_class.startswith("DATA-"):
            category = "data"
        else:
            category = "other"

        instances.append({
            "instance_key": instance_key,
            "instance_class": instance_class,
            # Compatibility aliases.  For non-rule instances these are simply
            # parsed identity components and are not claimed to be rule fields.
            "rule_type": instance_class,
            "class_name": parsed.get("class_name") or "",
            "instance_name": parsed.get("rule_name") or "",
            "rule_name": parsed.get("rule_name") or "",
            "rule_version": parsed.get("rule_version") or "",
            "ruleset": parts[1],
            "availability": parts[2],
            "rule_availability": parts[2],
            "last_updated": parts[3],
            "storage_file": parts[4],
            "line_number": line_number,
            "category": category,
            "is_rule": category == "rule",
        })

    return instances


def parse_contents_file(
    content: str,
) -> list[dict]:
    """Return only Pega rule instances for existing rule parsers.

    The complete index is available through :func:`parse_contents_instances`.
    """
    return [
        item
        for item in parse_contents_instances(content)
        if str(item.get("instance_class") or "").upper().startswith("RULE-OBJ-")
    ]


def _build_flow_action_catalog(
    rules: list[dict],
) -> dict:
    """
    Build a lightweight FLOWACTION catalog.
    """

    catalog = {}

    for rule in rules:

        if (
            rule.get(
                "rule_type"
            )
            != "RULE-OBJ-FLOWACTION"
        ):
            continue

        name = rule.get(
            "rule_name"
        )

        if not name:
            continue

        catalog[
            name.lower()
        ] = {
            "rule_name":
                name,

            "class_name":
                rule.get(
                    "class_name"
                ),

            "ruleset":
                rule.get(
                    "ruleset"
                ),

            "rule_version":
                rule.get(
                    "rule_version"
                ),

            "last_updated":
                rule.get(
                    "last_updated"
                ),

            "line_number":
                rule.get(
                    "line_number"
                ),
        }

    return catalog


def parse_jar(
    file_path: str,
) -> dict:

    path = Path(
        file_path
    )

    parsed_data = {
        "file_name":
            path.name,

        "text_files":
            {},

        "binary_files":
            [],

        "nested_archives":
            [],

        # Metadata for every ZIP/JAR entry, including assets the parser does
        # not semantically decode. This makes skipped content auditable.
        "archive_entries":
            [],

        # Compatibility index consumed by the existing RULE-OBJ-* workflow parser.
        "rule_index":
            [],

        # Complete rule-family index from contents.txt (all RULE-* classes).
        "all_rule_index":
            [],

        "instance_index":
            [],

        "instance_records":
            [],

        "record_catalog":
            [],

        # Which PR7d layout variants each binary file used, and records whose structure could not be read.
        "pr7d_format":
            {},

        "pr7d_failures":
            [],

        "schema_objects":
            [],

        "schema_object_count":
            None,

        "errors":
            [],
    }

    try:

        with zipfile.ZipFile(
            path,
            "r",
        ) as jar:

            check_archive_size(jar, Path(path).name)

            binary_files = {}

            # ----------------------------------------------------------
            # Read archive contents
            # ----------------------------------------------------------

            for info in jar.infolist():

                file_name = info.filename
                suffix = Path(file_name).suffix.lower()
                entry_meta = {
                    "name": file_name,
                    "is_directory": bool(info.is_dir() or file_name.endswith("/")),
                    "size": info.file_size,
                    "compressed_size": info.compress_size,
                    "compression": str(info.compress_type),
                    "suffix": suffix,
                    "classification": (
                        "nested_archive" if suffix in ARCHIVE_EXTENSIONS else
                        "binary_candidate" if suffix in BINARY_EXTENSIONS else
                        "text_candidate" if suffix in TEXT_EXTENSIONS else
                        "unclassified_asset"
                    ),
                    "read_by_parser": False,
                }
                parsed_data["archive_entries"].append(entry_meta)
                if entry_meta["is_directory"]:
                    continue

                try:
                    # Nested archives can be very large and are only catalogued
                    # at this level. ZipInfo already carries their uncompressed
                    # size, so do not decompress/read them just to compute len().
                    if suffix in ARCHIVE_EXTENSIONS:
                        parsed_data["nested_archives"].append(
                            {"name": file_name, "size": info.file_size}
                        )
                        continue

                    # Only entries the parser actually consumes are materialized.
                    # This avoids decompressing irrelevant assets/classes in huge
                    # rule archives.
                    if suffix not in BINARY_EXTENSIONS and suffix not in TEXT_EXTENSIONS:
                        continue

                    content = jar.read(info)
                    entry_meta["read_by_parser"] = True

                    if suffix in BINARY_EXTENSIONS:
                        parsed_data["binary_files"].append(
                            {"name": file_name, "size": info.file_size}
                        )
                        binary_files[file_name] = content
                        continue

                    parsed_data["text_files"][file_name] = parse_text_content(
                        file_name, content
                    )

                except Exception as exc:

                    parsed_data[
                        "errors"
                    ].append(
                        {
                            "file":
                                file_name,
                            "error":
                                str(exc),
                        }
                    )

            # ----------------------------------------------------------
            # Build rule index
            # ----------------------------------------------------------

            for (
                file_name,
                content,
            ) in parsed_data[
                "text_files"
            ].items():

                if not file_name.endswith(
                    "contents.txt"
                ):
                    continue

                if not isinstance(
                    content,
                    str,
                ):
                    continue

                indexed_instances = parse_contents_instances(content)
                parsed_data["instance_index"].extend(indexed_instances)
                parsed_data["all_rule_index"].extend(
                    item
                    for item in indexed_instances
                    if str(item.get("instance_class") or "").upper().startswith("RULE-")
                )
                parsed_data["rule_index"].extend(
                    item
                    for item in indexed_instances
                    if str(item.get("instance_class") or "").upper().startswith("RULE-OBJ-")
                )

            flow_action_catalog = (
                _build_flow_action_catalog(
                    parsed_data[
                        "rule_index"
                    ]
                )
            )

            # ----------------------------------------------------------
            # Parse binary instances
            # ----------------------------------------------------------

            # Build the provenance lookup once. The old nested scan compared
            # every binary file against every indexed rule (O(B*R)); large Pega
            # exports can contain thousands of both.
            rules_by_storage: dict[str, list[dict]] = {}
            for rule in parsed_data["rule_index"]:
                storage_basename = Path(str(rule.get("storage_file") or "")).name
                if storage_basename:
                    rules_by_storage.setdefault(storage_basename, []).append(rule)

            for binary_name, binary_content in binary_files.items():

                binary_basename = Path(binary_name).name
                matching_rules = rules_by_storage.get(binary_basename, [])

                if not matching_rules:
                    continue

                records = (
                    parse_instances_binary(
                        binary_content,
                        matching_rules,
                        flow_action_catalog,
                    )
                )

                parsed_data[
                    "instance_records"
                ].extend(
                    records
                )

            # Decode every indexed record (not only RULE-OBJ-* flows) so
            # business rules and data records are visible downstream.
            instances_by_storage: dict[str, list[dict]] = {}
            for instance in parsed_data["instance_index"]:
                storage_basename = Path(str(instance.get("storage_file") or "")).name
                if storage_basename:
                    instances_by_storage.setdefault(storage_basename, []).append(instance)
            for binary_name, binary_content in binary_files.items():
                group = instances_by_storage.get(Path(binary_name).name)
                if group:
                    decoded_bin = pr7d.decode_bin(binary_content, Path(binary_name).name)
                    parsed_data["pr7d_format"][binary_name] = decoded_bin.fingerprint()
                    parsed_data["pr7d_failures"].extend(decoded_bin.failures)
                    parsed_data["record_catalog"].extend(
                        extract_all_records(binary_content, group, Path(binary_name).name, decoded_bin)
                    )

            # Schema archives export database tables as XML. Pega counts each
            # as a record, so surface them alongside the rule/data records.
            for info in jar.infolist():
                if info.is_dir():
                    continue
                if info.filename.endswith("MANIFEST.MF"):
                    manifest_text = jar.read(info).decode("utf-8", "replace")
                    declared = re.search(r"SchemaObjectCount:\s*(\d+)", manifest_text)
                    if declared:
                        parsed_data["schema_object_count"] = int(declared.group(1))
                elif info.filename.lower().endswith(".xml"):
                    xml_text = jar.read(info).decode("utf-8", "replace")
                    for table in re.finditer(
                        r'<table\s+name="([^"]+)"(.*?)</table>', xml_text, re.S
                    ):
                        parsed_data["schema_objects"].append({
                            "name": table.group(1),
                            "object_type": "database_table",
                            "column_count": len(re.findall(r"<column\b", table.group(2))),
                            "database": (re.search(r'databaseName="([^"]*)"', xml_text) or [None, ""])[1],
                            "storage_file": info.filename,
                        })

            # ----------------------------------------------------------
            # Diagnostics
            # ----------------------------------------------------------

            flow_records = [
                record
                for record
                in parsed_data[
                    "instance_records"
                ]
                if record.get(
                    "flow_graph"
                )
            ]

            print(
                f"[JAR PARSER] "
                f"{path.name}"
            )

            print(
                "[JAR PARSER] "
                f"RULE-OBJ workflow-compatible rules: "
                f"{len(parsed_data['rule_index'])}"
            )

            print(
                "[JAR PARSER] "
                f"All RULE-* instances: "
                f"{len(parsed_data['all_rule_index'])}"
            )

            print(
                "[JAR PARSER] "
                f"Indexed instances: "
                f"{len(parsed_data['instance_index'])}"
            )

            print(
                "[JAR PARSER] "
                f"Resolved binary records: "
                f"{len(parsed_data['instance_records'])}"
            )

            # ----------------------------------------------------------
            # Rule counts
            # ----------------------------------------------------------

            rule_counts = {}

            for rule in parsed_data[
                "rule_index"
            ]:

                rule_type = rule.get(
                    "rule_type",
                    "UNKNOWN",
                )

                rule_counts[
                    rule_type
                ] = (
                    rule_counts.get(
                        rule_type,
                        0,
                    )
                    + 1
                )

            print(
                "[JAR PARSER] Rule counts:"
            )

            for rule_type in sorted(
                rule_counts
            ):

                print(
                    f"    {rule_type}: "
                    f"{rule_counts[rule_type]}"
                )

            # ----------------------------------------------------------
            # Workflow diagnostics
            # ----------------------------------------------------------

            print(
                "[JAR PARSER] "
                "Workflow rules:"
            )

            for record in flow_records:

                graph = record[
                    "flow_graph"
                ]

                status = graph[
                    "topology_status"
                ]

                metadata = record.get(
                    "record_metadata",
                    {},
                )

                print(
                    f"    {graph['flow_name']} "
                    f"| record={record['record_offset']} "
                    f"| nodes={len(graph['nodes'])} "
                    f"| edges={len(graph['edges'])} "
                    f"| topology={status.get('topology_source', 'unknown')} "
                    f"| status={status.get('status', 'unknown')} "
                    f"| topology_unresolved={status.get('topology_unresolved_count', 0)} "
                    f"| binary_compact_discovered={status.get('binary_compact_discovered_count', 0)} "
                    f"| binary_compact_resolved={status.get('binary_compact_resolved_count', 0)} "
                    f"| binary_compact_unresolved={status.get('binary_compact_unresolved_count', 0)}"
                )

                if (
                    metadata.get(
                        "pxObjClass"
                    )
                    == "History-Rule"
                ):

                    print(
                        "        WARNING: "
                        "History-Rule selected"
                    )

            # A FLOW rule must not silently share a weakly-resolved PR7d
            # record with another FLOW rule. Report this explicitly so a
            # regression is visible in the console rather than masquerading
            # as three different zero-node workflows.
            _flow_offsets = {}
            for _record in flow_records:
                _offset = _record.get("record_offset")
                if _offset is None:
                    continue
                _storage = str(_record.get("storage_file") or "")
                _flow_offsets.setdefault((_storage, _offset), []).append(
                    (_record.get("flow_graph") or {}).get("flow_name")
                )
            for (_storage, _offset), _names in sorted(_flow_offsets.items()):
                if len(_names) > 1:
                    print(
                        "[JAR PARSER] WARNING: duplicate FLOW record "
                        f"resolution at storage={_storage} offset={_offset}: "
                        f"{', '.join(str(n) for n in _names)}"
                    )

            # ----------------------------------------------------------
            # Binary diagnostics
            # ----------------------------------------------------------

            successful = sum(
                1
                for record
                in parsed_data[
                    "instance_records"
                ]
                if not record.get(
                    "error"
                )
            )

            failed = sum(
                1
                for record
                in parsed_data[
                    "instance_records"
                ]
                if record.get(
                    "error"
                )
            )

            print(
                "[JAR PARSER] "
                "Binary records successfully parsed: "
                f"{successful}"
            )

            print(
                "[JAR PARSER] "
                "Binary records with errors: "
                f"{failed}"
            )

    except Exception as exc:

        parsed_data[
            "errors"
        ].append(
            {
                "archive":
                    path.name,
                "error":
                    str(exc),
            }
        )

    return parsed_data