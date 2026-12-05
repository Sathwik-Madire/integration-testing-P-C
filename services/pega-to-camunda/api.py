"""Pega to Camunda service (FastAPI). Run: npm run pega:serve (in apps/studio; the port is PEGA_SERVICE_PORT or configuration/ports.json)

One project = one Studio slug. Data lives in <PEGA_DATA_DIR, default the repository's projects folder>/<slug>/pega-to-camunda/ (input/, output/).
Each build runs in its own worker process (worker.py) so a run can be cancelled,
time-limited and cannot take the API down. At most PEGA_MAX_JOBS run at once.
The /v1 routes take no key. The service is for local use: run it on 127.0.0.1 only and never expose its port. Only the host names 127.0.0.1, localhost and [::1]
(plus PEGA_ALLOWED_HOSTS) are answered, so a web page cannot reach it through a rebound name. Accepted risk: any process on this computer can call it.

The read-only routes in the second half of this file (project list, case design, data model, migration projects) are for a separate web
app. This service serves no pages. Cross-origin browser access is off unless PEGA_CORS_ORIGINS lists the exact origins.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import threading
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

from fastapi import Depends, FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, StreamingResponse

from conversions import KINDS as CONVERSION_KINDS, SUMMARY as CONVERSIONS_SUMMARY, TITLES as CONVERSION_TITLES
from export_checks import CHECKS_NAME, checks_for_output
from migration.builtins import TARGETS, TITLES
from migration.targets.common import long_path
from report import write_report

HERE = Path(__file__).resolve().parent
# Studio's own projects folder: the graph of project <slug> lands in projects/<slug>/pega-to-camunda/output/.
DATA_DIR = Path(os.environ.get("PEGA_DATA_DIR") or HERE.parent.parent / "projects").resolve()
MAX_JOBS = int(os.environ.get("PEGA_MAX_JOBS", "2"))
TIMEOUT_S = int(os.environ.get("PEGA_JOB_TIMEOUT_SECONDS", "900"))
MAX_ZIP_BYTES = int(os.environ.get("PEGA_MAX_ZIP_MB", "200")) * 1024 * 1024
MAX_UNZIPPED_BYTES = int(os.environ.get("PEGA_MAX_UNZIPPED_MB", "1500")) * 1024 * 1024
MAX_ENTRIES = 20000
PATH_LIKE = re.compile(r"[A-Za-z]:[\\/][^\s]*|/[^\s/]+/[^\s]*")  # absolute paths never leave the service
SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")  # same rule as Studio's project slug

# Bounds of the web app's read routes.
MAX_VIEW_BYTES = int(os.environ.get("PEGA_MAX_VIEW_MB", "100")) * 1024 * 1024  # a result file parsed to be shown
MAX_DOWNLOAD_BYTES = int(os.environ.get("PEGA_MAX_DOWNLOAD_MB", "200")) * 1024 * 1024  # a migrated project before compression
MAX_DOWNLOAD_FILES = MAX_ENTRIES
MAX_MARKDOWN_BYTES = 5 * 1024 * 1024
MAX_LISTED_PROJECTS = 500
# Exact origins only: a wildcard would let any web page use the service from a visitor's browser.
CORS_ORIGINS = tuple(o for o in (part.strip().rstrip("/") for part in os.environ.get("PEGA_CORS_ORIGINS", "").split(",")) if o and o != "*")

app = FastAPI(title="Orkest Pega to Camunda", version="0.1.0")
# The service has no key, so only this computer may name it: a web page that points its own address at 127.0.0.1 (DNS rebinding) sends a different Host and is refused.
# PEGA_ALLOWED_HOSTS adds host names (comma separated) for a setup that reaches it by another local name.
ALLOWED_HOSTS = ["127.0.0.1", "localhost", "[::1]", "::1", "testserver", *(h.strip() for h in os.environ.get("PEGA_ALLOWED_HOSTS", "").split(",") if h.strip() and h.strip() != "*")]
app.add_middleware(TrustedHostMiddleware, allowed_hosts=ALLOWED_HOSTS)
if CORS_ORIGINS:
    app.add_middleware(CORSMiddleware, allow_origins=list(CORS_ORIGINS), allow_methods=["GET", "POST"],
                       allow_headers=["Content-Type"], expose_headers=["Content-Disposition", "X-Truncated"])
_slots = asyncio.Semaphore(MAX_JOBS)
_downloads = threading.BoundedSemaphore(max(MAX_JOBS, 1))


@dataclass
class Job:
    state: str = "idle"  # idle | queued | running | done | failed | cancelled
    stage: str = ""
    message: str = ""
    log: list[dict] = field(default_factory=list)
    proc: asyncio.subprocess.Process | None = None
    task: asyncio.Task | None = None


JOBS: dict[str, Job] = {}


def refuse_cross_site(request: Request) -> None:
    """A browser says where a request comes from; another site must not start work here (servers and scripts send no such header)."""
    if request.headers.get("sec-fetch-site") in ("cross-site", "same-site") and request.headers.get("origin") not in CORS_ORIGINS:
        raise HTTPException(403, "cross-site request refused")


WRITES = [Depends(refuse_cross_site)]


def scrub(text: str) -> str:
    """``text`` without server paths: the service's own folders first (their names may hold spaces), then anything shaped like a path."""
    for root in (DATA_DIR, HERE):
        for form in {str(root), root.as_posix()}:
            if len(form) > 3:
                text = re.sub(re.escape(form) + r"[^\s]*", "<path>", text, flags=re.IGNORECASE if os.name == "nt" else 0)
    return PATH_LIKE.sub("<path>", text)


