"""envfile, pipeline cache, project identity, source preparation and snapshot, coverage check, report, the pipeline runner and the worker."""
import asyncio
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

import envfile
import pipeline_cache as pc
import project_identity as pid
import projects
import synth
from conftest import SERVICE
from pipeline_runner import run_pipeline
from projects import ProjectEntry, prepare_source
from report import build_report, write_report
from verify_coverage import build_report as coverage_report
from verify_coverage import expected_instances, verify


# ----------------------------------------------------------------------------- envfile (never prints or logs a value)

@pytest.fixture(autouse=True)
def _env_keys_restored(monkeypatch):
    """set_env_value also sets os.environ; make sure the test keys are removed again whatever a test does."""
    for key in ("P2C_TEST_KEY", "P2C_K"):
        monkeypatch.setenv(key, "x")
        monkeypatch.delenv(key)


def test_envfile_appends_replaces_and_keeps_other_lines(tmp_path, monkeypatch, capsys):
    f = tmp_path / ".env"
    f.write_text("# keep me\nOTHER=1\n", encoding="utf-8")
    envfile.set_env_value("P2C_TEST_KEY", "first", f)
    assert f.read_text(encoding="utf-8") == "# keep me\nOTHER=1\nP2C_TEST_KEY=first\n"
    envfile.set_env_value("P2C_TEST_KEY", "second", f)
    assert f.read_text(encoding="utf-8").count("P2C_TEST_KEY") == 1 and "P2C_TEST_KEY=second" in f.read_text(encoding="utf-8")
    assert os.environ["P2C_TEST_KEY"] == "second"
    out = capsys.readouterr()
    assert out.out == "" and out.err == "", "writing a setting must not print its value"


def test_envfile_creates_the_file_and_ignores_commented_lines_with_the_same_key(tmp_path, monkeypatch):
    f = tmp_path / "new.env"
    envfile.set_env_value("P2C_K", "v", f)
    assert f.read_text(encoding="utf-8") == "P2C_K=v\n"
    f.write_text("#P2C_K=old\n", encoding="utf-8")
    envfile.set_env_value("P2C_K", "v2", f)
    assert f.read_text(encoding="utf-8") == "#P2C_K=old\nP2C_K=v2\n"


def test_envfile_values_with_equals_and_spaces_round_trip(tmp_path, monkeypatch):
    f = tmp_path / ".env"
    envfile.set_env_value("P2C_K", "a=b c", f)
    assert f.read_text(encoding="utf-8") == "P2C_K=a=b c\n"


@pytest.mark.parametrize("value", ["x\nINJECTED=1", "x\r\nINJECTED=1", "a\x00b"])
def test_envfile_refuses_values_that_would_inject_another_setting(tmp_path, value):
    f = tmp_path / ".env"
    with pytest.raises(ValueError) as err:
        envfile.set_env_value("P2C_K", value, f)
    assert "INJECTED" not in str(err.value), "the refusal must not echo the value"
    assert not f.exists() and os.environ.get("P2C_K") is None


@pytest.mark.parametrize("key", ["", "1A", "A B", "A=B", "A\nB", "é"])
def test_envfile_refuses_bad_names(tmp_path, key):
    with pytest.raises(ValueError):
        envfile.set_env_value(key, "v", tmp_path / ".env")
    assert not (tmp_path / ".env").exists()


def test_the_default_env_path_is_the_service_folder_and_tests_never_use_it():
    assert envfile.DEFAULT_ENV_PATH == SERVICE / ".env"


# ----------------------------------------------------------------------------- pipeline_cache

def _built_output(tmp_path, source):
    out = tmp_path / "out"
    for rel in ("scan/scan_results.json", "parsed/parsed_results.json", "analysis/analysis_results.json", "graph/graph_results.json"):
        (out / rel).parent.mkdir(parents=True, exist_ok=True)
        (out / rel).write_text("{}")
    pc.write_state(source, out)
    return out


def test_cache_miss_without_state_or_artifacts(tmp_path, export_dir):
    assert pc.is_reusable(export_dir, tmp_path / "none") is False
    out = tmp_path / "out"
    pc.write_state(export_dir, out)  # state but no artifacts
    assert pc.is_reusable(export_dir, out) is False


def test_cache_hit_when_nothing_changed(tmp_path, export_dir):
    out = _built_output(tmp_path, export_dir)
    assert pc.is_reusable(export_dir, out) is True
    state = json.loads(pc.pipeline_state_path(out).read_text())
    assert state["version"] == 3 and state["fingerprint"] == pc.source_fingerprint(export_dir)


