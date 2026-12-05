"""c7_inventory.py refuses empty input and never reports UNCHANGED for a different target; a target change reaches the bindings."""
from __future__ import annotations

import json
import shutil

from c7c8.common import SUPPORTED_TARGETS
from mfixtures import SAMPLES, run_tool


def test_empty_source_is_refused_not_reported_as_an_inventory(tmp_path):
    empty = tmp_path / "empty"
    empty.mkdir()
    (empty / "README.txt").write_text("no models here", encoding="utf-8")
    r = run_tool("c7_inventory.py", "--source", str(empty), "--name", "Empty Demo", "--workspace", str(tmp_path / "ws"))
    assert r.returncode == 1
    assert "no BPMN or DMN model" in r.stderr
    assert not (tmp_path / "ws").exists()


def test_a_different_target_on_unchanged_input_needs_force_refresh_and_updates_the_bindings(tmp_path):
    if len(SUPPORTED_TARGETS) < 2:
        return
    src = tmp_path / "src"
    shutil.copytree(SAMPLES / "c7-loan-springboot", src)
    ws = str(tmp_path / "ws")
    first, second = SUPPORTED_TARGETS[0], SUPPORTED_TARGETS[-1]
    args = ["--source", str(src), "--name", "Loan Demo", "--workspace", ws]
    assert run_tool("c7_inventory.py", *args, "--target", first).returncode == 0
    refused = run_tool("c7_inventory.py", *args, "--target", second)
    assert refused.returncode == 1 and "force-refresh" in refused.stderr and "UNCHANGED" not in refused.stdout
    assert run_tool("c7_inventory.py", *args, "--target", second, "--force-refresh").returncode == 0
    migration = next((tmp_path / "ws").glob("*/migration"))
    inv = json.loads(next(migration.glob("*-c7-inventory.json")).read_text(encoding="utf-8"))
    bindings = json.loads(next(migration.glob("*-bindings.json")).read_text(encoding="utf-8"))
    assert inv["meta"]["target"] == second and bindings["meta"]["target"] == second


def test_run_checks_and_readiness_refuse_a_folder_that_is_not_a_migration_project(tmp_path):
    bogus = tmp_path / "nothing-here"
    for script in ("run_checks.py", "readiness.py"):
        r = run_tool(script, "--project", str(bogus))
        assert r.returncode != 0 and "is not a migration project" in (r.stderr + r.stdout), script
        assert "Traceback" not in r.stderr
    assert not bogus.exists()