def project_dir(slug: str) -> Path:
    if not SLUG.fullmatch(slug):
        raise HTTPException(400, "invalid project slug")
    return DATA_DIR / slug / "pega-to-camunda"


def check_zip(path: Path) -> None:
    """Refuse unsafe archives before anything extracts them."""
    try:
        with zipfile.ZipFile(path) as z:
            infos = z.infolist()
            if len(infos) > MAX_ENTRIES:
                raise HTTPException(422, "zip has too many entries")
            total = 0
            for i in infos:
                n = i.filename.replace("\\", "/")
                if n.startswith("/") or ".." in n.split("/") or re.match(r"^[A-Za-z]:", n):
                    raise HTTPException(422, f"unsafe path in zip: {i.filename}")
                if (i.external_attr >> 16) & 0o170000 == 0o120000:
                    raise HTTPException(422, f"symbolic link in zip: {i.filename}")
                total += i.file_size
                if total > MAX_UNZIPPED_BYTES:
                    raise HTTPException(422, "zip expands too large")
    except zipfile.BadZipFile:
        raise HTTPException(422, "not a valid zip file") from None


@app.get("/health")
def health() -> dict:
    return {"ok": True, "maxJobs": MAX_JOBS}


@app.post("/v1/projects/{slug}/upload", dependencies=WRITES)
async def upload(slug: str, file: UploadFile = File(...)) -> dict:
    root = project_dir(slug)
    if JOBS.get(slug) and JOBS[slug].state in ("queued", "running"):
        raise HTTPException(409, "a run is in progress")
    inp = root / "input"
    if inp.exists():
        shutil.rmtree(inp)
    inp.mkdir(parents=True)
    dest = inp / "export.zip"
    size = 0
    with dest.open("wb") as out:
        while chunk := await file.read(1024 * 1024):
            size += len(chunk)
            if size > MAX_ZIP_BYTES:
                out.close()
                shutil.rmtree(inp, ignore_errors=True)
                raise HTTPException(413, "zip too large")
            out.write(chunk)
    try:
        check_zip(dest)
    except HTTPException:
        shutil.rmtree(inp, ignore_errors=True)
        raise
    JOBS.pop(slug, None)
    return {"slug": slug, "bytes": size}