@pytest.mark.parametrize("change", ["edit", "add", "remove", "rename"])
def test_cache_is_invalidated_by_any_change_to_the_source(tmp_path, export_dir, change):
    out = _built_output(tmp_path, export_dir)
    target = export_dir / "Application.xml"
    if change == "edit":
        target.write_text(target.read_text() + " ")
    elif change == "add":
        (export_dir / "extra.properties").write_text("a=b")
    elif change == "remove":
        target.unlink()
    else:
        target.rename(export_dir / "Renamed.xml")
    assert pc.is_reusable(export_dir, out) is False


def test_cache_ignores_the_tools_own_folders(tmp_path, export_dir):
    out = _built_output(tmp_path, export_dir)
    (export_dir / "output").mkdir()
    (export_dir / "output" / "x.json").write_text("{}")
    (export_dir / ".git").mkdir()
    (export_dir / ".git" / "HEAD").write_text("ref")
    assert pc.is_reusable(export_dir, out) is True


def test_cache_is_tied_to_the_source_path_and_survives_no_corrupt_state(tmp_path, export_dir):
    out = _built_output(tmp_path, export_dir)
    other = synth.export_folder(tmp_path / "Other")
    assert pc.is_reusable(other, out) is False
    pc.pipeline_state_path(out).write_text("{not json")
    assert pc.is_reusable(export_dir, out) is False


def test_a_state_that_is_valid_json_but_not_an_object_is_a_miss_not_a_crash(tmp_path, export_dir):
    out = _built_output(tmp_path, export_dir)
    pc.pipeline_state_path(out).write_text("[]")
    assert pc.is_reusable(export_dir, out) is False


def test_cache_fingerprint_of_a_zip_uses_name_size_and_time(tmp_path, export_dir):
    z = synth.zip_folder(export_dir, tmp_path / "Shop.zip")
    first = pc.source_fingerprint(z)
    assert first == pc.source_fingerprint(z)
    z.write_bytes(z.read_bytes() + b"0")
    assert pc.source_fingerprint(z) != first


def test_fingerprint_of_an_empty_folder_is_stable(tmp_path):
    (tmp_path / "e").mkdir()
    assert pc.source_fingerprint(tmp_path / "e") == pc.source_fingerprint(tmp_path / "e")


# ----------------------------------------------------------------------------- project identity

def test_identity_is_path_scoped_deterministic_and_case_insensitive(tmp_path):
    a, b = tmp_path / "A", tmp_path / "B"
    a.mkdir(), b.mkdir()
    assert pid.compute_project_id(a) == pid.compute_project_id(a) and pid.compute_project_id(a) != pid.compute_project_id(b)
    assert pid.compute_project_id(a).startswith("pg-") and len(pid.compute_project_id(a)) == 27
    if os.name == "nt":
        assert pid.compute_project_id(str(a).upper()) == pid.compute_project_id(str(a).lower())


def test_identity_is_written_reused_and_replaced_when_the_source_changes(tmp_path):
    out, src = tmp_path / "out", tmp_path / "src"
    src.mkdir()
    first = pid.ensure_project_identity(out, src)
    assert pid.ensure_project_identity(out)["project_id"] == first["project_id"]
    assert pid.read_project_id(out) == first["project_id"]
    other = tmp_path / "src2"
    other.mkdir()
    assert pid.ensure_project_identity(out, other)["project_id"] != first["project_id"]


def test_identity_falls_back_to_the_output_folder_and_survives_a_corrupt_file(tmp_path):
    out = tmp_path / "out"
    got = pid.ensure_project_identity(out)
    assert got["project_id"].startswith("pg-output-") and got["source_path"] is None
    (out / pid.IDENTITY_FILE).write_text("{broken")
    assert pid.ensure_project_identity(out)["project_id"] == got["project_id"]
    (out / pid.IDENTITY_FILE).write_text(json.dumps({"no": "id"}))
    assert pid.ensure_project_identity(out)["project_id"] == got["project_id"]


# ----------------------------------------------------------------------------- projects (source preparation)

def test_projects_and_output_folders_come_from_the_environment_or_the_defaults(monkeypatch, tmp_path):
    assert projects.projects_dir() == (SERVICE / "projects").resolve()
    assert projects.output_root() == (SERVICE / "output").resolve()
    monkeypatch.setenv("PEGA_PROJECTS_DIR", str(tmp_path / "p"))
    monkeypatch.setenv("PEGA_OUTPUT_DIR", "rel/out")
    assert projects.projects_dir() == tmp_path / "p"
    assert projects.output_root() == (SERVICE / "rel" / "out").resolve()


