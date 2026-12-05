"""The original C7 input folder is read-only: any change after inventory fails migration_check direction 1."""
from mfixtures import run_tool


def _direction1(ws) -> str:
    out = run_tool("migration_check.py", "--project", str(ws), "--no-evidence").stdout
    return next(ln for ln in out.splitlines() if "STALENESS" in ln)


def _prepared(workspace):
    assert run_tool("convert_models.py", "--project", str(workspace), "--converter", "builtin", "--force").returncode == 0
    return workspace.parent.parent / "src" / "c7-loan-springboot"


def test_untouched_input_passes(workspace):
    _prepared(workspace)
    line = _direction1(workspace)
    assert " PASS " in line and "C7 input untouched" in line, line


def test_modified_input_file_fails(workspace):
    src = _prepared(workspace)
    pom = src / "pom.xml"
    pom.write_text(pom.read_text(encoding="utf8") + "<!-- edited by an agent -->\n", encoding="utf8")
    line = _direction1(workspace)
    assert " ERROR " in line and "read-only" in line and "pom.xml" in line, line


def test_added_input_file_fails(workspace):
    src = _prepared(workspace)
    (src / "src" / "main" / "java" / "Added.java").write_text("class Added {}\n", encoding="utf8")
    line = _direction1(workspace)
    assert " ERROR " in line and "Added.java" in line, line


def test_deleted_input_file_fails(workspace):
    src = _prepared(workspace)
    (src / "pom.xml").unlink()
    line = _direction1(workspace)
    assert " ERROR " in line and "pom.xml" in line, line
