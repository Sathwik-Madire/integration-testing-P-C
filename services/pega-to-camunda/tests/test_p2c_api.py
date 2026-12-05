"""The HTTP API (FastAPI test client): validation, limits, auth key, the run lifecycle with real and fake workers, and the contract of what it serves."""
import io
import json
import re
import stat
import sys
import time
import zipfile
from pathlib import Path

import pytest

pytest.importorskip("fastapi", reason="needs the service environment: run these tests with services/pega-to-camunda/.venv")
from fastapi.testclient import TestClient  # noqa: E402

import synth
from conftest import REPO, SERVICE

sys.path.insert(0, str(REPO / ".claude" / "skills" / "orkest-core" / "scripts"))
import pega_graph  # noqa: E402
import ports  # noqa: E402

SLUG = "shop-orders"


@pytest.fixture
def api(tmp_path, monkeypatch):
    import api as module
    monkeypatch.setattr(module, "DATA_DIR", tmp_path / "projects")
    monkeypatch.setattr(module, "JOBS", {})
    monkeypatch.setattr(module, "_slots", __import__("asyncio").Semaphore(2))
    return module


@pytest.fixture
def client(api):
    with TestClient(api.app) as c:  # one event loop for the whole test, so background runs keep going between requests
        yield c


def good_zip(tmp_path) -> bytes:
    folder = synth.export_folder(tmp_path / "ShopExport_1")
    return synth.zip_folder(folder, tmp_path / "export.zip").read_bytes()


def upload(client, data: bytes, slug=SLUG, **kw):
    return client.post(f"/v1/projects/{slug}/upload", files={"file": ("export.zip", data, "application/zip")}, **kw)