def test_a_folder_source_is_used_in_place(tmp_path, export_dir):
    entry = ProjectEntry("Shop", export_dir.name, export_dir, False, 0)
    assert prepare_source(entry, tmp_path / "out") == export_dir


def test_a_zip_is_extracted_once_and_again_only_when_it_changed(tmp_path, export_dir):
    z = synth.zip_folder(export_dir, tmp_path / "Shop_1.zip")
    entry = ProjectEntry("Shop", "Shop_1", z, True, 0)
    out = tmp_path / "out"
    target = prepare_source(entry, out)
    assert target == out / "source" and (target / "Application.xml").is_file()
    marker = target / projects.EXTRACT_MARKER
    (target / "kept.txt").write_text("x")
    assert prepare_source(entry, out) == target and (target / "kept.txt").exists(), "unchanged zip is not extracted again"
    with zipfile.ZipFile(z, "a") as arc:
        arc.writestr("new.properties", "a=b")
    again = prepare_source(entry, out)
    assert (again / "new.properties").is_file() and not (again / "kept.txt").exists() and marker.is_file()


def test_a_zip_with_a_path_that_escapes_is_refused_before_anything_is_extracted(tmp_path):
    z = tmp_path / "evil.zip"
    with zipfile.ZipFile(z, "w") as arc:
        arc.writestr("ok.xml", "<a/>")
        arc.writestr("../escaped.txt", "x")
    entry = ProjectEntry("evil", "evil", z, True, 0)
    with pytest.raises(SystemExit, match="Unsafe path"):
        prepare_source(entry, tmp_path / "out")
    assert not (tmp_path / "escaped.txt").exists() and not (tmp_path / "out" / "escaped.txt").exists()


def test_an_absolute_path_inside_a_zip_is_refused(tmp_path):
    z = tmp_path / "abs.zip"
    with zipfile.ZipFile(z, "w") as arc:
        arc.writestr(str(tmp_path / "outside.txt").replace("\\", "/"), "x")
    with pytest.raises(SystemExit):
        prepare_source(ProjectEntry("a", "a", z, True, 0), tmp_path / "out")
    assert not (tmp_path / "outside.txt").exists()


def test_a_corrupt_zip_raises_instead_of_producing_a_half_extracted_source(tmp_path):
    z = tmp_path / "bad.zip"
    z.write_bytes(b"not a zip")
    with pytest.raises(zipfile.BadZipFile):
        prepare_source(ProjectEntry("bad", "bad", z, True, 0), tmp_path / "out")


# ----------------------------------------------------------------------------- pipeline runner

def _entry(path, is_zip=False):
    return ProjectEntry(path.stem.split("_")[0], path.stem if is_zip else path.name, path, is_zip, 0)


def _run(entry, out, **kw):
    seen = []
    result = asyncio.run(run_pipeline(entry, out, progress=lambda s, m: seen.append((s, m)), **kw))
    return result, seen


def test_a_first_run_builds_everything_and_the_graph_satisfies_the_reader(tmp_path, export_dir):
    out = tmp_path / "out"
    result, seen = _run(_entry(export_dir), out)
    assert result["rebuilt"] is True and Path(result["graph_results"]).is_file()
    assert [s for s, _ in seen] == ["prepare", "scan", "parse", "xml", "analyze", "graph", "migrate", "migrate", "convert", "convert", "convert", "convert", "catalog", "catalog", "verify", "done"]
    for rel in ("scan/scan_results.json", "parsed/parsed_results.json", "analysis/analysis_results.json", "graph/graph_results.json", "coverage_report.json",
                ".pipeline_state.json", ".project_identity.json"):
        assert (out / rel).is_file(), rel
    graph = json.loads((out / "graph" / "graph_results.json").read_text(encoding="utf-8"))
    assert graph["workflow_count"] == 1 and graph["total_nodes"] == 4 and graph["total_edges"] == 3 and graph["verified_edges"] == 3
    assert graph["pega_version"]["version"] == "25.1.0" and graph["project"]["application_name"] == "Shop"
    assert json.loads((out / "coverage_report.json").read_text())["ok"] is True


def test_a_second_run_reuses_the_artifacts_and_force_rebuilds(tmp_path, export_dir):
    out = tmp_path / "out"
    _run(_entry(export_dir), out)
    graph_file = out / "graph" / "graph_results.json"
    stamp = graph_file.stat().st_mtime_ns
    result, seen = _run(_entry(export_dir), out)
    assert result["rebuilt"] is False and graph_file.stat().st_mtime_ns == stamp
    assert any("unchanged" in m for _, m in seen) and "scan" not in [s for s, _ in seen]
    result, seen = _run(_entry(export_dir), out, force=True)
    assert result["rebuilt"] is True and "scan" in [s for s, _ in seen]


