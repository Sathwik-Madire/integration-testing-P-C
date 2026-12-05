"""Scanner and the three small text parsers (XML, MANIFEST, properties), plus the dispatcher and the parse pipeline."""
import asyncio
import json
from pathlib import Path

import pytest

from parsers.dispatcher import PARSER_MAPPING, parse_file
from parsers.manifest_parser import parse_manifest
from parsers.pipeline import parse_project as run_parse_project
from parsers.pipeline import parse_single_file
from parsers.properties_parser import parse_properties
from parsers.xml_parser import parse_xml
from scanner import scan_project
from scanner.classifier import classify_file
from scanner.config import IGNORED_DIRECTORIES, SUPPORTED_FILE_TYPES
from scanner.filters import is_ignored_directory, is_ignored_file, is_supported_file, should_skip
from scanner.metadata import extract_metadata
from scanner.scanner import ProjectScanner, save_scan_results


# ----------------------------------------------------------------------------- scanner

def test_classifier_maps_known_extensions_case_insensitively():
    assert classify_file(Path("a.JAR")) == "java_archive"
    assert classify_file(Path("Application.xml")) == "xml_file"
    assert classify_file(Path("x.properties")) == "properties_file"
    assert classify_file(Path("MANIFEST.MF")) == "manifest_file"
    assert classify_file(Path("notes.txt")) == "unknown"
    assert classify_file(Path("noextension")) == "unknown"


def test_filters():
    assert is_ignored_directory(Path("a/.git/config.xml"))
    assert is_ignored_directory(Path("node_modules/x.jar"))
    assert not is_ignored_directory(Path("rules/a.jar"))
    assert is_ignored_file(Path("x/.DS_Store"))
    assert not is_ignored_file(Path("x/readme.md"))
    assert is_supported_file(Path("a.XML"))
    assert not is_supported_file(Path("a.exe"))


def test_should_skip_directories_ignored_unsupported(tmp_path):
    (tmp_path / "d.xml").mkdir()          # a directory that looks like a file
    assert should_skip(tmp_path / "d.xml")
    (tmp_path / "a.exe").write_bytes(b"x")
    assert should_skip(tmp_path / "a.exe")
    (tmp_path / "ok.xml").write_text("<a/>")
    assert not should_skip(tmp_path / "ok.xml")


def test_scan_finds_supported_files_sorted_and_writes_results(tmp_path):
    root = tmp_path / "exp"
    (root / "sub").mkdir(parents=True)
    (root / "B.xml").write_text("<a/>")
    (root / "a.properties").write_text("k=v")
    (root / "sub" / "c.jar").write_bytes(b"PK")
    (root / "ignore.txt").write_text("x")
    (root / ".git").mkdir()
    (root / ".git" / "hook.xml").write_text("<a/>")
    (root / "node_modules").mkdir()
    (root / "node_modules" / "x.jar").write_bytes(b"PK")
    out = tmp_path / "out" / "scan" / "scan_results.json"

    results = scan_project(root, out)

    assert [r["name"] for r in results] == ["a.properties", "B.xml", "c.jar"]  # case-insensitive path order
    assert {r["type"] for r in results} == {"properties_file", "xml_file", "java_archive"}
    assert all(Path(r["path"]).is_absolute() for r in results)
    assert json.loads(out.read_text(encoding="utf-8")) == results


def test_scan_of_an_empty_export_is_an_empty_list_not_an_error(tmp_path):
    root = tmp_path / "empty"
    root.mkdir()
    assert scan_project(root, tmp_path / "o.json") == []
    assert json.loads((tmp_path / "o.json").read_text()) == []


def test_scan_refuses_a_missing_root_and_a_file_root(tmp_path):
    with pytest.raises(FileNotFoundError):
        ProjectScanner(tmp_path / "nope").scan()
    f = tmp_path / "f.xml"
    f.write_text("<a/>")
    with pytest.raises(NotADirectoryError):
        ProjectScanner(f).scan()


def test_metadata_reports_size_and_type(tmp_path):
    f = tmp_path / "a.xml"
    f.write_text("<a/>")
    meta = extract_metadata(f)
    assert meta["size"] == 4 and meta["type"] == "xml_file" and meta["extension"] == ".xml"


def test_save_scan_results_creates_parent_folders(tmp_path):
    target = tmp_path / "a" / "b" / "scan.json"
    save_scan_results([{"x": "é"}], target)
    assert json.loads(target.read_text(encoding="utf-8")) == [{"x": "é"}]


def test_supported_types_and_ignored_dirs_are_stable():
    assert set(SUPPORTED_FILE_TYPES) == {".jar", ".xml", ".properties", ".mf"}
    assert {".git", ".venv", "node_modules", "__pycache__"} <= IGNORED_DIRECTORIES


# ----------------------------------------------------------------------------- xml

def test_xml_parser_reads_application_with_archives(tmp_path):
    f = tmp_path / "Application.xml"
    f.write_text('<application name=" Shop " description="d"><sarfile name="s.sar" order="1"/><parfile name="r.par" order="2"/></application>')
    got = parse_xml(str(f))
    assert got["file_name"] == "Application.xml"
    assert got["application_name"] == "Shop"  # trimmed
    assert got["description"] == "d"
    assert got["schema_archive"] == {"name": "s.sar", "order": "1"}
    assert got["rules_archive"] == {"name": "r.par", "order": "2"}


def test_xml_parser_without_archives_has_no_archive_keys(tmp_path):
    f = tmp_path / "a.xml"
    f.write_text("<application/>")
    got = parse_xml(str(f))
    assert "schema_archive" not in got and "rules_archive" not in got
    assert got["application_name"] == ""


