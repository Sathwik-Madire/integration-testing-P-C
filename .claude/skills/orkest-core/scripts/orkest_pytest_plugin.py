"""Keeps every test out of the repository's real projects/ folder.

The tools write generated projects to graph_common.PROJECTS_DIR, which is absolute (the repository's projects/ folder,
or PROJECTS_DIR from the environment). Tests that run a tool in a temporary folder expect its projects/ to appear
there, so each test gets PROJECTS_DIR pointed at <its tmp_path>/projects: for tools started as subprocesses (through
the environment) and for graph_common when a test has already imported it.
"""
import os
import sys

import pytest
import project_paths


@pytest.fixture(autouse=True)
def projects_dir_in_tmp(request, tmp_path, monkeypatch):
    if request.node.get_closest_marker("real_projects_dir"):
        return
    folder = tmp_path / project_paths.PROJECTS_DIR
    monkeypatch.setenv("PROJECTS_DIR", str(folder))
    module = sys.modules.get("graph_common")
    if module is not None:
        monkeypatch.setattr(module, "PROJECTS_DIR", folder.resolve())
    assert os.environ["PROJECTS_DIR"] == str(folder)


@pytest.fixture(autouse=True)
def studio_home_in_tmp(request, tmp_path, monkeypatch):
    """Studio's key folder (ORKEST_STUDIO_HOME, default ~/.orkest-studio) switches the engine and the gates into signed mode. A computer that has run Studio has that key, so a test would
    otherwise behave differently there. Each test gets an empty folder unless it sets its own (or is marked real_studio_home)."""
    if request.node.get_closest_marker("real_studio_home"):
        return
    # A folder that does not exist (and is never created here) holds no key, which is all "no Studio" needs; the name cannot collide with one a test makes.
    monkeypatch.setenv("ORKEST_STUDIO_HOME", str(tmp_path / ".no-studio-by-default"))


@pytest.fixture(autouse=True)
def antivirus_off_by_default(request, monkeypatch):
    """The document guard scans every file with the antivirus on the computer (Microsoft Defender, ClamAV), which takes seconds a file and differs by
    computer. A test runs with it off unless it is marked real_antivirus (tests of the scan itself set ORKEST_AV and fake the scanners)."""
    if request.node.get_closest_marker("real_antivirus"):
        return
    monkeypatch.setenv("ORKEST_AV", "off")


def pytest_configure(config):
    config.addinivalue_line("markers", "real_antivirus: leave ORKEST_AV alone (tests of the antivirus scan)")
    config.addinivalue_line("markers", "real_studio_home: leave ORKEST_STUDIO_HOME alone (tests of the default Studio folder)")
    config.addinivalue_line("markers", "real_projects_dir: leave PROJECTS_DIR alone (tests of the default folder)")
