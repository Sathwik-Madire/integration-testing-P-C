"""The security preflight: prints only Critical and High findings, exits 1 on them, and writes nothing inside the project."""
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOLS = _SKILLS / "orkest-core" / "scripts"
sys.dont_write_bytecode = True
sys.path.insert(0, str(_SKILLS / "camunda-security-review" / "scripts"))
import security_preflight as sp  # noqa: E402


@pytest.fixture()
def project(tmp_path, monkeypatch):
    monkeypatch.setattr(sp, "WORK_ROOT", tmp_path / "work")
    root = tmp_path / "projects" / "shop"
    java = root / "backend/src/main/java/app/workers/AssignWorker.java"
    java.parent.mkdir(parents=True)
    java.write_text("class AssignWorker {\n  Object o = new ObjectInputStream(in).readObject();\n}\n", encoding="utf-8")
    return root


def run(project: Path, monkeypatch) -> int:
    monkeypatch.setattr(sys, "argv", ["security_preflight.py", "--project", str(project)])
    return sp.main()


def test_a_high_finding_is_reported_and_exits_1(project, monkeypatch, capsys):
    assert run(project, monkeypatch) == 1
    out = capsys.readouterr().out
    assert "JW-04" in out and "AssignWorker.java" in out


def test_a_clean_project_exits_0(project, monkeypatch, capsys):
    (project / "backend/src/main/java/app/workers/AssignWorker.java").write_text("class AssignWorker {}\n", encoding="utf-8")
    assert run(project, monkeypatch) == 0
    assert "no Critical or High" in capsys.readouterr().out


def test_nothing_is_written_inside_the_project(project, monkeypatch):
    before = sorted(p.relative_to(project).as_posix() for p in project.rglob("*"))
    run(project, monkeypatch)
    assert sorted(p.relative_to(project).as_posix() for p in project.rglob("*")) == before


def test_a_missing_project_exits_2(tmp_path, monkeypatch):
    assert run(tmp_path / "nope", monkeypatch) == 2


def test_a_temporal_typescript_worker_is_scanned_for_commands_and_credentials(tmp_path, monkeypatch, capsys):
    """The Temporal standard says the preflight finds these two in TypeScript worker code; this keeps that sentence true."""
    monkeypatch.setattr(sp, "WORK_ROOT", tmp_path / "work")
    root = tmp_path / "projects" / "orders"
    (root / ".agents").mkdir(parents=True)
    (root / ".agents" / "generation-state.json").write_text('{"engine":"temporal","projectName":"Orders","projectSlug":"orders","stages":{}}', encoding="utf-8")
    act = root / "worker" / "src" / "activities.ts"
    act.parent.mkdir(parents=True)
    act.write_text(
        "import { exec } from 'child_process';\n"
        "const STRIPE_SECRET = 'sk_live_" "51H8xYzAbCdEfGhIjKlMnOpQrStUv';\n"
        "export async function charge(order: { id: string; cmd: string }) {\n  exec(order.cmd);\n  return 200;\n}\n",
        encoding="utf-8",
    )
    assert run(root, monkeypatch) == 1
    out = capsys.readouterr().out
    assert "JW-02" in out and "JW-06" in out and "activities.ts" in out
