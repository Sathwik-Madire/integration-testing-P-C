"""The read routes the web app uses: project list, case design, data model, activities, connectors, migration projects and their
download, the served build, and the security rules around them."""
import asyncio
import importlib
import io
import json
import os
import subprocess
import time
import zipfile

import pytest

pytest.importorskip("fastapi", reason="needs the service environment: run these tests with the service .venv")
from fastapi.testclient import TestClient  # noqa: E402

import synth  # noqa: E402
from migration.targets.common import long_path  # noqa: E402

SLUG = "shop"


@pytest.fixture
def api(tmp_path, monkeypatch):
    import api as module
    monkeypatch.setattr(module, "DATA_DIR", tmp_path / "projects")
    monkeypatch.setattr(module, "JOBS", {})
    monkeypatch.setattr(module, "_slots", asyncio.Semaphore(2))
    module._design_cache.clear()
    return module


@pytest.fixture
def client(api):
    with TestClient(api.app) as c:
        yield c


def root_of(api, slug=SLUG):
    return api.DATA_DIR / slug / "pega-to-camunda"


def put(path, text):
    os.makedirs(long_path(path.parent), exist_ok=True)
    with open(long_path(path), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


SCREEN = {"kind": "view", "name": "Review", "status": None, "config": {"referenceList": "@P .Rows", "template": "SimpleTable", "odd": "x"},
          "fields": [{"property": ".Amount", "component": "Currency", "config": {"hidden": 1}}], "includes": []}
DESIGN = {
    "version": "1.0",
    "case_types": [
        {"case_type": "Order", "class": "A-Work-Order", "settings": {"a": "b"}, "alternate_stages": [], "stages": [
            {"name": "Start", "settings": {"x": "y"}, "optional_processes": [], "processes": [{"steps": [
                {"id": "S1", "type": "assignment", "shape": {"p": "q"}, "parameters": {"z": "1"}, "actions": [{"screen": SCREEN}],
                 "runs": {"name": "Act", "logic": [{"method": "Property-Set", "parameters": {"kept": "yes"}}]}}]}]}]},
        {"case_type": "Refund", "class": "A-Work-Refund", "stages": [], "alternate_stages": []},
    ],
    "data_model": [{"class": "A-Work-Order", "properties": [{"name": f"P{i:03}", "label": f"Label {i}"} for i in range(250)]},
                   {"class": "A-Data-Party", "properties": [{"name": "Name", "label": "Party name"}]}],
    "activities": [{"name": "Act", "class": "A-Work-Order", "steps": [{"method": "Java", "java": "<script>x</script>", "parameters": {"a": "b"}}]},
                   {"name": "Other", "class": "A-Data-Party", "steps": []}],
    "connectors": [{"name": "Rest", "class": "A-Int", "type": "rest", "settings": {"pyEndPointURL": "http://example.invalid"}}],
    "counts": {"case_types": 2, "screens": 1, "properties": 251},
    "version_reader": {"line": "24", "items": []},
}


def build(api, slug=SLUG, design=DESIGN):
    out = root_of(api, slug) / "output"
    put(out / "analysis" / "case_design.json", json.dumps(design))
    put(out / "graph" / "graph_results.json", "{}")
    put(out / "coverage_report.json", json.dumps({
        "ok": False, "expected_records": 3, "decoded_records": 2, "missing": [], "undecoded": [{}],
        "parse_errors": [{"source": "x", "error": "C:\\secret\\folder\\file"}]}))
    put(out / "projects" / "kogito" / "MIGRATION.md", "# Migration\n\n| A |\n|---|\n| 1 |\n")
    put(out / "projects" / "kogito" / "src" / "main" / "App.java", "class App {}\n")
    return out


READ_ROUTES = ["/v1/projects", f"/v1/projects/{SLUG}", f"/v1/projects/{SLUG}/design", f"/v1/projects/{SLUG}/design/cases/0",
               f"/v1/projects/{SLUG}/design/data-model", f"/v1/projects/{SLUG}/design/activities",
               f"/v1/projects/{SLUG}/design/activities/0", f"/v1/projects/{SLUG}/design/connectors",
               f"/v1/projects/{SLUG}/design/connectors/0", f"/v1/projects/{SLUG}/targets",
               f"/v1/projects/{SLUG}/targets/kogito/migration", f"/v1/projects/{SLUG}/targets/kogito/download"]


# ----------------------------------------------------------------------------- access

@pytest.mark.parametrize("url", READ_ROUTES)
def test_every_read_route_needs_no_key(client, api, url):
    build(api)
    ok = client.get(url)
    assert ok.status_code == 200, ok.text
    assert ok.headers["cache-control"] == "no-store" and ok.headers["x-content-type-options"] == "nosniff"


@pytest.mark.parametrize("url", READ_ROUTES[1:])
def test_read_routes_refuse_invalid_slugs(client, url):
    for slug in ("UPPER", "has space", "dot.dot", "a" * 49, "shop%0A"):
        assert client.get(url.replace(SLUG, slug, 1)).status_code == 400, slug


@pytest.mark.parametrize("url", READ_ROUTES)
def test_no_response_names_a_server_folder(client, api, tmp_path, url):
    build(api)
    put(root_of(api) / "input" / "export.zip", "x")
    body = client.get(url).content
    for form in (str(tmp_path), tmp_path.as_posix(), json.dumps(str(tmp_path))[1:-1], "secret"):
        assert form.encode() not in body


@pytest.mark.parametrize("url", ["/v1/projects/shop/design", "/v1/projects/shop/design/cases/0", "/v1/projects/shop/design/data-model",
                                 "/v1/projects/shop/design/activities", "/v1/projects/shop/targets/kogito/migration",
                                 "/v1/projects/shop/targets/kogito/download"])
def test_results_are_not_read_while_a_run_rewrites_them(client, api, url):
    build(api)
    api.JOBS[SLUG] = api.Job(state="running")
    assert client.get(url).status_code == 409


# ----------------------------------------------------------------------------- projects

def test_the_project_list_starts_empty_and_states_the_limits(client, api):
    body = client.get("/v1/projects").json()
    assert body["projects"] == [] and body["truncated"] is False
    assert body["limits"] == {"maxUploadBytes": api.MAX_ZIP_BYTES, "slugPattern": api.SLUG.pattern}


def test_the_project_list_holds_only_projects_of_this_service(client, api):
    build(api)
    (api.DATA_DIR / "not-ours").mkdir()
    (api.DATA_DIR / "Bad_Name" / "pega-to-camunda").mkdir(parents=True)
    put(api.DATA_DIR / "a-file", "x")
    (project,) = client.get("/v1/projects").json()["projects"]
    assert project["slug"] == SLUG and project["state"] == "done" and project["hasDesign"] and not project["hasInput"]


def test_the_project_list_is_bounded(client, api, monkeypatch):
    monkeypatch.setattr(api, "MAX_LISTED_PROJECTS", 2)
    for slug in ("a", "b", "c"):
        root_of(api, slug).mkdir(parents=True)
    body = client.get("/v1/projects").json()
    assert len(body["projects"]) == 2 and body["truncated"] is True


def test_a_newer_upload_marks_the_results_as_older(client, api):
    out = build(api)
    put(root_of(api) / "input" / "export.zip", "x")
    now = time.time()
    os.utime(out / "analysis" / "case_design.json", (now - 100, now - 100))
    assert client.get(f"/v1/projects/{SLUG}").json()["resultsStale"] is True
    assert client.get(f"/v1/projects/{SLUG}/design").json()["stale"] is True
    os.utime(out / "analysis" / "case_design.json", (now + 100, now + 100))
    assert client.get(f"/v1/projects/{SLUG}").json()["resultsStale"] is False


def test_an_unknown_project_is_described_as_not_existing(client):
    body = client.get("/v1/projects/nothing").json()
    assert body["exists"] is False and body["state"] == "idle" and body["hasInput"] is False


# ----------------------------------------------------------------------------- case design

def test_the_overview_lists_case_types_and_counts_without_their_content(client, api):
    build(api)
    body = client.get(f"/v1/projects/{SLUG}/design").json()
    assert [(c["index"], c["name"], c["stages"], c["steps"]) for c in body["cases"]] == [(0, "Order", 1, 1), (1, "Refund", 0, 0)]
    assert body["dataModel"] == {"classes": 2, "properties": 251} and body["activities"] == 2 and body["connectors"] == 1
    assert body["coverage"]["parseErrors"] == 1 and body["coverage"]["undecoded"] == 1 and body["coverage"]["ok"] is False
    assert body["versionReader"] == {"line": "24", "items": []}


def test_a_case_type_comes_without_raw_decoder_material_but_with_activity_parameters(client, api):
    build(api)
    case = client.get(f"/v1/projects/{SLUG}/design/cases/0").json()["case"]
    step = case["stages"][0]["processes"][0]["steps"][0]
    assert "settings" not in case and "settings" not in case["stages"][0] and "shape" not in step and "parameters" not in step
    assert step["runs"]["logic"][0]["parameters"] == {"kept": "yes"}
    screen = step["actions"][0]["screen"]
    assert screen["list"] == {"referenceList": "@P .Rows"} and "config" not in screen and "config" not in screen["fields"][0]


@pytest.mark.parametrize("index", ["2", "-1", "99999999999999999999"])
def test_a_case_type_that_does_not_exist_is_404(client, api, index):
    build(api)
    assert client.get(f"/v1/projects/{SLUG}/design/cases/{index}").status_code == 404


def test_an_export_without_case_types_is_served(client, api):
    build(api, design={"case_types": [], "data_model": []})
    body = client.get(f"/v1/projects/{SLUG}/design").json()
    assert body["cases"] == [] and body["activities"] == 0 and body["versionReader"] is None
    assert client.get(f"/v1/projects/{SLUG}/design/data-model").json()["rows"] == []


def test_the_data_model_is_paged_and_searched(client, api):
    build(api)
    url = f"/v1/projects/{SLUG}/design/data-model"
    first = client.get(url).json()
    assert first["total"] == 251 and first["matched"] == 251 and len(first["rows"]) == 100 and first["rows"][0]["name"] == "P000"
    last = client.get(url, params={"offset": 250, "limit": 500}).json()
    assert [r["class"] for r in last["rows"]] == ["A-Data-Party"]
    found = client.get(url, params={"q": "party NAME"}).json()
    assert found["matched"] == 1 and found["rows"][0]["name"] == "Name"
    assert client.get(url, params={"limit": 501}).status_code == 422
    assert client.get(url, params={"offset": -1}).status_code == 422
    assert client.get(url, params={"q": "x" * 201}).status_code == 422


def test_activities_and_connectors_are_listed_then_read_one_at_a_time(client, api):
    build(api)
    base = f"/v1/projects/{SLUG}/design"
    listed = client.get(f"{base}/activities", params={"q": "party"}).json()
    assert listed["total"] == 2 and listed["rows"] == [{"index": 1, "name": "Other", "class": "A-Data-Party", "steps": 0, "java": False}]
    assert client.get(f"{base}/activities/0").json()["item"]["steps"][0]["java"] == "<script>x</script>"
    assert client.get(f"{base}/connectors").json()["rows"] == [{"index": 0, "name": "Rest", "class": "A-Int", "type": "rest"}]
    assert client.get(f"{base}/connectors/0").json()["item"]["settings"]["pyEndPointURL"] == "http://example.invalid"
    assert client.get(f"{base}/connectors/1").status_code == 404


def test_missing_unreadable_and_oversized_results_are_told_apart(client, api, monkeypatch):
    url = f"/v1/projects/{SLUG}/design"
    assert client.get(url).status_code == 404
    out = build(api)
    monkeypatch.setattr(api, "MAX_VIEW_BYTES", 10)
    assert client.get(url).status_code == 413
    monkeypatch.setattr(api, "MAX_VIEW_BYTES", 10_000_000)
    for broken in ("{not json", "[]", "[" * 100000):
        put(out / "analysis" / "case_design.json", broken)
        assert client.get(url).status_code == 409, broken[:10]


def test_a_rebuilt_design_replaces_the_cached_one(client, api):
    build(api)
    first = client.get(f"/v1/projects/{SLUG}/design").json()
    build(api, design={"case_types": []})
    second = client.get(f"/v1/projects/{SLUG}/design").json()
    assert first["build"] != second["build"] and second["cases"] == [] and len(api._design_cache) == 1


# ----------------------------------------------------------------------------- migration projects

def test_the_targets_come_from_the_fixed_list(client, api):
    build(api)
    body = client.get(f"/v1/projects/{SLUG}/targets").json()
    assert [t["id"] for t in body["targets"]] == list(api.TARGETS)
    assert [t["id"] for t in body["targets"] if t["available"]] == ["kogito"] and body["running"] is False


def test_migration_md_is_served_as_markdown_text(client, api, monkeypatch):
    build(api)
    r = client.get(f"/v1/projects/{SLUG}/targets/kogito/migration")
    assert r.headers["content-type"].startswith("text/markdown") and r.text.startswith("# Migration") and "x-truncated" not in r.headers
    monkeypatch.setattr(api, "MAX_MARKDOWN_BYTES", 5)
    r = client.get(f"/v1/projects/{SLUG}/targets/kogito/migration")
    assert r.text == "# Mig" and r.headers["x-truncated"] == "true"


@pytest.mark.parametrize("target", ["unknown", "KOGITO", "..", "%2e%2e", "..%5C..%5Cinput", "kogito%00", "kogito%2F..%2F..", "C%3A"])
@pytest.mark.parametrize("what", ["migration", "download"])
def test_only_known_target_names_reach_the_disk(client, api, target, what):
    build(api)
    assert client.get(f"/v1/projects/{SLUG}/targets/{target}/{what}").status_code == 404


def test_a_target_that_was_not_generated_is_404(client, api):
    build(api)
    assert client.get(f"/v1/projects/{SLUG}/targets/java/download").status_code == 404


def unzip(response):
    assert response.status_code == 200, response.text
    return zipfile.ZipFile(io.BytesIO(response.content))


def test_the_download_is_the_generated_project_with_relative_names(client, api):
    build(api)
    r = client.get(f"/v1/projects/{SLUG}/targets/kogito/download")
    assert r.headers["content-type"] == "application/zip" and int(r.headers["content-length"]) == len(r.content)
    assert r.headers["content-disposition"] == 'attachment; filename="shop-kogito.zip"'
    archive = unzip(r)
    assert sorted(archive.namelist()) == ["shop-kogito/MIGRATION.md", "shop-kogito/src/main/App.java"]
    assert archive.read("shop-kogito/src/main/App.java") == b"class App {}\n" and archive.testzip() is None


def test_the_download_is_bounded_in_size_files_and_concurrency(client, api, monkeypatch):
    build(api)
    url = f"/v1/projects/{SLUG}/targets/kogito/download"
    monkeypatch.setattr(api, "MAX_DOWNLOAD_BYTES", 10)
    assert client.get(url).status_code == 413
    monkeypatch.setattr(api, "MAX_DOWNLOAD_BYTES", 10_000)
    monkeypatch.setattr(api, "MAX_DOWNLOAD_FILES", 1)
    assert client.get(url).status_code == 413
    monkeypatch.setattr(api, "MAX_DOWNLOAD_FILES", 10)
    busy = __import__("threading").BoundedSemaphore(1)
    busy.acquire()
    monkeypatch.setattr(api, "_downloads", busy)
    assert client.get(url).status_code == 429
    busy.release()
    assert client.get(url).status_code == 200 and client.get(url).status_code == 200  # the slot is given back


def link_folder(link, target):
    """A folder link: a junction on Windows (needs no privilege), a symbolic link elsewhere."""
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], check=True, capture_output=True)
    else:
        link.symlink_to(target, target_is_directory=True)