async def _run(slug: str, job: Job, force: bool) -> None:
    root = project_dir(slug)
    async with _slots:
        job.state, job.stage, job.message = "running", "prepare", ""
        try:
            proc = await asyncio.create_subprocess_exec(
                sys.executable, "-I", str(HERE / "worker.py"),
                "--source", str(root / "input" / "export.zip"),
                "--out", str(root / "output"),
                *(["--force"] if force else []),
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                cwd=str(HERE),
            )
        except OSError as exc:  # the worker could not be started: fail the job, never leave it "running" (it would lock the project)
            job.state, job.message = "failed", f"could not start the worker: {type(exc).__name__}"
            return
        job.proc = proc

        async def pump() -> None:
            assert proc.stdout
            async for raw in proc.stdout:
                try:
                    ev = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(ev, dict):
                    continue  # a bare number, list or null printed by a parser is noise, not a progress event
                job.stage, job.message = ev.get("stage", ""), scrub(str(ev.get("message", "")))
                job.log.append({"stage": job.stage, "message": job.message})
                del job.log[:-200]

        try:
            await asyncio.wait_for(asyncio.gather(pump(), proc.wait()), TIMEOUT_S)
            ok = proc.returncode == 0 and job.stage == "result"
            job.state = "done" if ok else "failed"
        except asyncio.TimeoutError:
            proc.kill()
            job.state, job.message = "failed", f"timed out after {TIMEOUT_S}s"
        except asyncio.CancelledError:
            proc.kill()
            job.state, job.message = "cancelled", "cancelled"
            raise
        except Exception as exc:  # anything unexpected while reading the worker's output ends the job as failed, not stuck
            proc.kill()
            job.state, job.message = "failed", f"the run stopped unexpectedly: {type(exc).__name__}"
        finally:
            await proc.wait()


@app.post("/v1/projects/{slug}/runs", status_code=202, dependencies=WRITES)
async def start_run(slug: str, force: bool = False) -> dict:
    root = project_dir(slug)
    if not (root / "input" / "export.zip").is_file():
        raise HTTPException(409, "upload a Pega export first")
    if JOBS.get(slug) and JOBS[slug].state in ("queued", "running"):
        raise HTTPException(409, "a run is already in progress")
    job = Job(state="queued")
    JOBS[slug] = job
    job.task = asyncio.create_task(_run(slug, job, force))
    return {"slug": slug, "state": job.state}


@app.get("/v1/projects/{slug}/status")
def status(slug: str) -> dict:
    root = project_dir(slug)
    job = JOBS.get(slug)
    has_graph = (root / "output" / "graph" / "graph_results.json").is_file()
    if job is None:
        return {"state": "done" if has_graph else "idle", "hasGraph": has_graph, "log": []}
    return {"state": job.state, "stage": job.stage, "message": job.message,
            "hasGraph": has_graph, "log": job.log[-50:]}


@app.post("/v1/projects/{slug}/cancel", dependencies=WRITES)
async def cancel(slug: str) -> dict:
    job = JOBS.get(slug)
    if not job or job.state not in ("queued", "running") or not job.task:
        raise HTTPException(409, "nothing to cancel")
    job.task.cancel()
    return {"state": "cancelled"}


@app.get("/v1/projects/{slug}/report")
def report(slug: str) -> FileResponse:
    out = project_dir(slug) / "output"
    f = out / "implementation-report.md"
    if (out / "graph" / "graph_results.json").is_file():
        write_report(out)  # rebuilt each time: documents added after the analysis are compared too
    if not f.is_file():
        raise HTTPException(404, "no report yet")
    return FileResponse(f, media_type="text/markdown")


@app.get("/v1/projects/{slug}/checks")
def checks(slug: str) -> dict:
    """The checks on the export, computed now (so documents added after the analysis count) and kept beside the graph for the planning interview."""
    out = project_dir(slug) / "output"
    result = checks_for_output(out)
    if result is None:
        raise HTTPException(404, "no graph yet")
    (out / CHECKS_NAME).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return result


@app.get("/v1/projects/{slug}/graph")
def graph(slug: str) -> FileResponse:
    f = project_dir(slug) / "output" / "graph" / "graph_results.json"
    if not f.is_file():
        raise HTTPException(404, "no graph yet")
    return FileResponse(f, media_type="application/json")


