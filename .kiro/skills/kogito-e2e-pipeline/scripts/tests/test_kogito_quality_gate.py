"""kogito_quality_gate.py: the BPMN checker is invoked by path, and the Java-side checks fail only on evidence of a gap."""
import subprocess
import sys

import pytest

from kfixtures import BACKEND_FILES, KOGITO, PKG, PKG_PATH, needs_standard, pom_xml, write_files

GATE = KOGITO / "kogito_quality_gate.py"
BPMN_REL = f"src/main/resources/{PKG_PATH}/expenseClaims.bpmn"
APP_REL = f"src/main/java/{PKG_PATH}/ClaimsApplication.java"

pytestmark = needs_standard


def run_gate(project, *args):
    return subprocess.run([sys.executable, str(GATE), "--project", str(project), *args], capture_output=True, text=True)


@pytest.fixture
def project(tmp_path):
    root = tmp_path / "proj"
    write_files(root / "backend", dict(BACKEND_FILES, **{"pom.xml": pom_xml()}))
    return root


def rewrite(path, old, new):
    text = path.read_text(encoding="utf-8")
    assert old in text
    path.write_text(text.replace(old, new), encoding="utf-8")


def test_clean_project_passes(project):
    res = run_gate(project)
    assert res.returncode == 0, res.stdout
    assert "RESULT: PASSED" in res.stdout and "Warnings" not in res.stdout


MUTATIONS = {
    "BPMN_STRUCTURE": lambda b: rewrite(b / BPMN_REL, 'sourceRef="_start"', 'sourceRef="_nowhere"'),
    "SERVICE_TASK_WIRING": lambda b: rewrite(b / f"src/main/java/{PKG_PATH}/ClaimService.java", "validate", "check"),
    "UNREGISTERED_HANDLER": lambda b: rewrite(b / f"src/main/java/{PKG_PATH}/HandlerConfig.java", 'register("PayTask"', 'register("Other"'),
    "SNAPSHOT_VERSION": lambda b: rewrite(b / "pom.xml", "</project>", "<x>999-SNAPSHOT</x></project>"),
    "APPLICATION_NAME": lambda b: rewrite(b / APP_REL, "ClaimsApplication", "Application"),
    "SCAN_PACKAGES": lambda b: rewrite(b / APP_REL, '"org.kie.kogito.**", ', ""),
}


@pytest.mark.parametrize("code", sorted(MUTATIONS))
def test_broken_project_fails_with_the_code(code, project):
    MUTATIONS[code](project / "backend")
    res = run_gate(project)
    assert res.returncode == 1 and f"ERROR {code}" in res.stdout, res.stdout


def test_cross_project_duplicate_user_task_ids_come_from_the_checker(project):
    be = project / "backend"
    other = (be / BPMN_REL).read_text(encoding="utf-8").replace('id="expenseClaims"', 'id="expenseAudits"')
    (be / BPMN_REL).with_name("expenseAudits.bpmn").write_text(other, encoding="utf-8")
    res = run_gate(project)
    assert res.returncode == 1 and "user task node id" in res.stdout


def test_missing_tests_and_names_only_warn(project):
    be = project / "backend"
    (be / f"src/test/java/{PKG_PATH}/ClaimsTest.java").unlink()
    rewrite(be / BPMN_REL, 'name="Send payment" ', "")
    res = run_gate(project)
    assert res.returncode == 0 and "NO_TESTS_FOUND" in res.stdout and "MISSING_LABEL" in res.stdout


def test_missing_backend_and_models_fail(tmp_path):
    assert run_gate(tmp_path).returncode == 1
    (tmp_path / "backend").mkdir()
    res = run_gate(tmp_path)
    assert res.returncode == 1 and "NO_BPMN" in res.stdout


def test_build_flag_reports_a_missing_pom_instead_of_running(project):
    (project / "backend" / "pom.xml").unlink()
    res = run_gate(project, "--build")
    assert res.returncode == 1 and ("NO_POM" in res.stdout or "MVN_MISSING" in res.stdout)