def test_a_changed_export_is_rebuilt_and_a_deleted_artifact_is_regenerated(tmp_path, export_dir):
    out = tmp_path / "out"
    _run(_entry(export_dir), out)
    (export_dir / "extra.properties").write_text("a=b")
    assert _run(_entry(export_dir), out)[0]["rebuilt"] is True
    (out / "analysis" / "analysis_results.json").unlink()
    assert _run(_entry(export_dir), out)[0]["rebuilt"] is True


def test_a_zip_export_runs_and_its_extracted_copy_lives_in_the_output(tmp_path, export_dir):
    z = synth.zip_folder(export_dir, tmp_path / "Shop_20240101.zip")
    out = tmp_path / "out"
    result, _ = _run(_entry(z, True), out)
    assert result["rebuilt"] is True and Path(result["source_dir"]) == out / "source"
    assert _run(_entry(z, True), out)[0]["rebuilt"] is False


def test_an_empty_export_folder_fails_clearly_or_reports_nothing_decoded_but_never_hangs(tmp_path):
    empty = tmp_path / "Empty"
    empty.mkdir()
    out = tmp_path / "out"
    _run(_entry(empty), out)
    graph = json.loads((out / "graph" / "graph_results.json").read_text())
    assert graph["workflow_count"] == 0 and graph["total_nodes"] == 0
    report = json.loads((out / "coverage_report.json").read_text())
    assert report["ok"] is False, "an export with no records is never reported as fully covered"


def test_garbage_files_in_an_export_become_reported_errors_not_a_crash(tmp_path):
    bad = tmp_path / "Bad"
    bad.mkdir()
    (bad / "Application.xml").write_text("<application")
    (bad / "rules.jar").write_bytes(b"junk")
    out = tmp_path / "out"
    _run(_entry(bad), out)
    report = json.loads((out / "coverage_report.json").read_text())
    assert report["ok"] is False and report["parse_errors"]


def test_a_zip_slip_export_stops_the_run_with_a_clear_message(tmp_path):
    z = tmp_path / "Evil_1.zip"
    with zipfile.ZipFile(z, "w") as arc:
        arc.writestr("../x.xml", "<a/>")
    with pytest.raises(SystemExit, match="Unsafe path"):
        _run(_entry(z, True), tmp_path / "out")


def test_the_env_file_is_written_only_when_the_dotenv_switch_is_off(tmp_path, export_dir, monkeypatch):
    calls = []
    monkeypatch.setattr("pipeline_runner.set_env_value", lambda k, v: calls.append((k, v)))
    _run(_entry(export_dir), tmp_path / "o1")
    assert calls == [], "headless runs (PEGA_NO_DOTENV=1) must not write a .env"
    monkeypatch.delenv("PEGA_NO_DOTENV")
    _run(_entry(export_dir), tmp_path / "o2")
    assert calls == [("PROJECT_NAME", export_dir.name)]


def test_the_pipeline_run_does_not_touch_the_network_or_any_model_api(tmp_path, export_dir, no_external_network):
    _run(_entry(export_dir), tmp_path / "out")
    assert no_external_network == []


# ----------------------------------------------------------------------------- coverage and report

def test_expected_instances_reads_contents_and_notes_missing_binaries_and_bad_archives(tmp_path):
    folder = tmp_path / "e"
    folder.mkdir()
    (folder / "ok.jar").write_bytes(synth.rule_archive([("RULE-OBJ-FLOW", "SHOP-WORK", "A", synth.flow_strings("A", "SHOP-WORK"))]))
    (folder / "bad.jar").write_bytes(b"junk")
    with zipfile.ZipFile(folder / "nobin.jar", "w") as z:
        z.writestr("contents.txt", synth.contents_txt([("RULE-OBJ-FLOW SHOP-WORK B", "S", "Yes", "gone.bin")]))
    expected, unreadable = expected_instances(folder)
    assert {(i["archive"], i["has_binary"]) for i in expected} == {("ok.jar", True), ("nobin.jar", False)}
    assert [u["archive"] for u in unreadable] == ["bad.jar"]


def test_coverage_report_lists_missing_and_undecoded_records(tmp_path, export_dir):
    out = tmp_path / "out"
    _run(_entry(export_dir), out)
    parsed_file = out / "parsed" / "parsed_results.json"
    parsed = json.loads(parsed_file.read_text())
    jar = next(p for p in parsed if p.get("record_catalog"))
    jar["record_catalog"][0]["decoded"] = False
    parsed_file.write_text(json.dumps(parsed))
    report = coverage_report(export_dir, out)
    assert report["ok"] is False and len(report["undecoded"]) == 1 and report["undecoded"][0]["reason"] == "record not found inside its binary file"
    jar["record_catalog"] = []
    parsed_file.write_text(json.dumps(parsed))
    report = coverage_report(export_dir, out)
    assert len(report["missing"]) == 1 and report["missing"][0]["reason"] == "not in parser output"