# ----------------------------------------------------------------------------- read routes for the web app
# Everything below only reads what a run wrote. Paths are built from a validated slug and fixed names, checked to stay inside the
# project after links are resolved, opened in their long form (Windows), and never returned to the caller.

NO_STORE = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
DESIGN_FILE = "output/analysis/case_design.json"
COVERAGE_FILE = "output/coverage_report.json"
# Raw decoder material the screens do not need; it is most of the size of a case design.
HIDDEN_DESIGN_KEYS = frozenset({"settings", "config", "shape", "evidence", "parameters", "router_parameters"})
LIST_KEYS = ("heading", "propertyLabel", "referenceList", "mode", "displayAs", "selectionMode", "renderMode", "multiRecordDisplayAs")
_design_cache: dict[tuple, dict] = {}  # at most one parsed case design
_design_lock = threading.Lock()


def _inside(root: Path, path: str | Path) -> str | None:
    """``path`` in its long form when it really lies inside ``root`` once links are resolved, else None."""
    full = long_path(path)
    try:
        base = os.path.normcase(os.path.realpath(long_path(root)))
        real = os.path.normcase(os.path.realpath(full))
    except (OSError, ValueError):
        return None
    return full if real == base or real.startswith(base.rstrip(os.sep) + os.sep) else None


def _result_file(root: Path, relative: str) -> tuple[str, os.stat_result] | None:
    """A regular file below ``root`` and its facts, or None."""
    path = _inside(root, root / relative)
    if path is None:
        return None
    try:
        info = os.stat(path)
    except OSError:
        return None
    return (path, info) if stat.S_ISREG(info.st_mode) else None


def _running(slug: str) -> bool:
    job = JOBS.get(slug)
    return bool(job and job.state in ("queued", "running"))


def _refuse_while_running(slug: str) -> None:
    if _running(slug):  # the run rewrites these files, and on Windows an open file would make it fail
        raise HTTPException(409, "a run is in progress; the results can be read when it ends")


def _read_json(found: tuple[str, os.stat_result]) -> object:
    path, info = found
    if info.st_size > MAX_VIEW_BYTES:
        raise HTTPException(413, "this result is too large to show here (PEGA_MAX_VIEW_MB)")
    try:
        with open(path, "rb") as handle:
            return json.loads(handle.read(MAX_VIEW_BYTES + 1))
    except (OSError, ValueError, RecursionError):
        raise HTTPException(409, "the result file cannot be read; run the project again") from None


def _dicts(value: object) -> list[dict]:
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def _summary(slug: str) -> dict:
    root = project_dir(slug)
    job = JOBS.get(slug)
    source = _result_file(root, "input/export.zip")
    graph_file = _result_file(root, "output/graph/graph_results.json")
    design = _result_file(root, DESIGN_FILE)
    built = design or graph_file
    times = [f[1].st_mtime for f in (source, graph_file, design) if f]
    return {"slug": slug, "exists": os.path.isdir(long_path(root)),
            "state": job.state if job else ("done" if graph_file else "idle"),
            "hasInput": bool(source), "inputBytes": source[1].st_size if source else None,
            "hasGraph": bool(graph_file), "hasDesign": bool(design),
            "resultsStale": bool(source and built and source[1].st_mtime > built[1].st_mtime),
            "updatedAt": max(times) if times else None}


@app.get("/v1/projects")
def list_projects() -> JSONResponse:
    """The projects in the data folder, newest first, and the limits an upload has to meet."""
    found: list[tuple[float, str]] = []
    try:
        with os.scandir(long_path(DATA_DIR)) as entries:
            for entry in entries:
                if not SLUG.fullmatch(entry.name):
                    continue
                try:
                    info = os.stat(os.path.join(entry.path, "pega-to-camunda"))
                except OSError:
                    continue
                if stat.S_ISDIR(info.st_mode):
                    found.append((info.st_mtime, entry.name))
    except FileNotFoundError:
        pass  # nothing was uploaded yet
    found.sort(reverse=True)
    projects = [_summary(name) for _time, name in found[:MAX_LISTED_PROJECTS]]
    projects.sort(key=lambda p: (-(p["updatedAt"] or 0), p["slug"]))
    return JSONResponse({"projects": projects, "truncated": len(found) > MAX_LISTED_PROJECTS,
                         "limits": {"maxUploadBytes": MAX_ZIP_BYTES, "slugPattern": SLUG.pattern}}, headers=NO_STORE)