def test_the_download_never_follows_a_link(client, api, tmp_path):
    out = build(api)
    outside = tmp_path / "outside"
    put(outside / "private.txt", "not yours")
    link_folder(out / "projects" / "kogito" / "linked", outside)
    link_folder(out / "projects" / "kogito" / "up", root_of(api))
    names = unzip(client.get(f"/v1/projects/{SLUG}/targets/kogito/download")).namelist()
    assert sorted(names) == ["shop-kogito/MIGRATION.md", "shop-kogito/src/main/App.java"]
    try:
        (out / "projects" / "kogito" / "file-link").symlink_to(outside / "private.txt")
    except OSError:
        return  # creating a file link needs a privilege on this machine
    assert not any("file-link" in n for n in unzip(client.get(f"/v1/projects/{SLUG}/targets/kogito/download")).namelist())


def test_a_project_folder_that_is_a_link_to_elsewhere_is_not_served(client, api, tmp_path):
    out = build(api)
    outside = tmp_path / "outside"
    put(outside / "MIGRATION.md", "# private")
    link_folder(out / "projects" / "java", outside)
    assert client.get(f"/v1/projects/{SLUG}/targets/java/migration").status_code == 404
    assert client.get(f"/v1/projects/{SLUG}/targets/java/download").status_code == 404


