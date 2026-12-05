"""Schema errors must say what is wrong and where, never repeat the whole document back."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import graph_common as gc  # noqa: E402

SCHEMA = {
    "type": "object",
    "required": ["meta", "nodes"],
    "properties": {
        "meta": {"type": "object", "required": ["engine"]},
        "nodes": {
            "type": "array",
            "items": {
                "oneOf": [
                    {"type": "object", "required": ["type", "kind"], "properties": {"type": {"enum": ["actor"]}}},
                    {"type": "object", "required": ["type", "seq"], "properties": {"type": {"enum": ["step"]}}},
                ]
            },
        },
    },
}


def validate(tmp_path, document):
    schema_path = tmp_path / "schema.json"
    schema_path.write_text(json.dumps(SCHEMA), encoding="utf-8")
    return gc.validate_schema(document, schema_path)


def test_valid_document_has_no_errors(tmp_path):
    document = {"meta": {"engine": "x"}, "nodes": [{"type": "actor", "kind": "person"}]}
    assert validate(tmp_path, document) == []


def test_reports_the_branch_the_node_was_aiming_for(tmp_path):
    document = {"meta": {"engine": "x"}, "nodes": [{"type": "actor"}, {"type": "step"}]}
    errors = validate(tmp_path, document)
    assert errors == [
        "nodes[0]: 'kind' is a required property",
        "nodes[1]: 'seq' is a required property",
    ]


def test_counts_repeats_instead_of_listing_each(tmp_path):
    document = {"meta": {"engine": "x"}, "nodes": [{"type": "actor"} for _ in range(5)]}
    assert validate(tmp_path, document) == ["nodes[0]: 'kind' is a required property (and 4 more like it)"]


def test_never_repeats_the_document(tmp_path):
    big = {"type": "actor", "payload": "x" * 5000}
    errors = validate(tmp_path, {"meta": {}, "nodes": [big]})
    assert errors
    assert all(len(line) < 300 for line in errors)
    assert not any("xxxx" in line for line in errors)


def test_follows_the_branch_the_document_got_furthest_into(tmp_path):
    schema = {
        "oneOf": [
            {"type": "object", "required": ["bindings"]},
            {"type": "object", "required": ["nodes"], "properties": {"nodes": {"type": "array", "items": {"required": ["id"]}}}},
        ]
    }
    path = tmp_path / "s.json"
    path.write_text(json.dumps(schema), encoding="utf-8")
    assert gc.validate_schema({"nodes": [{}]}, path) == ["nodes[0]: 'id' is a required property"]