@app.get("/v1/projects/{slug}")
def project_summary(slug: str) -> JSONResponse:
    return JSONResponse(_summary(slug), headers=NO_STORE)


def _load_design(slug: str) -> tuple[dict, str]:
    """The case design of the last run and an id that changes when it is rebuilt."""
    root = project_dir(slug)
    _refuse_while_running(slug)
    found = _result_file(root, DESIGN_FILE)
    if found is None:
        raise HTTPException(404, "no case design yet: run the project (rebuild it if it ran before)")
    key = (found[0], found[1].st_mtime_ns, found[1].st_size)
    build = f"{found[1].st_mtime_ns:x}-{found[1].st_size:x}"
    with _design_lock:  # one parse at a time, so concurrent requests cannot multiply the memory used
        design = _design_cache.get(key)
        if design is None:
            _design_cache.clear()
            design = _read_json(found)
            if not isinstance(design, dict) or not isinstance(design.get("case_types"), list):
                raise HTTPException(409, "the result file cannot be read; run the project again")
            _design_cache[key] = design
    return design, build


def _coverage(slug: str) -> dict | None:
    """The counts of the coverage check (never its messages, which can name server folders)."""
    found = _result_file(project_dir(slug), COVERAGE_FILE)
    if found is None:
        return None
    try:
        data = _read_json(found)
    except HTTPException:
        return None
    if not isinstance(data, dict):
        return None

    def number(key: str) -> int | None:
        return data[key] if isinstance(data.get(key), int) else None

    def length(key: str) -> int | None:
        return len(data[key]) if isinstance(data.get(key), list) else None

    return {"ok": data.get("ok") is True, "expected": number("expected_records"), "declared": number("manifest_declared_records"),
            "catalogued": number("catalogued_records"), "decoded": number("decoded_records"), "missing": length("missing"),
            "undecoded": length("undecoded"), "parseErrors": length("parse_errors"),
            "schemaDeclared": number("schema_objects_declared"), "schemaFound": number("schema_objects_found")}


@app.get("/v1/projects/{slug}/design")
def design_overview(slug: str) -> JSONResponse:
    """What the case design holds: the case types (without their content), what the reader could not take, and the coverage counts."""
    design, build = _load_design(slug)
    cases = []
    for index, case in enumerate(_dicts(design.get("case_types"))):
        stages, alternates = _dicts(case.get("stages")), _dicts(case.get("alternate_stages"))
        processes = [p for s in stages + alternates for p in _dicts(s.get("processes")) + _dicts(s.get("optional_processes"))]
        cases.append({"index": index, "name": case.get("case_type"), "class": case.get("class"), "description": case.get("description"),
                      "stages": len(stages), "alternateStages": len(alternates), "processes": len(processes),
                      "steps": sum(len(_dicts(p.get("steps"))) for p in processes)})
    data_model = _dicts(design.get("data_model"))
    reader = design.get("version_reader")
    return JSONResponse({"build": build, "version": design.get("version"), "stale": _summary(slug)["resultsStale"], "cases": cases,
                         "counts": design.get("counts"),
                         "dataModel": {"classes": len(data_model), "properties": sum(len(_dicts(c.get("properties"))) for c in data_model)},
                         "activities": len(_dicts(design.get("activities"))), "connectors": len(_dicts(design.get("connectors"))),
                         "versionReader": reader if isinstance(reader, dict) else None, "coverage": _coverage(slug)}, headers=NO_STORE)


