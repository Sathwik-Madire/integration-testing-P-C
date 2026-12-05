"""Shared fixture: build(name, brd, extraction) generates a graph in a temp folder."""
import pytest

from tfixtures import _write_extraction, run_tool

import graph_common as gc  # noqa: E402  (tfixtures puts .claude/skills/orkest-core/scripts on the path)


@pytest.fixture
def build(tmp_path, monkeypatch):
    """build(name, brd_text, extraction) -> (slug, brd_path) with the graph generated in tmp_path/<slug>/."""
    monkeypatch.chdir(tmp_path)

    def _build(name, brd_text, extraction):
        slug = gc.slugify_project_name(name)
        brd = tmp_path / f"{slug}-brd.md"
        brd.write_text(brd_text, encoding="utf-8")
        (tmp_path / "projects" / slug / "requirements").mkdir(parents=True, exist_ok=True)
        ext = _write_extraction(tmp_path / "projects" / slug, slug, brd, extraction)
        res = run_tool("doc_to_graph.py", "--sources", brd, "--project-name", name, "--semantic-extraction", ext, cwd=tmp_path)
        assert res.returncode == 0, res.stdout + res.stderr
        return slug, brd

    return _build