def test_paths_longer_than_the_windows_limit_are_read(client, api):
    out = build(api)
    deep = out / "projects" / "kogito"
    for n in range(8):
        deep = deep / f"package_{n}_{'x' * 30}"
    put(deep / "Deep.java", "class Deep {}\n")
    assert len(str(deep / "Deep.java")) > 300
    archive = unzip(client.get(f"/v1/projects/{SLUG}/targets/kogito/download"))
    (name,) = [n for n in archive.namelist() if n.endswith("Deep.java")]
    assert archive.read(name) == b"class Deep {}\n" and "?" not in name and ":" not in name


# ----------------------------------------------------------------------------- a real run

def test_a_real_run_is_shown_and_downloaded_through_these_routes(client, api, tmp_path):
    folder = synth.export_folder(tmp_path / "ShopExport_1")
    data = synth.zip_folder(folder, tmp_path / "export.zip").read_bytes()
    assert client.post(f"/v1/projects/{SLUG}/upload", files={"file": ("e.zip", data)}).status_code == 200
    assert client.get("/v1/projects").json()["projects"][0]["hasInput"] is True
    assert client.post(f"/v1/projects/{SLUG}/runs").status_code == 202
    end = time.time() + 90
    while (state := client.get(f"/v1/projects/{SLUG}/status").json())["state"] in ("queued", "running") and time.time() < end:
        time.sleep(0.1)
    assert state["state"] == "done", state
    assert str(api.DATA_DIR) not in json.dumps(state)
    design = client.get(f"/v1/projects/{SLUG}/design").json()
    assert design["stale"] is False and design["coverage"] is not None and design["versionReader"] is not None
    for target in api.TARGETS:
        assert client.get(f"/v1/projects/{SLUG}/targets/{target}/migration").text.startswith("# Migration mapping")
        archive = unzip(client.get(f"/v1/projects/{SLUG}/targets/{target}/download"))
        assert f"{SLUG}-{target}/MIGRATION.md" in archive.namelist()
        assert all(str(tmp_path).encode() not in archive.read(n) for n in archive.namelist())