def _slim(value: object) -> object:
    """A case design node without the raw decoder material; a list screen keeps what describes its list."""
    if isinstance(value, list):
        return [_slim(v) for v in value]
    if not isinstance(value, dict):
        return value
    # "logic" is an activity's steps, whose own "parameters" are what a developer needs: kept as they are.
    out = {k: v if k == "logic" else _slim(v) for k, v in value.items() if k not in HIDDEN_DESIGN_KEYS}
    config = value.get("config")
    if "fields" in value and isinstance(config, dict) and config.get("referenceList"):
        out["list"] = {k: config[k] for k in LIST_KEYS if isinstance(config.get(k), str)}
    return out


@app.get("/v1/projects/{slug}/design/cases/{index}")
def design_case(slug: str, index: int) -> JSONResponse:
    """One case type with its stages, processes, steps, screens, statuses and service levels."""
    design, build = _load_design(slug)
    cases = _dicts(design.get("case_types"))
    if not 0 <= index < len(cases):
        raise HTTPException(404, "no such case type")
    return JSONResponse({"build": build, "case": _slim(cases[index])}, headers=NO_STORE)


@app.get("/v1/projects/{slug}/design/data-model")
def design_data_model(slug: str, q: str = Query("", max_length=200), offset: int = Query(0, ge=0),
                      limit: int = Query(100, ge=1, le=500)) -> JSONResponse:
    """The data properties of the export, a page at a time; ``q`` matches the class, the name or the label."""
    design, build = _load_design(slug)
    wanted = q.strip().lower()
    total = matched = 0
    rows: list[dict] = []
    for group in _dicts(design.get("data_model")):
        for prop in _dicts(group.get("properties")):
            total += 1
            if wanted and not any(wanted in str(v or "").lower() for v in (group.get("class"), prop.get("name"), prop.get("label"))):
                continue
            if offset <= matched < offset + limit:
                rows.append({"class": group.get("class"),
                             **{k: prop.get(k) for k in ("name", "label", "mode", "type", "page_class", "control", "description")}})
            matched += 1
    return JSONResponse({"build": build, "total": total, "matched": matched, "offset": offset, "limit": limit, "rows": rows},
                        headers=NO_STORE)


def _rule_page(slug: str, key: str, q: str, offset: int, limit: int, row) -> JSONResponse:
    """A page of the activities or connectors (``row`` picks what the list shows); ``q`` matches the name or the class."""
    design, build = _load_design(slug)
    items = _dicts(design.get(key))
    wanted = q.strip().lower()
    hits = [(i, item) for i, item in enumerate(items)
            if not wanted or any(wanted in str(item.get(k) or "").lower() for k in ("name", "class"))]
    rows = [{"index": i, "name": item.get("name"), "class": item.get("class"), **row(item)} for i, item in hits[offset:offset + limit]]
    return JSONResponse({"build": build, "total": len(items), "matched": len(hits), "offset": offset, "limit": limit, "rows": rows},
                        headers=NO_STORE)


def _rule(slug: str, key: str, index: int) -> JSONResponse:
    design, build = _load_design(slug)
    items = _dicts(design.get(key))
    if not 0 <= index < len(items):
        raise HTTPException(404, "no such rule")
    return JSONResponse({"build": build, "item": items[index]}, headers=NO_STORE)


@app.get("/v1/projects/{slug}/design/activities")
def design_activities(slug: str, q: str = Query("", max_length=200), offset: int = Query(0, ge=0),
                      limit: int = Query(100, ge=1, le=500)) -> JSONResponse:
    return _rule_page(slug, "activities", q, offset, limit,
                      lambda a: {"steps": len(_dicts(a.get("steps"))), "java": any(s.get("java") for s in _dicts(a.get("steps")))})


@app.get("/v1/projects/{slug}/design/activities/{index}")
def design_activity(slug: str, index: int) -> JSONResponse:
    """One activity with its steps, as the parser wrote them (it redacts the credentials it recognises)."""
    return _rule(slug, "activities", index)


