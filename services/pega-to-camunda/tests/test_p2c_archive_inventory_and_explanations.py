import json
import zipfile

from analyzers.pega_analyzer import analyze_pega_structure
from scanner.archive_inventory import inspect_archive_tree


def test_inspect_archive_tree_includes_nested_jar_entries(tmp_path):
    nested = tmp_path / "nested.jar"
    with zipfile.ZipFile(nested, "w") as archive:
        archive.writestr("META-INF/contents.txt", "rule index")
        archive.writestr("instances.bin", b"binary")
    outer = tmp_path / "application.zip"
    with zipfile.ZipFile(outer, "w") as archive:
        archive.writestr("Application.xml", "<application />")
        archive.write(nested, "rules.jar")

    result = inspect_archive_tree(outer)
    assert result["entry_count"] == 4
    assert result["nested_archive_count"] == 1
    assert not result["errors"]
    assert any(item["qualified_name"].endswith("rules.jar!/instances.bin") for item in result["entries"])


def test_application_structure_falls_back_to_rule_application_json():
    parsed = [{
        "file_name": "Application.xml",
        "application_name": "",
        "description": "",
        "schema_archive": {"name": "schema.jar"},
        "rules_archive": {"name": "rules.jar"},
        "text_files": {},
    }, {
        "file_name": "rules.jar",
        "text_files": {"META-INF/applications/app.json": {
            "pxObjClass": "Rule-Application",
            "pyProductName": "Example",
            "pyProductVersion": "01.02.03",
            "pyLabel": "Example Application",
            "pyDescription": "Example description",
            "pyRuleSet": "ExampleRules",
        }},
    }]
    result = analyze_pega_structure(parsed)
    assert result["application_name"] == "Example"
    assert result["display_name"] == "Example Application"
    assert result["product_version"] == "01.02.03"
    assert result["ruleset"] == "ExampleRules"