def zip_with(entries: dict, *, symlink: str | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, data in entries.items():
            z.writestr(name, data)
        if symlink:
            info = zipfile.ZipInfo(symlink)
            info.create_system = 3
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            z.writestr(info, "target")
    return buf.getvalue()


def wait_for(client, slug, states, timeout=90):
    end = time.time() + timeout
    while time.time() < end:
        body = client.get(f"/v1/projects/{slug}/status").json()
        if body["state"] in states:
            return body
        time.sleep(0.05)
    raise AssertionError(f"state never reached {states}: {body}")


# ----------------------------------------------------------------------------- health, auth, slugs

def test_health_is_open_and_reports_the_job_limit(client, monkeypatch):
    r = client.get("/health")
    assert r.status_code == 200 and r.json()["ok"] is True and isinstance(r.json()["maxJobs"], int)


PROTECTED = [("post", "/v1/projects/{s}/upload"), ("post", "/v1/projects/{s}/runs"), ("get", "/v1/projects/{s}/status"),
             ("post", "/v1/projects/{s}/cancel"), ("get", "/v1/projects/{s}/report"), ("get", "/v1/projects/{s}/graph")]


@pytest.mark.parametrize("method,path", PROTECTED)
def test_every_project_route_answers_without_a_key(client, method, path):
    url = path.format(s=SLUG)
    kwargs = {"files": {"file": ("a.zip", b"x")}} if url.endswith("upload") else {}
    # no key is needed, so the answer is never an authentication error (what follows is the route's own answer)
    assert getattr(client, method)(url, **kwargs).status_code not in (401, 503)


@pytest.mark.parametrize("slug", ["UPPER", "-lead", "has space", "a" * 49, "under_score", "dot.dot", "é"])
def test_invalid_slugs_are_refused_everywhere_and_nothing_is_written(client, api, slug, tmp_path):
    assert client.get(f"/v1/projects/{slug}/status").status_code == 400
    assert client.post(f"/v1/projects/{slug}/runs").status_code == 400
    assert upload(client, b"x", slug=slug).status_code == 400
    assert not (tmp_path / "projects").exists()


@pytest.mark.parametrize("slug", ["a", "0", "a-b", "a" * 48])
def test_valid_slugs_are_accepted(client, slug):
    assert client.get(f"/v1/projects/{slug}/status").status_code == 200


def test_path_tricks_in_the_slug_cannot_leave_the_data_folder(client, tmp_path):
    for slug in ("..", "%2e%2e", "..%2f..%2fetc", "a%2fb", "a%5cb"):
        r = client.get(f"/v1/projects/{slug}/status")
        assert r.status_code in (400, 404), slug
    assert not (tmp_path / "etc").exists()


# ----------------------------------------------------------------------------- upload

def test_upload_stores_the_zip_and_reports_its_size(client, api, tmp_path):
    data = good_zip(tmp_path)
    r = upload(client, data)
    assert r.status_code == 200 and r.json() == {"slug": SLUG, "bytes": len(data)}
    assert (api.DATA_DIR / SLUG / "pega-to-camunda" / "input" / "export.zip").read_bytes() == data


def test_a_new_upload_replaces_the_old_input_and_resets_the_job(client, api, tmp_path):
    upload(client, good_zip(tmp_path))
    stale = api.DATA_DIR / SLUG / "pega-to-camunda" / "input" / "old.txt"
    stale.write_text("x")
    api.JOBS[SLUG] = api.Job(state="done")
    assert upload(client, good_zip(tmp_path)).status_code == 200
    assert not stale.exists() and SLUG not in api.JOBS


@pytest.mark.parametrize("payload", [b"", b"plainly not a zip", b"PK\x03\x04broken"])
def test_a_file_that_is_not_a_zip_is_refused_and_leaves_no_input(client, api, payload):
    r = upload(client, payload)
    assert r.status_code == 422 and "zip" in r.json()["detail"]
    assert not (api.DATA_DIR / SLUG / "pega-to-camunda" / "input").exists()


@pytest.mark.parametrize("name", ["../evil.txt", "a/../../evil.txt", "/abs/evil.txt", "C:/evil.txt", "..\\evil.txt"])
def test_a_zip_with_an_unsafe_path_is_refused(client, api, name):
    r = upload(client, zip_with({"ok.xml": "<a/>", name: "x"}))
    assert r.status_code == 422 and "unsafe path" in r.json()["detail"]
    assert not (api.DATA_DIR / SLUG / "pega-to-camunda" / "input").exists()


def test_a_zip_with_a_symbolic_link_is_refused(client, api):
    r = upload(client, zip_with({"ok.xml": "<a/>"}, symlink="link"))
    assert r.status_code == 422 and "symbolic link" in r.json()["detail"]


def test_a_zip_with_too_many_entries_is_refused(client, api, monkeypatch):
    monkeypatch.setattr(api, "MAX_ENTRIES", 3)
    assert upload(client, zip_with({f"f{i}.xml": "<a/>" for i in range(4)})).status_code == 422
    assert upload(client, zip_with({f"f{i}.xml": "<a/>" for i in range(3)})).status_code == 200


def test_a_zip_that_expands_too_large_is_refused_before_extraction(client, api, monkeypatch):
    monkeypatch.setattr(api, "MAX_UNZIPPED_BYTES", 1000)
    bomb = zip_with({"big.xml": "A" * 100000})  # tiny when compressed? stored: still checks the declared size
    r = upload(client, bomb)
    assert r.status_code == 422 and "too large" in r.json()["detail"]


def test_an_oversized_upload_is_cut_off_with_413_and_nothing_stays_on_disk(client, api, monkeypatch):
    monkeypatch.setattr(api, "MAX_ZIP_BYTES", 1024)
    r = upload(client, b"x" * 5000)
    assert r.status_code == 413 and not (api.DATA_DIR / SLUG / "pega-to-camunda" / "input").exists()
    monkeypatch.setattr(api, "MAX_ZIP_BYTES", 1024 * 1024)
    assert upload(client, zip_with({"a.xml": "<a/>"})).status_code == 200


def test_upload_without_a_file_field_is_a_validation_error(client):
    r = client.post(f"/v1/projects/{SLUG}/upload")
    assert r.status_code == 422


def test_upload_with_the_wrong_http_method_is_405(client):
    assert client.get(f"/v1/projects/{SLUG}/upload").status_code == 405
    assert client.delete(f"/v1/projects/{SLUG}/status").status_code == 405


def test_upload_is_refused_while_a_run_is_in_progress(client, api, tmp_path):
    api.JOBS[SLUG] = api.Job(state="running")
    r = upload(client, good_zip(tmp_path))
    assert r.status_code == 409 and "in progress" in r.json()["detail"]


# ----------------------------------------------------------------------------- run lifecycle, real worker

def test_a_full_run_builds_the_graph_and_the_api_serves_it_to_the_reader(client, api, tmp_path):
    upload(client, good_zip(tmp_path))
    r = client.post(f"/v1/projects/{SLUG}/runs")
    assert r.status_code == 202 and r.json() == {"slug": SLUG, "state": "queued"}
    body = wait_for(client, SLUG, {"done", "failed", "cancelled"})
    assert body["state"] == "done", body
    assert body["hasGraph"] is True and body["stage"] == "result"
    stages = [e["stage"] for e in body["log"]]
    assert stages[0] == "prepare" and stages[-1] == "result"

    graph = client.get(f"/v1/projects/{SLUG}/graph")
    assert graph.status_code == 200 and graph.headers["content-type"].startswith("application/json")
    doc = graph.json()
    assert doc["graph_type"] == "pega_application_graph" and doc["workflow_count"] == 1
    saved = tmp_path / "served.json"
    saved.write_bytes(graph.content)
    assert pega_graph.is_pega_graph(saved), "the served graph must satisfy the reader Studio's Camunda build uses"

    report = client.get(f"/v1/projects/{SLUG}/report")
    assert report.status_code == 200 and report.headers["content-type"].startswith("text/markdown")
    assert report.text.startswith("# Implementation report: Shop")


def test_the_output_stays_inside_the_projects_folder_and_no_env_is_written(client, api, tmp_path):
    upload(client, good_zip(tmp_path))
    client.post(f"/v1/projects/{SLUG}/runs")
    wait_for(client, SLUG, {"done", "failed"})
    root = api.DATA_DIR / SLUG / "pega-to-camunda"
    assert (root / "output" / "graph" / "graph_results.json").is_file()
    assert not (SERVICE / ".env").exists()


def test_status_without_a_job_is_idle_or_done_by_what_is_on_disk(client, api):
    assert client.get(f"/v1/projects/{SLUG}/status").json() == {"state": "idle", "hasGraph": False, "log": []}
    graph = api.DATA_DIR / SLUG / "pega-to-camunda" / "output" / "graph" / "graph_results.json"
    graph.parent.mkdir(parents=True)
    graph.write_text("{}")
    assert client.get(f"/v1/projects/{SLUG}/status").json() == {"state": "done", "hasGraph": True, "log": []}


def test_starting_a_run_needs_an_uploaded_export_and_refuses_a_second_start(client, api, tmp_path):
    r = client.post(f"/v1/projects/{SLUG}/runs")
    assert r.status_code == 409 and "upload" in r.json()["detail"]
    upload(client, good_zip(tmp_path))
    api.JOBS[SLUG] = api.Job(state="queued")
    assert client.post(f"/v1/projects/{SLUG}/runs").status_code == 409


def test_a_second_run_is_a_cache_hit_and_force_rebuilds(client, api, tmp_path):
    upload(client, good_zip(tmp_path))
    client.post(f"/v1/projects/{SLUG}/runs")
    wait_for(client, SLUG, {"done"})
    client.post(f"/v1/projects/{SLUG}/runs")
    again = wait_for(client, SLUG, {"done", "failed"})
    assert any("unchanged" in e["message"] for e in again["log"])
    client.post(f"/v1/projects/{SLUG}/runs?force=true")
    forced = wait_for(client, SLUG, {"done", "failed"})
    assert forced["state"] == "done" and not any("unchanged" in e["message"] for e in forced["log"])


def test_report_is_written_late_for_a_graph_that_predates_reports(client, api, tmp_path):
    upload(client, good_zip(tmp_path))
    client.post(f"/v1/projects/{SLUG}/runs")
    wait_for(client, SLUG, {"done"})
    (api.DATA_DIR / SLUG / "pega-to-camunda" / "output" / "implementation-report.md").unlink()
    assert client.get(f"/v1/projects/{SLUG}/report").status_code == 200


def test_graph_and_report_are_404_before_anything_was_built(client):
    assert client.get(f"/v1/projects/{SLUG}/graph").status_code == 404
    assert client.get(f"/v1/projects/{SLUG}/report").status_code == 404


def test_an_export_with_nothing_decodable_still_finishes_and_says_so(client, api, tmp_path):
    upload(client, zip_with({"Application.xml": synth.APPLICATION_XML}))
    client.post(f"/v1/projects/{SLUG}/runs")
    body = wait_for(client, SLUG, {"done", "failed"})
    assert body["state"] == "done" and body["hasGraph"] is True
    doc = client.get(f"/v1/projects/{SLUG}/graph").json()
    assert doc["workflow_count"] == 0 and doc["total_nodes"] == 0


def test_two_projects_do_not_share_state(client, api, tmp_path):
    upload(client, good_zip(tmp_path), slug="one")
    upload(client, good_zip(tmp_path), slug="two")
    client.post("/v1/projects/one/runs")
    wait_for(client, "one", {"done"})
    assert client.get("/v1/projects/two/status").json()["state"] == "idle"
    assert client.get("/v1/projects/two/graph").status_code == 404


# ----------------------------------------------------------------------------- run lifecycle, fake workers (failure paths)

def fake_worker(api, monkeypatch, tmp_path, body: str):
    folder = tmp_path / "fake"
    folder.mkdir(exist_ok=True)
    (folder / "worker.py").write_text(body, encoding="utf-8")
    monkeypatch.setattr(api, "HERE", folder)


def start(client, tmp_path, slug=SLUG):
    assert upload(client, zip_with({"a.xml": "<a/>"}), slug=slug).status_code == 200
    assert client.post(f"/v1/projects/{slug}/runs").status_code == 202


def test_a_worker_that_fails_marks_the_job_failed(client, api, monkeypatch, tmp_path):
    fake_worker(api, monkeypatch, tmp_path, 'import sys, json\nprint(json.dumps({"stage": "error", "message": "boom"}), flush=True)\nsys.exit(1)\n')
    start(client, tmp_path)
    body = wait_for(client, SLUG, {"done", "failed"})
    assert body["state"] == "failed" and body["message"] == "boom"


def test_a_worker_that_exits_zero_without_a_result_is_not_success(client, api, monkeypatch, tmp_path):
    fake_worker(api, monkeypatch, tmp_path, 'import json\nprint(json.dumps({"stage": "scan", "message": "x"}), flush=True)\n')
    start(client, tmp_path)
    assert wait_for(client, SLUG, {"done", "failed"})["state"] == "failed"


def test_a_worker_that_prints_a_result_but_exits_nonzero_is_not_success(client, api, monkeypatch, tmp_path):
    fake_worker(api, monkeypatch, tmp_path, 'import sys, json\nprint(json.dumps({"stage": "result", "message": "ok"}), flush=True)\nsys.exit(3)\n')
    start(client, tmp_path)
    assert wait_for(client, SLUG, {"done", "failed"})["state"] == "failed"


def test_progress_messages_never_carry_absolute_paths(client, api, monkeypatch, tmp_path):
    fake_worker(api, monkeypatch, tmp_path, 'import json\nfor m in ("opened C:\\\\Users\\\\bob\\\\data\\\\x.zip now", "see /home/bob/data/x.zip and /var/lib/y", "ratio ok"):\n'
                                           '    print(json.dumps({"stage": "scan", "message": m}), flush=True)\nprint(json.dumps({"stage": "result", "message": "ok"}), flush=True)\n')
    start(client, tmp_path)
    body = wait_for(client, SLUG, {"done", "failed"})
    messages = [e["message"] for e in body["log"]]
    assert messages[0] == "opened <path> now" and messages[1] == "see <path> and <path>" and messages[2] == "ratio ok"
    assert "bob" not in json.dumps(body)


def test_noise_on_the_workers_output_is_ignored(client, api, monkeypatch, tmp_path):
    """Parsers print plain text; a line that is valid JSON but not an object must not wedge the job."""
    fake_worker(api, monkeypatch, tmp_path, 'import json\nprint("[JAR PARSER] rules found: 3")\nprint("123")\nprint("[1, 2]")\nprint("null")\nprint("")\n'
                                           'print(json.dumps({"stage": "result", "message": "ok"}), flush=True)\n')
    start(client, tmp_path)
    body = wait_for(client, SLUG, {"done", "failed"}, timeout=30)
    assert body["state"] == "done", body


def test_a_run_that_cannot_start_the_worker_fails_instead_of_staying_running(client, api, monkeypatch, tmp_path):
    async def cannot_start(*_a, **_k):
        raise OSError("no such interpreter")
    monkeypatch.setattr(api.asyncio, "create_subprocess_exec", cannot_start)
    start(client, tmp_path)
    body = wait_for(client, SLUG, {"done", "failed"}, timeout=30)
    assert body["state"] == "failed"
    # and the project is not locked: a new upload is accepted
    assert upload(client, zip_with({"a.xml": "<a/>"})).status_code == 200


@pytest.mark.filterwarnings("ignore::pytest.PytestUnraisableExceptionWarning")  # Windows: the killed worker's pipe transport is collected after the loop closed
def test_a_run_past_the_time_limit_is_killed_and_failed(client, api, monkeypatch, tmp_path):
    monkeypatch.setattr(api, "TIMEOUT_S", 1)
    fake_worker(api, monkeypatch, tmp_path, "import time\ntime.sleep(60)\n")
    start(client, tmp_path)
    body = wait_for(client, SLUG, {"failed", "done"}, timeout=30)
    assert body["state"] == "failed" and "timed out after 1s" in body["message"]


@pytest.mark.filterwarnings("ignore::pytest.PytestUnraisableExceptionWarning")  # Windows: the killed worker's pipe transport is collected after the loop closed
def test_a_run_can_be_cancelled_and_cancelling_twice_is_a_conflict(client, api, monkeypatch, tmp_path):
    fake_worker(api, monkeypatch, tmp_path, "import time\ntime.sleep(60)\n")
    start(client, tmp_path)
    wait_for(client, SLUG, {"running"})
    r = client.post(f"/v1/projects/{SLUG}/cancel")
    assert r.status_code == 200 and r.json() == {"state": "cancelled"}
    assert wait_for(client, SLUG, {"cancelled"}, timeout=30)["state"] == "cancelled"
    proc = api.JOBS[SLUG].proc
    end = time.time() + 15
    while proc.returncode is None and time.time() < end:  # the killed worker is really gone before the loop closes
        time.sleep(0.05)
    assert proc.returncode is not None
    assert client.post(f"/v1/projects/{SLUG}/cancel").status_code == 409


def test_cancel_with_nothing_running_is_a_conflict(client):
    r = client.post(f"/v1/projects/{SLUG}/cancel")
    assert r.status_code == 409 and r.json()["detail"] == "nothing to cancel"


def test_the_log_keeps_the_last_200_lines_and_status_returns_the_last_50(client, api, monkeypatch, tmp_path):
    fake_worker(api, monkeypatch, tmp_path, 'import json\nfor i in range(500):\n    print(json.dumps({"stage": "scan", "message": f"step {i}"}))\n'
                                           'print(json.dumps({"stage": "result", "message": "ok"}), flush=True)\n')
    start(client, tmp_path)
    body = wait_for(client, SLUG, {"done", "failed"}, timeout=30)
    assert len(body["log"]) == 50 and body["log"][-1]["stage"] == "result" and body["log"][0]["message"] == "step 451"
    assert len(api.JOBS[SLUG].log) == 200


def test_at_most_max_jobs_run_at_once_and_the_rest_wait_their_turn(client, api, monkeypatch, tmp_path):
    import asyncio
    monkeypatch.setattr(api, "_slots", asyncio.Semaphore(1))
    gate = tmp_path / "go"
    fake_worker(api, monkeypatch, tmp_path, f'import json, os, time\nwhile not os.path.exists({str(gate)!r}):\n    time.sleep(0.05)\n'
                                           'print(json.dumps({"stage": "result", "message": "ok"}), flush=True)\n')
    start(client, tmp_path, "one")
    start(client, tmp_path, "two")
    wait_for(client, "one", {"running"})
    time.sleep(0.5)
    assert {client.get(f"/v1/projects/{s}/status").json()["state"] for s in ("one", "two")} == {"running", "queued"}
    gate.write_text("go")
    assert wait_for(client, "one", {"done"})["state"] == "done" and wait_for(client, "two", {"done"})["state"] == "done"


def test_a_failed_run_can_be_started_again(client, api, monkeypatch, tmp_path):
    fake_worker(api, monkeypatch, tmp_path, "import sys\nsys.exit(1)\n")
    start(client, tmp_path)
    wait_for(client, SLUG, {"failed"})
    assert client.post(f"/v1/projects/{SLUG}/runs").status_code == 202


# ----------------------------------------------------------------------------- settings: ports, URLs, no network

def test_the_service_port_comes_from_the_shared_ports_file_not_from_the_code(monkeypatch):
    monkeypatch.delenv("PEGA_SERVICE_PORT", raising=False)
    configured = json.loads((REPO / "configuration" / "ports.json").read_text(encoding="utf-8"))["pegaService"]
    assert ports.port("pegaService") == configured and 1 <= configured <= 65535
    assert ports.local_url("pegaService", "/health") == f"http://localhost:{configured}/health"


def test_the_start_script_reads_the_same_port_setting():
    script = (REPO / "apps" / "studio" / "scripts" / "pega-serve.cjs").read_text(encoding="utf-8")
    assert "PEGA_SERVICE_PORT" in script and "ports.json" in script and "pegaService" in script


def test_no_service_source_hard_codes_a_port_or_a_local_address():
    pattern = re.compile(r"(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}|[Pp][Oo][Rr][Tt]\s*=\s*\d{4}")
    offenders = []
    for path in SERVICE.rglob("*.py"):
        if ".venv" in path.parts or "tests" in path.parts or "targets" in path.parts:
            continue  # migration/targets holds the text of generated projects, whose READMEs and settings name their own local ports
        for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if pattern.search(line):
                offenders.append(f"{path.relative_to(SERVICE)}:{n}")
    assert offenders == []


def test_the_api_defaults_are_sane_and_the_data_folder_is_the_repositorys_projects_folder(monkeypatch):
    import importlib
    import api as module
    assert module.MAX_JOBS >= 1 and module.TIMEOUT_S > 0 and module.MAX_ZIP_BYTES > 0 and module.MAX_UNZIPPED_BYTES >= module.MAX_ZIP_BYTES
    assert module.DATA_DIR == (SERVICE.parent.parent / "projects").resolve()
    monkeypatch.setenv("PEGA_DATA_DIR", str(SERVICE / "elsewhere"))
    monkeypatch.setenv("PEGA_MAX_JOBS", "5")
    reloaded = importlib.reload(module)
    try:
        assert reloaded.DATA_DIR == (SERVICE / "elsewhere").resolve() and reloaded.MAX_JOBS == 5
    finally:
        monkeypatch.undo()
        importlib.reload(module)


def test_a_full_run_through_the_api_contacts_no_external_host(client, api, tmp_path, no_external_network):
    upload(client, good_zip(tmp_path))
    client.post(f"/v1/projects/{SLUG}/runs")
    wait_for(client, SLUG, {"done", "failed"})
    assert no_external_network == []


def test_the_service_has_no_model_or_network_client_in_its_source():
    """No external model API or HTTP client is used anywhere in the service: the pipeline is deterministic and local."""
    forbidden = re.compile(r"^\s*(?:import|from)\s+(requests|httpx|aiohttp|urllib3|openai|anthropic|google\.generativeai|boto3|socket|http\.client|urllib\.request)\b", re.M)
    offenders = []
    for path in SERVICE.rglob("*.py"):
        if ".venv" in path.parts or "tests" in path.parts:
            continue
        found = forbidden.findall(path.read_text(encoding="utf-8"))
        if found:
            offenders.append((str(path.relative_to(SERVICE)), found))
    assert offenders == []


def test_checks_are_computed_now_so_a_document_added_after_the_analysis_counts(client, api, tmp_path):
    assert client.get(f"/v1/projects/{SLUG}/checks").status_code == 404
    upload(client, good_zip(tmp_path))
    client.post(f"/v1/projects/{SLUG}/runs")
    wait_for(client, SLUG, {"done"})
    first = client.get(f"/v1/projects/{SLUG}/checks").json()
    assert first["sources"]["state"] == "no_document" and first["records"]["read"] is not None
    docs = api.DATA_DIR / SLUG / "pega-to-camunda" / "context" / "docs"
    docs.mkdir(parents=True)
    (docs / "overview.md").write_text("Stage: Some Stage in Shop\n", encoding="utf-8")
    assert client.get(f"/v1/projects/{SLUG}/checks").json()["sources"]["documents"] == ["overview.md"]
    assert (api.DATA_DIR / SLUG / "pega-to-camunda" / "output" / "export-checks.json").is_file()


def test_the_coverage_file_exists_when_the_report_is_built_and_the_report_reads_it(client, api, tmp_path):
    upload(client, good_zip(tmp_path))
    client.post(f"/v1/projects/{SLUG}/runs")
    wait_for(client, SLUG, {"done"})
    out = api.DATA_DIR / SLUG / "pega-to-camunda" / "output"
    assert (out / "coverage_report.json").is_file()
    text = client.get(f"/v1/projects/{SLUG}/report").text
    assert "## Checks on your export" in text and " records read." in text and "has not been run" not in text
