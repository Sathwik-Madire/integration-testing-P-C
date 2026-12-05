"""The conversion runner (conversions.py), its place in the pipeline, and the read routes for its results.

The packages themselves have their own tests; here they are replaced by stand-ins so the runner is tested on its own.
"""
import asyncio
import json
import os
import sys
import types
import zipfile
import io

import pytest

import conversions
from migration.targets.common import long_path

SLUG = "shop"


def put(path, text):
    os.makedirs(long_path(path.parent), exist_ok=True)
    with open(long_path(path), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


@pytest.fixture
def run_dir(tmp_path):
    put(tmp_path / "xml" / "manifest.csv", "file\n")
    return tmp_path


def stand_in(monkeypatch, name, run):
    module = types.ModuleType(name)
    module.run = run
    monkeypatch.setitem(sys.modules, name, module)


def ok_package(monkeypatch, name, status="ok", exit_code=0):
    def run(xml_dir, out_dir, **options):
        put(out_dir / "result.txt", f"{name} {sorted(options)}")
        return {"status": status, "exit_code": exit_code, "files": ["result.txt"], "summary": {"n": 1},
                "issues": [{"severity": "warning", "kind": "k", "reason": "r"}]}
    stand_in(monkeypatch, name, run)


def all_ok(monkeypatch):
    for package, _ in conversions.KINDS.values():
        ok_package(monkeypatch, package)


def test_the_three_kinds_map_to_their_packages():
    assert {k: v[0] for k, v in conversions.KINDS.items()} == {
        "integrations": "integration_migration", "dmn": "dmn_migration", "ui": "ui_migration"}
    assert set(conversions.TITLES) == set(conversions.KINDS)


def test_the_packages_exist_and_have_a_run_function():
    import importlib
    for package, _ in conversions.KINDS.values():
        assert callable(importlib.import_module(package).run), package


def test_every_kind_is_run_and_summarised(run_dir, monkeypatch):
    all_ok(monkeypatch)
    messages = []
    summary = conversions.run_conversions(run_dir, progress=lambda s, m: messages.append((s, m)))
    assert list(summary["kinds"]) == ["integrations", "dmn", "ui"]
    for kind, entry in summary["kinds"].items():
        assert entry["status"] == "ok" and entry["files"] == 1 and entry["issues"] == 1
        assert (run_dir / "conversions" / kind / "result.txt").is_file()
        assert json.loads((run_dir / "conversions" / f"{kind}.result.json").read_text(encoding="utf-8"))["issues_total"] == 1
    assert json.loads((run_dir / "conversions" / "summary.json").read_text(encoding="utf-8")) == summary
    assert [s for s, _ in messages] == ["convert"] * 3


def test_the_package_gets_the_xml_folder_and_its_options(run_dir, monkeypatch):
    seen = {}

    def run(xml_dir, out_dir, **options):
        seen["xml"], seen["out"], seen["options"] = xml_dir, out_dir, options
        return {"status": "ok", "exit_code": 0, "files": [], "summary": {}, "issues": []}
    stand_in(monkeypatch, "ui_migration", run)
    conversions.run_conversions(run_dir, ("ui",))
    assert seen["xml"] == run_dir / "xml" and seen["out"] == run_dir / "conversions" / "ui"
    assert seen["options"] == {"camunda": "both", "allow_review": True}


def test_a_failing_package_is_recorded_and_the_others_still_run(run_dir, monkeypatch):
    all_ok(monkeypatch)

    def boom(xml_dir, out_dir, **options):
        raise RuntimeError("secret C:\\path\\inside")
    stand_in(monkeypatch, "dmn_migration", boom)
    summary = conversions.run_conversions(run_dir)
    assert summary["kinds"]["dmn"]["status"] == "error" and summary["kinds"]["dmn"]["exit_code"] == 1
    assert summary["kinds"]["integrations"]["status"] == "ok" and summary["kinds"]["ui"]["status"] == "ok"
    assert "secret" not in (run_dir / "conversions" / "dmn.result.json").read_text(encoding="utf-8")  # the type, never the message


def test_a_package_that_returns_nothing_is_an_error(run_dir, monkeypatch):
    stand_in(monkeypatch, "dmn_migration", lambda xml_dir, out_dir, **o: None)
    assert conversions.run_conversions(run_dir, ("dmn",))["kinds"]["dmn"]["status"] == "error"


def test_a_partial_run_keeps_the_other_kinds_entries(run_dir, monkeypatch):
    all_ok(monkeypatch)
    conversions.run_conversions(run_dir)
    ok_package(monkeypatch, "dmn_migration", status="review", exit_code=2)
    summary = conversions.run_conversions(run_dir, ("dmn",))
    assert summary["kinds"]["dmn"]["status"] == "review"
    assert summary["kinds"]["integrations"]["status"] == "ok" and summary["kinds"]["ui"]["status"] == "ok"


def test_a_rerun_replaces_the_previous_output(run_dir, monkeypatch):
    all_ok(monkeypatch)
    conversions.run_conversions(run_dir, ("dmn",))
    put(run_dir / "conversions" / "dmn" / "stale.txt", "old")
    conversions.run_conversions(run_dir, ("dmn",))
    assert not (run_dir / "conversions" / "dmn" / "stale.txt").exists()


def test_a_folder_that_was_not_generated_here_is_never_deleted(run_dir, monkeypatch):
    all_ok(monkeypatch)
    put(run_dir / "conversions" / "dmn" / "mine.txt", "keep me")
    summary = conversions.run_conversions(run_dir, ("dmn",))
    assert summary["kinds"]["dmn"]["status"] == "error"
    assert (run_dir / "conversions" / "dmn" / "mine.txt").read_text(encoding="utf-8") == "keep me"


def test_without_a_decoded_run_nothing_is_attempted(tmp_path):
    with pytest.raises(FileNotFoundError):
        conversions.run_conversions(tmp_path)


def test_an_unknown_kind_is_refused(run_dir):
    with pytest.raises(ValueError):
        conversions.run_conversions(run_dir, ("nope",))


# ----------------------------------------------------------------------------- the pipeline runs them

def test_the_pipeline_runs_the_conversions_after_the_migrated_projects(tmp_path, monkeypatch, export_dir):
    import pipeline_runner
    from projects import ProjectEntry
    all_ok(monkeypatch)
    stages = []
    entry = ProjectEntry(name=export_dir.name, stem=export_dir.name, path=export_dir, is_zip=False, mtime=export_dir.stat().st_mtime)
    out = tmp_path / "out"
    asyncio.run(pipeline_runner.run_pipeline(entry, out, force=True, progress=lambda s, m: stages.append(s)))
    assert stages.index("migrate") < stages.index("convert") < stages.index("verify")
    assert set(json.loads((out / "conversions" / "summary.json").read_text(encoding="utf-8"))["kinds"]) == set(conversions.KINDS)


def test_a_reused_run_without_conversions_gets_them_added_without_a_rebuild(tmp_path, monkeypatch, export_dir):
    import pipeline_runner
    from projects import ProjectEntry
    all_ok(monkeypatch)
    entry = ProjectEntry(name=export_dir.name, stem=export_dir.name, path=export_dir, is_zip=False, mtime=export_dir.stat().st_mtime)
    out = tmp_path / "out"
    asyncio.run(pipeline_runner.run_pipeline(entry, out, force=True, progress=lambda s, m: None))
    import shutil
    shutil.rmtree(out / "conversions")  # a run an older version built
    stages = []
    result = asyncio.run(pipeline_runner.run_pipeline(entry, out, progress=lambda s, m: stages.append(s)))
    assert result["rebuilt"] is False and "convert" in stages and "scan" not in stages
    assert (out / "conversions" / "summary.json").is_file()


# ----------------------------------------------------------------------------- the routes

@pytest.fixture
def api(tmp_path, monkeypatch):
    pytest.importorskip("fastapi")
    import api as module
    monkeypatch.setattr(module, "DATA_DIR", tmp_path / "projects")
    monkeypatch.setattr(module, "JOBS", {})
    monkeypatch.setattr(module, "_slots", asyncio.Semaphore(2))
    return module


@pytest.fixture
def client(api):
    from fastapi.testclient import TestClient
    with TestClient(api.app) as c:
        yield c


def built(api, monkeypatch):
    all_ok(monkeypatch)
    out = api.DATA_DIR / SLUG / "pega-to-camunda" / "output"
    put(out / "xml" / "manifest.csv", "file\n")
    conversions.run_conversions(out)
    return out


def test_the_list_route_names_each_conversion(client, api, monkeypatch):
    built(api, monkeypatch)
    body = client.get(f"/v1/projects/{SLUG}/conversions").json()
    assert [c["id"] for c in body["conversions"]] == ["integrations", "dmn", "ui"]
    assert all(c["available"] and c["status"] == "ok" and c["files"] == 1 for c in body["conversions"])


def test_the_list_route_before_any_run_shows_nothing_available(client, api):
    body = client.get(f"/v1/projects/{SLUG}/conversions").json()
    assert not any(c["available"] for c in body["conversions"])


def test_the_result_route_returns_the_issues(client, api, monkeypatch):
    built(api, monkeypatch)
    body = client.get(f"/v1/projects/{SLUG}/conversions/dmn").json()
    assert body["status"] == "ok" and body["issues"][0]["kind"] == "k"


def test_the_download_route_zips_the_conversion(client, api, monkeypatch):
    built(api, monkeypatch)
    response = client.get(f"/v1/projects/{SLUG}/conversions/ui/download")
    assert response.status_code == 200 and response.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(io.BytesIO(response.content)) as z:
        assert f"{SLUG}-ui/result.txt" in z.namelist()


def test_unknown_kind_and_missing_results_are_404_and_bad_slugs_400(client, api, monkeypatch):
    assert client.get(f"/v1/projects/{SLUG}/conversions/nope").status_code == 404
    assert client.get(f"/v1/projects/{SLUG}/conversions/dmn").status_code == 404
    assert client.get(f"/v1/projects/{SLUG}/conversions/dmn/download").status_code == 404
    assert client.get("/v1/projects/UPPER/conversions").status_code == 400


def test_the_routes_need_no_key(client, api, monkeypatch):
    built(api, monkeypatch)
    for url in (f"/v1/projects/{SLUG}/conversions", f"/v1/projects/{SLUG}/conversions/dmn", f"/v1/projects/{SLUG}/conversions/dmn/download"):
        assert client.get(url).status_code == 200


def test_no_response_names_a_server_folder(client, api, monkeypatch, tmp_path):
    built(api, monkeypatch)
    for url in (f"/v1/projects/{SLUG}/conversions", f"/v1/projects/{SLUG}/conversions/dmn"):
        assert str(tmp_path).encode() not in client.get(url).content
