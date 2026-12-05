"""Shared fixtures: a fresh migration workspace per test, built from a read-only sample."""
from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from mfixtures import SAMPLES, run_tool


def pytest_configure(config):
    config.addinivalue_line("markers", "slow: needs Maven, Docker or a live Camunda cluster (skipped when it is not installed)")


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    """Inventory samples/c7-loan-springboot into tmp_path and return the <slug> directory."""
    src = tmp_path / "src" / "c7-loan-springboot"
    shutil.copytree(SAMPLES / "c7-loan-springboot", src, ignore=shutil.ignore_patterns("target", "__pycache__"))
    ws = tmp_path / "ws"
    ws.mkdir()
    done = run_tool("c7_inventory.py", "--source", str(src), "--workspace", str(ws))
    assert done.returncode == 0, done.stdout + done.stderr
    projects = [p for p in ws.iterdir() if p.is_dir()]
    assert len(projects) == 1, projects
    return projects[0]
