"""The conformance command. Every export here is SYNTHETIC test data written in code; evidence is written to a temporary folder, never to the real one."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

import synth
from versions import conformance, registry
from versions.conformance import ConformanceError


def _export(tmp_path: Path, version: str, name: str = "SynthExport_1") -> Path:
    folder = synth.export_folder(tmp_path / f"{name}_folder")
    (folder / "MANIFEST.MF").write_text(f"Manifest-Version: 1.0\nInstance-Count: 1\nPega-Version: {version}\n", encoding="utf-8")
    return synth.zip_folder(folder, tmp_path / f"{name}.zip")


def test_a_matching_line_records_a_passed_run_with_the_hash_and_no_export_content(tmp_path):
    z = _export(tmp_path, "25.1.0")
    evidence = tmp_path / "evidence"
    run = conformance.record_run(z, "25", "Test Approver", evidence_dir=evidence)
    assert run["result"] == "passed" and run["sha256"] == hashlib.sha256(z.read_bytes()).hexdigest() and run["sizeBytes"] == z.stat().st_size
    assert run["readRecords"] > 0 and run["parseErrors"] == 0 and run["approver"] == "Test Approver"
    text = (evidence / "pega-25.json").read_text(encoding="utf-8")
    assert json.loads(text)["runs"] == [run]
    assert "SHOP-WORK" not in text and "ORDERFLOW" not in text
    assert registry.evidence_level("25", evidence_dir=evidence) == "verified"


def test_a_claim_for_another_line_raises_and_records_nothing(tmp_path):
    z = _export(tmp_path, "25.1.0")
    evidence = tmp_path / "evidence"
    with pytest.raises(ConformanceError, match="not 24"):
        conformance.record_run(z, "24", "Test Approver", evidence_dir=evidence)
    assert not evidence.exists() or not list(evidence.glob("*.json"))


def test_an_export_that_states_no_listed_version_proves_nothing(tmp_path):
    z = _export(tmp_path, "22.1")
    with pytest.raises(ConformanceError, match="does not state a version"):
        conformance.record_run(z, "25", "Test Approver", evidence_dir=tmp_path / "evidence")


@pytest.mark.parametrize("line,approver,message", [("22", "A", "not one of the listed"), ("25", "  ", "approves")])
def test_bad_arguments_are_refused_before_any_work(tmp_path, line, approver, message):
    with pytest.raises(ConformanceError, match=message):
        conformance.record_run(tmp_path / "x.zip", line, approver, evidence_dir=tmp_path / "evidence")


def test_only_a_zip_file_is_accepted(tmp_path):
    folder = synth.export_folder(tmp_path / "Folder")
    with pytest.raises(ConformanceError, match=".zip"):
        conformance.record_run(folder, "25", "Test Approver", evidence_dir=tmp_path / "evidence")


def test_a_run_with_reading_errors_is_recorded_as_failed(tmp_path, monkeypatch):
    z = _export(tmp_path, "25.1.0")
    real = conformance._read

    def with_error(path: Path) -> dict:
        data = real(path)
        if path.name == "coverage_report.json":
            data = {**data, "parse_errors": [{"file": "x", "error": "boom"}]}
        return data

    monkeypatch.setattr(conformance, "_read", with_error)
    evidence = tmp_path / "evidence"
    run = conformance.record_run(z, "25", "Test Approver", evidence_dir=evidence)
    assert run["result"] == "failed" and run["parseErrors"] == 1
    assert registry.evidence_level("25", evidence_dir=evidence) == "not_verified"


def test_the_same_export_is_one_run_not_two(tmp_path):
    z = _export(tmp_path, "25.1.0")
    evidence = tmp_path / "evidence"
    conformance.record_run(z, "25", "Test Approver", evidence_dir=evidence)
    conformance.record_run(z, "25", "Test Approver", evidence_dir=evidence)
    assert len(json.loads((evidence / "pega-25.json").read_text(encoding="utf-8"))["runs"]) == 1


def test_the_command_line_reports_and_sets_the_exit_code(tmp_path, capsys, monkeypatch):
    z = _export(tmp_path, "25.1.0")
    monkeypatch.setattr(registry, "EVIDENCE_DIR", tmp_path / "evidence")
    monkeypatch.setattr(conformance.record_run, "__kwdefaults__", {**conformance.record_run.__kwdefaults__, "evidence_dir": tmp_path / "evidence"})
    assert conformance.main(["--export", str(z), "--line", "25", "--approver", "Test Approver"]) == 0
    assert "Recorded for Pega 25: passed" in capsys.readouterr().out
    assert conformance.main(["--export", str(z), "--line", "24", "--approver", "Test Approver"]) == 2
    assert "Not recorded" in capsys.readouterr().err
