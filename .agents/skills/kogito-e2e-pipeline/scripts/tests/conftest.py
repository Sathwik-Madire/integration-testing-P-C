"""Shared fixtures: build(name, brd, extraction) generates a graph in a temp folder; claims adds a matching backend."""
import pytest

from kfixtures import (BACKEND_FILES, CLAIMS_BRD, claims_bindings, claims_extraction, load, pom_xml, run_tool,
                       save_bindings, write_extraction, write_files)

import graph_common as gc  # noqa: E402  (kfixtures puts .claude/skills/orkest-core/scripts on the path)


@pytest.fixture
def build(tmp_path, monkeypatch):
    """build(name, brd_text, extraction) -> (slug, brd_path) with the graph generated in tmp_path/projects/<slug>/."""
    monkeypatch.chdir(tmp_path)

    def _build(name, brd_text, extraction):
        slug = gc.slugify_project_name(name)
        brd = tmp_path / f"{slug}-brd.md"
        brd.write_text(brd_text, encoding="utf-8")
        (tmp_path / "projects" / slug / "requirements").mkdir(parents=True, exist_ok=True)
        ext = write_extraction(tmp_path / "projects" / slug, slug, brd, extraction)
        res = run_tool("doc_to_graph.py", "--sources", brd, "--project-name", name, "--semantic-extraction", ext, cwd=tmp_path)
        assert res.returncode == 0, res.stdout + res.stderr
        return slug, brd

    return _build


@pytest.fixture
def claims(build, tmp_path):
    """(slug, graph) of a complete, consistent project: graph, bindings and a Spring Boot backend that pass every check."""
    slug, _ = build("Expense Claims", CLAIMS_BRD, claims_extraction())
    graph, bindings = load(tmp_path, slug)
    save_bindings(tmp_path, slug, claims_bindings(bindings))
    write_files(tmp_path / "projects" / slug / "backend", dict(BACKEND_FILES, **{"pom.xml": pom_xml()}))
    return slug, graph
