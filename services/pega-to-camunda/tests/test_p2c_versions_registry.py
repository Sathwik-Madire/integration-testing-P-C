"""Pega version registry: profiles, evidence level and the major/minor to line table. All profile data here is synthetic."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from versions import registry
from versions.registry import RegistryError


def _write(directory: Path, name: str, data: dict) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f"{name}.json").write_text(json.dumps(data), encoding="utf-8")


def _profile(line="24", **over) -> dict:
    return {"id": line, "label": f"Pega {line}", "releases": [], "differences": [], "notes": "n", **over}


def test_five_lines_load_with_8_8_first():
    assert registry.lines() == ["8.8", "23", "24", "25", "26"]


@pytest.mark.parametrize("major,minor,line", [(8, 8, "8.8"), (8, 23, "23"), (8, 24, "24"), (8, 25, "25"), (8, 26, "26"), (8, 27, None), (23, 1, "23"), (24, 2, "24"), (25, None, "25"), (26, 1, "26"), (8, 7, None), (8, None, None), (22, 1, None), (27, 1, None)])
def test_line_of(major, minor, line):
    assert registry.line_of(major, minor) == line


def test_every_shipped_difference_has_a_source_and_read_date():
    for line, profile in registry.load_profiles().items():
        for diff in profile["differences"]:
            assert diff["source"].startswith("https://") and diff["read"], line


def test_a_difference_without_source_is_refused(tmp_path):
    _write(tmp_path, "pega-24", _profile(differences=[{"text": "x", "read": "2026-11-24"}]))
    with pytest.raises(RegistryError, match="source"):
        registry.load_profiles(tmp_path)


def test_a_difference_without_read_date_is_refused(tmp_path):
    _write(tmp_path, "pega-24", _profile(differences=[{"text": "x", "source": "https://e.test"}]))
    with pytest.raises(RegistryError, match="date"):
        registry.load_profiles(tmp_path)


def test_profile_id_must_match_its_file(tmp_path):
    _write(tmp_path, "pega-24", _profile("25"))
    with pytest.raises(RegistryError, match="id"):
        registry.load_profiles(tmp_path)


def test_evidence_for_something_that_is_not_a_line_is_refused(tmp_path):
    _write(tmp_path, "pega-99", {"runs": []})
    with pytest.raises(RegistryError, match="version line"):
        registry.load_evidence(tmp_path, profiles={"24": _profile()})


def test_evidence_level_follows_recorded_runs(tmp_path):
    profiles = {"24": _profile(), "25": _profile("25")}
    _write(tmp_path, "pega-24", {"runs": [{"result": "failed"}]})
    assert registry.evidence_level("24", evidence_dir=tmp_path, profiles=profiles) == "not_verified"
    assert registry.evidence_level("25", evidence_dir=tmp_path, profiles=profiles) == "not_verified"
    _write(tmp_path, "pega-24", {"runs": [{"result": "failed"}, {"result": "passed"}]})
    assert registry.evidence_level("24", evidence_dir=tmp_path, profiles=profiles) == "verified"


def test_describe_reports_runs_and_differences():
    info = registry.describe("25")
    assert info["label"] and info["evidenceLevel"] in ("verified", "not_verified")
    assert info["evidenceRuns"] == len([r for r in registry.load_evidence()["25"] if r.get("result") == "passed"])
    assert info["differences"]


def test_unknown_line_is_an_error():
    with pytest.raises(RegistryError):
        registry.describe("22")


def test_override_for_finds_a_module_only_when_it_exists(tmp_path, monkeypatch):
    pkg = tmp_path / "ovr_pkg"
    pkg.mkdir()
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "pega_8_8.py").write_text("def apply(analysis, parsed):\n    return {**analysis, 'touched': len(parsed)}\n", encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))
    assert registry.override_for("24", package="ovr_pkg") is None
    assert registry.override_for(None, package="ovr_pkg") is None
    apply = registry.override_for("8.8", package="ovr_pkg")
    assert apply({"a": 1}, [1, 2]) == {"a": 1, "touched": 2}


def test_the_pipeline_applies_a_line_override_and_is_unchanged_without_one(tmp_path, monkeypatch):
    import asyncio
    import synth
    from analyzers.pipeline import analyze_project

    folder = synth.export_folder(tmp_path / "Shop_1")
    parsed = tmp_path / "parsed.json"
    from parsers import parse_project  # noqa: F401  (the same entry the pipeline uses)
    scan = tmp_path / "scan.json"
    from scanner import scan_project
    scan_project(folder, scan)
    asyncio.run(parse_project(scan, parsed))

    plain = tmp_path / "plain.json"
    asyncio.run(analyze_project(parsed, plain))
    assert "override_marker" not in json.loads(plain.read_text(encoding="utf-8"))

    monkeypatch.setattr(registry, "override_for", lambda line: (lambda analysis, rows: {**analysis, "override_marker": [line, len(rows)]}))
    marked = tmp_path / "marked.json"
    asyncio.run(analyze_project(parsed, marked))
    got = json.loads(marked.read_text(encoding="utf-8"))
    assert got["override_marker"][0] == "25" and got["override_marker"][1] > 0


def test_an_internal_version_without_a_source_is_refused(tmp_path):
    _write(tmp_path, "pega-24", _profile(internalVersions=[{"major": 8, "minor": 24}]))
    with pytest.raises(RegistryError, match="internal version"):
        registry.load_profiles(tmp_path)


def test_an_internal_version_may_be_listed_without_a_source_only_when_a_person_states_it(tmp_path):
    _write(tmp_path, "pega-24", _profile(internalVersions=[{"major": 8, "minor": 24, "text": "t", "statedBy": "someone"}]))
    assert registry.load_profiles(tmp_path)["24"]["internalVersions"][0]["statedBy"] == "someone"


def test_the_shipped_profiles_map_8_23_to_8_26_and_say_which_stamps_are_unsourced():
    profiles = registry.load_profiles()
    for line, minor in (("23", 23), ("24", 24), ("25", 25), ("26", 26)):
        assert any(a["minor"] == minor for a in profiles[line]["internalVersions"]), line
    assert all("source" in a for a in profiles["23"]["internalVersions"] + profiles["24"]["internalVersions"])
    assert all("statedBy" in a and "source" not in a for a in profiles["25"]["internalVersions"] + profiles["26"]["internalVersions"])