def test_progress_messages_hide_the_data_folder_even_when_its_name_has_spaces(api, monkeypatch, tmp_path):
    spaced = tmp_path / "My Data Folder"
    monkeypatch.setattr(api, "DATA_DIR", spaced)
    message = api.scrub(f"Output: {spaced / 'shop' / 'output'} and {spaced.as_posix()}/x done")
    assert message == "Output: <path> and <path> done" and "Folder" not in message


# ----------------------------------------------------------------------------- browsers on other sites

@pytest.mark.parametrize("route", ["upload", "runs", "cancel"])
def test_another_site_cannot_start_work_from_a_browser(client, api, route):
    url = f"/v1/projects/{SLUG}/{route}"
    files = {"file": ("a.zip", b"x")} if route == "upload" else None
    for site in ("cross-site", "same-site"):
        r = client.post(url, files=files, headers={"Sec-Fetch-Site": site, "Origin": "http://evil.invalid"})
        assert r.status_code == 403
    assert not api.DATA_DIR.exists()
    for headers in ({}, {"Sec-Fetch-Site": "same-origin"}, {"Sec-Fetch-Site": "none"}):
        assert client.post(url, files=files, headers=headers).status_code != 403


def test_no_cross_origin_access_unless_configured(client):
    r = client.get("/v1/projects", headers={"Origin": "http://other.invalid"})
    assert "access-control-allow-origin" not in r.headers
    preflight = client.options("/v1/projects", headers={"Origin": "http://other.invalid", "Access-Control-Request-Method": "GET"})
    assert preflight.status_code == 405 and "access-control-allow-origin" not in preflight.headers


def test_configured_origins_and_only_those_get_cross_origin_access(monkeypatch, tmp_path):
    import api as module
    monkeypatch.setenv("PEGA_CORS_ORIGINS", "http://app.invalid/, *")
    monkeypatch.setenv("PEGA_DATA_DIR", str(tmp_path / "data"))
    try:
        reloaded = importlib.reload(module)
        assert reloaded.CORS_ORIGINS == ("http://app.invalid",)
        with TestClient(reloaded.app) as c:
            allowed = c.get("/v1/projects", headers={"Origin": "http://app.invalid"})
            assert allowed.headers["access-control-allow-origin"] == "http://app.invalid"
            assert "access-control-allow-origin" not in c.get("/v1/projects", headers={"Origin": "http://evil.invalid"}).headers
            crossed = c.post("/v1/projects/shop/cancel", headers={"Origin": "http://app.invalid", "Sec-Fetch-Site": "cross-site"})
            assert crossed.status_code == 409  # allowed through to the route's own answer
    finally:
        monkeypatch.undo()
        importlib.reload(module)
