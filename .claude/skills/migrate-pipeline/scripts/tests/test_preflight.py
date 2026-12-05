"""Preflight: git baseline, JDK probe, Docker readiness, and the inventory dirty-tree guard."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from c7c8 import official, preflight
from mfixtures import SAMPLES, run_tool


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(["git", "-c", "user.email=t@t", "-c", "user.name=t", *args], cwd=cwd, check=True, capture_output=True)


def _repo(tmp_path: Path) -> Path:
    repo = tmp_path / "repo"
    shutil.copytree(SAMPLES / "c7-loan-springboot", repo)
    _git(repo, "init", "-q")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "init")
    return repo


def test_git_clean(tmp_path):
    st = preflight.git_state(_repo(tmp_path))
    assert st["isRepo"] is True and st["dirty"] is False and st["porcelain"] == ""
    assert len(st["head"]) == 40


def test_git_dirty(tmp_path):
    repo = _repo(tmp_path)
    (repo / "pom.xml").write_text("<project/>", encoding="utf-8")
    st = preflight.git_state(repo)
    assert st["dirty"] is True and "pom.xml" in st["porcelain"]


def test_git_non_repo(tmp_path):
    st = preflight.git_state(tmp_path)
    assert st["isRepo"] is False and st["head"] is None and st["dirty"] is False


def test_java_major_int_or_none():
    v = official.java_major()
    assert v is None or (isinstance(v, int) and v >= 1)


def test_java_major_none_without_java(tmp_path, monkeypatch):
    monkeypatch.setenv("PATH", str(tmp_path))
    assert official.java_major() is None


def test_inventory_refuses_dirty_source(tmp_path):
    repo = _repo(tmp_path)
    (repo / "pom.xml").write_text((repo / "pom.xml").read_text(encoding="utf-8") + "\n<!-- x -->\n", encoding="utf-8")
    ws = tmp_path / "ws"
    ws.mkdir()
    bad = run_tool("c7_inventory.py", "--source", str(repo), "--workspace", str(ws))
    assert bad.returncode != 0 and "dirty" in (bad.stdout + bad.stderr).lower()
    ok = run_tool("c7_inventory.py", "--source", str(repo), "--workspace", str(ws), "--allow-dirty")
    assert ok.returncode == 0, ok.stdout + ok.stderr
    inv = json.loads(next(ws.glob("*/migration/*-c7-inventory.json")).read_text(encoding="utf-8"))
    assert inv["meta"]["git"]["dirty"] is True and len(inv["meta"]["git"]["head"]) == 40


def test_inventory_clean_repo_records_baseline(tmp_path):
    repo = _repo(tmp_path)
    ws = tmp_path / "ws"
    ws.mkdir()
    done = run_tool("c7_inventory.py", "--source", str(repo), "--workspace", str(ws))
    assert done.returncode == 0, done.stdout + done.stderr
    inv = json.loads(next(ws.glob("*/migration/*-c7-inventory.json")).read_text(encoding="utf-8"))
    assert inv["meta"]["git"] == {"isRepo": True, "head": inv["meta"]["git"]["head"], "dirty": False, "porcelain": ""}


def test_inventory_non_git_source_allowed(tmp_path):
    src = tmp_path / "src"
    shutil.copytree(SAMPLES / "c7-loan-springboot", src)
    ws = tmp_path / "ws"
    ws.mkdir()
    done = run_tool("c7_inventory.py", "--source", str(src), "--workspace", str(ws))
    assert done.returncode == 0, done.stdout + done.stderr
    assert "not a git" in done.stdout.lower()


def test_workspace_fixture_source_is_hermetic(workspace):
    src = workspace.parent.parent / "src" / "c7-loan-springboot"
    assert src.is_dir() and preflight.git_state(src)["isRepo"] is False


_DUBIOUS = ("fatal: detected dubious ownership in repository at 'C:/x'\n"
            "To add an exception for this directory, call: git config --global --add safe.directory C:/x")


def _fake_git_failure(stderr):
    def fake(argv, cwd=None, timeout=60):
        return subprocess.CompletedProcess(argv, 128, stdout="", stderr=stderr)
    return fake


def test_git_state_includes_stderr_when_rev_parse_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(preflight, "_run", _fake_git_failure("fatal: not a git repository"))
    st = preflight.git_state(tmp_path)
    assert st["isRepo"] is False and "not a git repository" in st["stderr"] and "error" not in st


def test_git_state_flags_dubious_ownership_as_error(tmp_path, monkeypatch):
    monkeypatch.setattr(preflight, "_run", _fake_git_failure(_DUBIOUS))
    st = preflight.git_state(tmp_path)
    assert st["isRepo"] is False and "dubious ownership" in st["error"]


def test_inventory_surfaces_dubious_ownership(tmp_path, monkeypatch, capsys):
    import c7_inventory
    src = tmp_path / "src"
    shutil.copytree(SAMPLES / "c7-loan-springboot", src)
    monkeypatch.setattr(preflight, "_run", _fake_git_failure(_DUBIOUS))
    monkeypatch.setattr(sys, "argv", ["c7_inventory.py", "--source", str(src), "--workspace", str(tmp_path / "ws")])
    assert c7_inventory.main() != 0
    assert "dubious ownership" in capsys.readouterr().err