@app.get("/v1/projects/{slug}/design/connectors")
def design_connectors(slug: str, q: str = Query("", max_length=200), offset: int = Query(0, ge=0),
                      limit: int = Query(100, ge=1, le=500)) -> JSONResponse:
    return _rule_page(slug, "connectors", q, offset, limit, lambda c: {"type": c.get("type")})


@app.get("/v1/projects/{slug}/design/connectors/{index}")
def design_connector(slug: str, index: int) -> JSONResponse:
    """One connector with its settings, as the parser wrote them (it redacts the credentials it recognises)."""
    return _rule(slug, "connectors", index)


def _migration_file(slug: str, target: str) -> tuple[str, os.stat_result]:
    """MIGRATION.md of one generated project; ``target`` must be one of the fixed target names."""
    root = project_dir(slug)
    if target not in TARGETS:
        raise HTTPException(404, "unknown target")
    _refuse_while_running(slug)
    found = _result_file(root, f"output/projects/{target}/MIGRATION.md")
    if found is None:
        raise HTTPException(404, "this project has not been generated yet: run the project")
    return found


@app.get("/v1/projects/{slug}/targets")
def list_targets(slug: str) -> JSONResponse:
    root = project_dir(slug)
    running = _running(slug)
    return JSONResponse({"running": running, "targets": [
        {"id": t, "title": TITLES.get(t, t),
         "available": not running and _result_file(root, f"output/projects/{t}/MIGRATION.md") is not None} for t in TARGETS]},
        headers=NO_STORE)


@app.get("/v1/projects/{slug}/targets/{target}/migration")
def target_migration(slug: str, target: str) -> PlainTextResponse:
    path, info = _migration_file(slug, target)
    try:
        with open(path, "rb") as handle:
            data = handle.read(MAX_MARKDOWN_BYTES)
    except OSError:
        raise HTTPException(409, "the result file cannot be read; run the project again") from None
    truncated = {"X-Truncated": "true"} if info.st_size > MAX_MARKDOWN_BYTES else {}
    return PlainTextResponse(data.decode("utf-8", errors="replace"), media_type="text/markdown", headers={**NO_STORE, **truncated})


def _is_link(path: str) -> bool:
    """A symbolic link or a Windows junction (or something that cannot be examined)."""
    try:
        info = os.lstat(path)
    except OSError:
        return True
    return stat.S_ISLNK(info.st_mode) or getattr(info, "st_reparse_tag", 0) == getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", -1)


def _zip_folder(folder: Path, top: str) -> tuple[tempfile.SpooledTemporaryFile, int]:
    """``folder`` as a zip in a temporary file (in memory while small, removed when closed). Links are never followed, nothing
    outside ``folder`` is read, and the size and file count are bounded."""
    spool = tempfile.SpooledTemporaryFile(max_size=8 * 1024 * 1024)
    total = files = 0
    try:
        with zipfile.ZipFile(spool, "w", zipfile.ZIP_DEFLATED) as archive:
            pending = [(long_path(folder), top)]
            while pending:
                directory, prefix = pending.pop()
                with os.scandir(directory) as entries:
                    children = sorted(entries, key=lambda e: e.name)
                for entry in children:
                    if _is_link(entry.path) or _inside(folder, entry.path) is None:
                        continue
                    name = f"{prefix}/{entry.name}"
                    if entry.is_dir(follow_symlinks=False):
                        pending.append((entry.path, name))
                        continue
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    files += 1
                    if files > MAX_DOWNLOAD_FILES:
                        raise HTTPException(413, "the generated project has too many files to download")
                    info = zipfile.ZipInfo.from_file(entry.path, name, strict_timestamps=False)
                    info.compress_type = zipfile.ZIP_DEFLATED
                    with open(entry.path, "rb") as source, archive.open(info, "w") as member:
                        while chunk := source.read(1024 * 1024):
                            total += len(chunk)
                            if total > MAX_DOWNLOAD_BYTES:
                                raise HTTPException(413, "the generated project is too large to download (PEGA_MAX_DOWNLOAD_MB)")
                            member.write(chunk)
        size = spool.seek(0, os.SEEK_END)
        spool.seek(0)
    except OSError:
        spool.close()
        raise HTTPException(500, "the download could not be built") from None
    except BaseException:
        spool.close()
        raise
    return spool, size