@pytest.mark.parametrize("body", ["<application", "", "not xml at all", "<a><b></a>"])
def test_xml_parser_reports_malformed_xml_as_an_error_not_an_exception(tmp_path, body):
    f = tmp_path / "bad.xml"
    f.write_text(body)
    got = parse_xml(str(f))
    assert got["file_name"] == "bad.xml" and got["error"]


def test_xml_parser_entity_bomb_stays_bounded(tmp_path):
    # billion-laughs style: the parser refuses or stays small; either way no crash and no huge result
    bomb = ('<?xml version="1.0"?><!DOCTYPE l [<!ENTITY a "' + "x" * 1000 + '"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">'
            '<!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]><application name="&c;"/>')
    f = tmp_path / "bomb.xml"
    f.write_text(bomb)
    got = parse_xml(str(f))
    assert got["file_name"] == "bomb.xml"
    assert len(json.dumps(got)) < 2_000_000


def test_xml_parser_missing_file_is_an_error_entry(tmp_path):
    assert "error" in parse_xml(str(tmp_path / "missing.xml"))


# ----------------------------------------------------------------------------- manifest / properties

def test_manifest_parser_reads_colon_lines_and_ignores_the_rest(tmp_path):
    f = tmp_path / "MANIFEST.MF"
    f.write_text("Manifest-Version: 1.0\n\nInstance-Count: 12\nno separator here\nURL: http://x:80/y\n", encoding="utf-8")
    got = parse_manifest(str(f))
    assert got["manifest"] == {"Manifest-Version": "1.0", "Instance-Count": "12", "URL": "http://x:80/y"}


def test_manifest_parser_empty_and_missing(tmp_path):
    f = tmp_path / "e.MF"
    f.write_text("")
    assert parse_manifest(str(f))["manifest"] == {}
    assert "error" in parse_manifest(str(tmp_path / "gone.MF"))


def test_manifest_parser_rejects_non_utf8_with_an_error_entry(tmp_path):
    f = tmp_path / "bin.MF"
    f.write_bytes(b"\xff\xfe\x00bad: x")
    got = parse_manifest(str(f))
    assert got["file_name"] == "bin.MF" and "error" in got


def test_properties_parser_skips_comments_blank_lines_and_keeps_equals_in_values(tmp_path):
    f = tmp_path / "a.properties"
    f.write_text("# comment\n\n a = 1 \nurl=http://h/?q=1\nnovalue\n", encoding="utf-8")
    assert parse_properties(str(f))["properties"] == {"a": "1", "url": "http://h/?q=1"}


def test_properties_parser_missing_file(tmp_path):
    assert "error" in parse_properties(str(tmp_path / "x.properties"))


# ----------------------------------------------------------------------------- dispatcher / parse pipeline

def test_dispatcher_routes_by_type_and_reports_unsupported_or_missing_path(tmp_path):
    f = tmp_path / "a.properties"
    f.write_text("k=v")
    assert parse_file({"name": "a.properties", "path": str(f), "type": "properties_file"})["properties"] == {"k": "v"}
    assert "Unsupported file type" in parse_file({"name": "x", "path": str(f), "type": "unknown"})["error"]
    assert parse_file({"name": "x", "path": "", "type": "xml_file"})["error"] == "File path is missing."
    assert set(PARSER_MAPPING) == {"xml_file", "properties_file", "manifest_file", "java_archive", "python_archive"}


def test_parse_single_file_turns_a_parser_crash_into_an_error_entry(monkeypatch):
    def boom(_meta):
        raise RuntimeError("explode")
    monkeypatch.setattr("parsers.pipeline.parse_file", boom)
    got = asyncio.run(parse_single_file({"name": "n"}))
    assert got == {"file_name": "n", "error": "explode"}


def test_parse_project_parses_every_scanned_file_in_order(tmp_path, export_dir):
    scan = tmp_path / "scan.json"
    out = tmp_path / "parsed" / "parsed.json"
    scan_project(export_dir, scan)
    asyncio.run(run_parse_project(scan, out))
    parsed = json.loads(out.read_text(encoding="utf-8"))
    assert [p["file_name"] for p in parsed] == ["Application.xml", "MANIFEST.MF", "rules.par.jar"]
    assert not [p for p in parsed if p.get("error")]


def test_parse_project_without_scan_results_fails_clearly(tmp_path):
    with pytest.raises(FileNotFoundError, match="Scan results"):
        asyncio.run(run_parse_project(tmp_path / "nope.json", tmp_path / "o.json"))


def test_parse_project_with_an_empty_scan_writes_an_empty_list(tmp_path):
    scan = tmp_path / "s.json"
    scan.write_text("[]")
    asyncio.run(run_parse_project(scan, tmp_path / "o" / "p.json"))
    assert json.loads((tmp_path / "o" / "p.json").read_text()) == []


def test_parse_project_keeps_going_when_one_file_is_corrupt(tmp_path):
    good = tmp_path / "ok.properties"
    good.write_text("a=b")
    bad = tmp_path / "bad.jar"
    bad.write_bytes(b"this is not a zip")
    scan = tmp_path / "s.json"
    scan.write_text(json.dumps([
        {"name": "bad.jar", "path": str(bad), "type": "java_archive"},
        {"name": "ok.properties", "path": str(good), "type": "properties_file"},
    ]))
    asyncio.run(run_parse_project(scan, tmp_path / "p.json"))
    parsed = json.loads((tmp_path / "p.json").read_text())
    assert parsed[1]["properties"] == {"a": "b"}
    assert parsed[0]["errors"], "the corrupt archive is reported, not raised"
