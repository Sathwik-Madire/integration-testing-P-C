"""Stage 8 check 11 of .claude/skills/camunda7-e2e-pipeline/scripts/graph_check.py on the SYNTHETIC Pega project of test_c7_pega_coverage_synthetic.py: a project that has a Pega
graph gets the Pega mapping coverage check; a project that has none is checked exactly as before. graph_check.py runs as the pipeline runs it
(a subprocess on --project) with BRD_DIR pointing at the temp BRD folder."""
import os
import shutil
import subprocess
import sys

from c7fixtures import C7
from test_c7_pega_coverage_synthetic import SLUG, edit_mapping, project  # noqa: F401  (the project fixture)

TOOL = C7 / "graph_check.py"


def graph_check(project, *args, brd=True):
    brd_dir = project.parent.parent / "BRD"
    if brd:
        (brd_dir / SLUG).mkdir(parents=True, exist_ok=True)
        shutil.copy(project / "pega-graph.json", brd_dir / SLUG / "pega-graph.json")
    req = project / "requirements"
    return subprocess.run([sys.executable, str(TOOL), "--req-graph", str(req / f"{SLUG}-req-graph.json"), "--bindings", str(req / f"{SLUG}-design-bindings.json"),
                           "--project", str(project), *args], capture_output=True, text=True, env={**os.environ, "BRD_DIR": str(brd_dir)})


def out(res):
    return res.stdout + res.stderr


def test_a_pega_project_gets_check_11_and_a_complete_matrix_passes_it(project):
    res = graph_check(project, "--phase", "code")
    assert "[11] PEGA MAPPING COVERAGE" in out(res)
    assert not [line for line in out(res).splitlines() if "ERROR" in line and "11" in line.split("]")[0]], out(res)


def test_a_missing_matrix_row_fails_the_check(project):
    edit_mapping(project, lambda m: m["rows"].__delitem__(1))
    res = graph_check(project, "--phase", "code")
    assert res.returncode == 1 and "has no row in the matrix" in out(res)


def test_the_tests_phase_runs_the_check_on_the_executed_results(project):
    res = graph_check(project, "--phase", "tests")
    assert "PEGA MAPPING COVERAGE (executed tests)" in out(res)
    assert res.returncode == 0, out(res)


def test_a_project_without_a_pega_graph_has_no_check_11(project):
    res = graph_check(project, "--phase", "code", brd=False)
    assert "[11]" not in out(res) and "PEGA" not in out(res)
    assert not (project / f"{SLUG}-pega-coverage-report.json").exists()
