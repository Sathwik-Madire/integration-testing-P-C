import json

import pytest

import readiness
from c7c8.common import Project
from mfixtures import run_tool

LOAN = "com.acme.loan.web.LoanController"
APP = "com.acme.loan.LoanApplication"


def _bindings_path(ws):
    return next((ws / "migration").glob("*-migration-bindings.json"))


def _load(ws):
    return json.loads(_bindings_path(ws).read_text(encoding="utf8"))


@pytest.fixture
def ws(workspace):
    assert run_tool("convert_models.py", "--project", str(workspace), "--converter", "builtin", "--force").returncode == 0
    done = run_tool("generate_app.py", "--project", str(workspace))
    assert done.returncode == 0, done.stdout + done.stderr
    return workspace


def _sync(ws):
    done = run_tool("class_bindings.py", "--project", str(ws), "--sync")
    assert done.returncode == 0, done.stdout + done.stderr
    return done


def _entries(ws):
    return {e["c7Class"]: e for e in _load(ws)["classBindings"]}


def _row(ws):
    return next(r for r in readiness.extra_rows(Project(ws)) if r["check"] == "class_dispositions")


def test_sync_only_non_worker_classes(ws):
    _sync(ws)
    entries = _entries(ws)
    assert set(entries) == {LOAN, APP}
    assert entries[LOAN] == {"c7Class": LOAN, "roles": ["engine-client"], "disposition": "pending",
                             "target": None, "reason": ""}
    assert entries[APP]["disposition"] == "retired"
    assert entries[APP]["reason"] == "replaced by generated Application.java"


def test_sync_is_idempotent_and_never_overwrites(ws):
    _sync(ws)
    assert run_tool("class_bindings.py", "--project", str(ws), "--set", LOAN, "retired", "--reason", "gone").returncode == 0
    before = _load(ws)["classBindings"]
    _sync(ws)
    assert _load(ws)["classBindings"] == before


def test_set_ported_requires_existing_target(ws):
    _sync(ws)
    bad = run_tool("class_bindings.py", "--project", str(ws), "--set", LOAN, "ported", "--target", "app/src/main/java/Nope.java")
    assert bad.returncode == 1 and "does not exist" in bad.stdout
    no_target = run_tool("class_bindings.py", "--project", str(ws), "--set", LOAN, "ported")
    assert no_target.returncode == 1 and "--target" in no_target.stdout
    target = ws / "app" / "src" / "main" / "java" / "LoanApi.java"
    target.write_text("class LoanApi {}\n", encoding="utf8")
    ok = run_tool("class_bindings.py", "--project", str(ws), "--set", LOAN, "ported", "--target", "app/src/main/java/LoanApi.java")
    assert ok.returncode == 0, ok.stdout
    assert _entries(ws)[LOAN]["disposition"] == "ported"


def test_set_retired_requires_reason(ws):
    _sync(ws)
    assert run_tool("class_bindings.py", "--project", str(ws), "--set", LOAN, "retired").returncode == 1
    assert _entries(ws)[LOAN]["disposition"] == "pending"
    assert run_tool("class_bindings.py", "--project", str(ws), "--set", LOAN, "retired", "--reason", "no REST API in C8").returncode == 0
    assert _entries(ws)[LOAN]["disposition"] == "retired"


def test_set_manual_creates_open_item(ws):
    _sync(ws)
    assert run_tool("class_bindings.py", "--project", str(ws), "--set", LOAN, "manual").returncode == 1
    for _ in range(2):
        assert run_tool("class_bindings.py", "--project", str(ws), "--set", LOAN, "manual", "--reason", "rewrite API").returncode == 0
    items = [o for o in _load(ws)["openItems"] if o["id"] == f"OI-class-{LOAN}"]
    assert len(items) == 1 and items[0]["status"] == "open"


def test_set_unknown_class_fails(ws):
    _sync(ws)
    assert run_tool("class_bindings.py", "--project", str(ws), "--set", "x.Y", "retired", "--reason", "r").returncode == 1


def test_readiness_row_pending_then_ok(ws):
    row = _row(ws)  # no classBindings yet
    assert row["state"] == "failed" and "class_bindings.py --project" in row["detail"] and "--sync" in row["detail"]
    _sync(ws)
    row = _row(ws)
    assert row["state"] == "failed" and LOAN in row["detail"]
    assert run_tool("class_bindings.py", "--project", str(ws), "--set", LOAN, "retired", "--reason", "no REST API in C8").returncode == 0
    assert _row(ws)["state"] == "ok"


def test_readiness_row_fails_when_ported_target_vanishes(ws):
    _sync(ws)
    target = ws / "app" / "src" / "main" / "java" / "LoanApi.java"
    target.write_text("class LoanApi {}\n", encoding="utf8")
    run_tool("class_bindings.py", "--project", str(ws), "--set", LOAN, "ported", "--target", "app/src/main/java/LoanApi.java")
    assert _row(ws)["state"] == "ok"
    target.unlink()
    row = _row(ws)
    assert row["state"] == "failed" and "ported target missing" in row["detail"]


def test_bpmn_only_inventory_passes(tmp_path):
    root = tmp_path / "demo"
    (root / "migration").mkdir(parents=True)
    (root / "migration" / "demo-c7-inventory.json").write_text(json.dumps({"nodes": [], "edges": []}), encoding="utf8")
    (root / "migration" / "demo-migration-bindings.json").write_text(json.dumps({"jobTypeBindings": []}), encoding="utf8")
    assert _row(root)["state"] == "ok"
    done = run_tool("class_bindings.py", "--project", str(root), "--sync")
    assert done.returncode == 0
    assert json.loads((root / "migration" / "demo-migration-bindings.json").read_text())["classBindings"] == []