def test_verify_writes_the_report_and_prints_a_one_line_summary(tmp_path, export_dir, capsys):
    out = tmp_path / "out"
    _run(_entry(export_dir), out)
    capsys.readouterr()
    report = verify(export_dir, out)
    assert report["ok"] is True and (out / "coverage_report.json").is_file()
    assert capsys.readouterr().out.startswith("Coverage OK: 1/1 records decoded")


def test_report_counts_everything_from_the_graph_and_says_nothing_is_estimated(tmp_path, export_dir):
    out = tmp_path / "out"
    _run(_entry(export_dir), out)
    text = build_report(out)
    assert text.startswith("# Implementation report: Shop")
    assert "- Workflows: 1 (0 system flows)" in text and "- Steps: 4" in text and "- Connections: 3" in text
    assert "| start | 1 |" in text and "| end | 1 |" in text and "No unresolved rule references." in text
    assert write_report(out) == out / "implementation-report.md" and (out / "implementation-report.md").read_text(encoding="utf-8") == text


def test_report_with_an_empty_graph_and_with_ambiguous_references(tmp_path):
    out = tmp_path / "out"
    (out / "graph").mkdir(parents=True)
    (out / "graph" / "graph_results.json").write_text(json.dumps({"workflows": [], "project": "not-a-dict"}))
    assert "- Workflows: 0 (0 system flows)" in build_report(out) and "Pega application" in build_report(out)
    (out / "graph" / "graph_results.json").write_text(json.dumps({"workflows": [
        {"flow_name": "F", "nodes": [{"type": "start"}], "edges": [], "rule_refs": [{"status": "ambiguous"}, {"status": "resolved"}], "is_system_flow": True}], "rule_count": 9}))
    text = build_report(out)
    assert "Rule references that could not be resolved to one rule: 1" in text and "| F | 1 | 0 | 1 | yes |" in text and "Rules in the export: 9" in text
    assert "Each unresolved rule reference needs a person" in text


def test_report_without_a_graph_fails_clearly(tmp_path):
    with pytest.raises(FileNotFoundError):
        build_report(tmp_path)


# ----------------------------------------------------------------------------- worker (headless entry point, run as the API runs it)

def _worker(*args, cwd=None):
    env = dict(os.environ)
    return subprocess.run([sys.executable, "-I", str(SERVICE / "worker.py"), *args], capture_output=True, text=True, encoding="utf-8", cwd=cwd or SERVICE, env=env, timeout=240)


def _events(proc):
    out = []
    for line in proc.stdout.splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if isinstance(ev, dict):
            out.append(ev)
    return out


def test_worker_streams_progress_lines_and_ends_with_a_result(tmp_path, export_dir):
    z = synth.zip_folder(export_dir, tmp_path / "Shop_1.zip")
    out = tmp_path / "out"
    proc = _worker("--source", str(z), "--out", str(out))
    assert proc.returncode == 0, proc.stderr
    events = _events(proc)
    assert events[-1]["stage"] == "result" and events[-1]["message"] == "ok" and events[-1]["rebuilt"] is True
    assert [e["stage"] for e in events if e["stage"] != "result"][0] == "prepare"
    assert (out / "implementation-report.md").is_file() and (out / "graph" / "graph_results.json").is_file()
    assert not (SERVICE / ".env").exists()
    # unchanged source: reused
    again = _events(_worker("--source", str(z), "--out", str(out)))
    assert again[-1]["rebuilt"] is False


def test_worker_reports_a_missing_source_with_exit_code_2(tmp_path):
    proc = _worker("--source", str(tmp_path / "nope.zip"), "--out", str(tmp_path / "out"))
    assert proc.returncode == 2
    assert _events(proc)[-1]["stage"] == "error" and "Source not found" in _events(proc)[-1]["message"]


def test_worker_turns_an_unsafe_zip_into_an_error_event_without_a_traceback(tmp_path):
    z = tmp_path / "Evil_1.zip"
    with zipfile.ZipFile(z, "w") as arc:
        arc.writestr("../x.xml", "<a/>")
    proc = _worker("--source", str(z), "--out", str(tmp_path / "out"))
    assert proc.returncode != 0 and "Traceback" not in proc.stdout
    assert "Unsafe path" in proc.stdout or "Unsafe path" in proc.stderr
