"""Where generated projects live: one absolute folder, the same for Studio and the Python tools, from any working folder."""
import json
import os
import subprocess
import sys
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[1]
REPO = Path(__file__).resolve().parents[5]
PATHS_JSON = REPO / "configuration" / "paths.json"


def run_python(code: str, cwd: Path, **env) -> str:
    base = {k: v for k, v in os.environ.items() if k not in ("PROJECTS_DIR", "STUDIO_REPO_ROOT")}
    done = subprocess.run([sys.executable, "-c", f"import sys; sys.path.insert(0, {str(TOOLS)!r}); {code}"],
                          cwd=cwd, env={**base, **env}, capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    return done.stdout.strip()


def test_shared_paths_file_names_the_data_folders():
    data = json.loads(PATHS_JSON.read_text(encoding="utf-8"))
    assert {"brdDir", "projectsDir", "backupsDir"} <= set(data)
    for key in ("brdDir", "projectsDir", "backupsDir"):
        assert not Path(data[key]).is_absolute(), f"{key} must be relative to the repository root"


def test_projects_folder_is_absolute_and_inside_the_repository_from_any_folder(tmp_path):
    out = run_python("import graph_common as g; print(g.PROJECTS_DIR); print(g.project_dir('demo'))", tmp_path)
    folder, project = out.splitlines()
    assert Path(folder).is_absolute()
    assert Path(folder) == (REPO / json.loads(PATHS_JSON.read_text(encoding="utf-8"))["projectsDir"]).resolve()
    assert Path(project) == Path(folder) / "demo"


def test_environment_overrides_the_folder(tmp_path):
    target = tmp_path / "elsewhere"
    out = run_python("import graph_common as g; print(g.PROJECTS_DIR)", tmp_path, PROJECTS_DIR=str(target))
    assert Path(out) == target.resolve()


def test_a_relative_override_is_made_absolute_from_the_repository_root(tmp_path):
    out = run_python("import graph_common as g; print(g.PROJECTS_DIR)", tmp_path, PROJECTS_DIR="my-projects")
    assert Path(out) == (REPO / "my-projects").resolve()


def test_studio_repo_root_moves_the_default_folder(tmp_path):
    root = tmp_path / "other-repo"
    (root / "configuration").mkdir(parents=True)
    out = run_python("import graph_common as g; print(g.PROJECTS_DIR)", tmp_path, STUDIO_REPO_ROOT=str(root))
    assert Path(out) == (root / "projects").resolve()


def test_repo_root_is_exposed_for_other_tools(tmp_path):
    out = run_python("import graph_common as g; print(g.REPO_ROOT)", tmp_path)
    assert Path(out) == REPO.resolve()