@app.get("/v1/projects/{slug}/targets/{target}/download")
def download_target(slug: str, target: str) -> StreamingResponse:
    _migration_file(slug, target)  # validates the slug and the target name, and that the project was generated
    root = project_dir(slug)
    folder = root / "output" / "projects" / target
    if _is_link(long_path(folder)) or _inside(root, folder) is None:
        raise HTTPException(404, "this project has not been generated yet: run the project")
    if not _downloads.acquire(blocking=False):
        raise HTTPException(429, "other downloads are being prepared; try again in a moment")
    try:
        spool, size = _zip_folder(folder, f"{slug}-{target}")
    finally:
        _downloads.release()

    def chunks():
        try:
            while chunk := spool.read(1024 * 1024):
                yield chunk
        finally:
            spool.close()

    return StreamingResponse(chunks(), media_type="application/zip", headers={
        **NO_STORE, "Content-Length": str(size), "Content-Disposition": f'attachment; filename="{slug}-{target}.zip"'})


# ----------------------------------------------------------------------------- conversions (integrations, DMN, UI)
# Written by conversions.py from the run's rule XML: output/conversions/<kind>/ and output/conversions/<kind>.result.json.


def _conversion_kind(kind: str) -> None:
    if kind not in CONVERSION_KINDS:
        raise HTTPException(404, "unknown conversion")


@app.get("/v1/projects/{slug}/conversions")
def list_conversions(slug: str) -> JSONResponse:
    """Which conversions a run produced, with their status, exit code and counts."""
    root = project_dir(slug)
    running = _running(slug)
    found = None if running else _result_file(root, f"output/conversions/{CONVERSIONS_SUMMARY}")
    data = _read_json(found) if found else None
    kinds = (data.get("kinds") if isinstance(data, dict) else None) or {}
    return JSONResponse({"running": running, "conversions": [
        {"id": k, "title": CONVERSION_TITLES[k], "available": isinstance(kinds.get(k), dict),
         **({"status": kinds[k].get("status"), "exitCode": kinds[k].get("exit_code"), "files": kinds[k].get("files"),
             "issues": kinds[k].get("issues"), "summary": kinds[k].get("summary")} if isinstance(kinds.get(k), dict) else {})}
        for k in CONVERSION_KINDS]}, headers=NO_STORE)


@app.get("/v1/projects/{slug}/conversions/{kind}")
def conversion_result(slug: str, kind: str) -> JSONResponse:
    """What one conversion returned: status, files written, counts and the issues that need a person's review."""
    _conversion_kind(kind)
    root = project_dir(slug)
    _refuse_while_running(slug)
    found = _result_file(root, f"output/conversions/{kind}.result.json")
    if found is None:
        raise HTTPException(404, "this conversion has not been generated yet: run the project")
    return JSONResponse(_read_json(found), headers=NO_STORE)


@app.get("/v1/projects/{slug}/conversions/{kind}/download")
def download_conversion(slug: str, kind: str) -> StreamingResponse:
    _conversion_kind(kind)
    root = project_dir(slug)
    _refuse_while_running(slug)
    folder = root / "output" / "conversions" / kind
    if _result_file(root, f"output/conversions/{kind}.result.json") is None or _is_link(long_path(folder)) or _inside(root, folder) is None:
        raise HTTPException(404, "this conversion has not been generated yet: run the project")
    if not _downloads.acquire(blocking=False):
        raise HTTPException(429, "other downloads are being prepared; try again in a moment")
    try:
        spool, size = _zip_folder(folder, f"{slug}-{kind}")
    finally:
        _downloads.release()

    def chunks():
        try:
            while chunk := spool.read(1024 * 1024):
                yield chunk
        finally:
            spool.close()

    return StreamingResponse(chunks(), media_type="application/zip", headers={
        **NO_STORE, "Content-Length": str(size), "Content-Disposition": f'attachment; filename="{slug}-{kind}.zip"'})
