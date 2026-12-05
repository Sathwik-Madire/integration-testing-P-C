"""Ports come from configuration/ports.json through .claude/skills/orkest-core/scripts/ports.py; no port number is duplicated in the tools that use them."""
import json
import os
import re
import subprocess
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TOOLS = Path(__file__).resolve().parents[2]
REPO = Path(__file__).resolve().parents[5]
FILE = json.loads((REPO / "configuration" / "ports.json").read_text(encoding="utf-8"))
ENVS = ("C8RUN_PORT", "C7RUN_PORT", "C7BASELINE_PORT", "MIGRATION_RUN_PORT", "STUDIO_REPO_ROOT")


def call(code: str, **env) -> subprocess.CompletedProcess:
    base = {k: v for k, v in os.environ.items() if k not in ENVS}
    return subprocess.run([sys.executable, "-c", f"import sys; sys.path.insert(0, {str(_SKILLS / "orkest-core" / "scripts")!r}); import ports; {code}"],
                          env={**base, **env}, capture_output=True, text=True, timeout=60)


def test_the_file_names_every_port_the_tools_use():
    for key in ("camundaRun", "c7BaselineRun", "migrationRun"):
        assert isinstance(FILE[key], int)


def test_ports_are_read_from_the_file():
    for key in ("camundaRun", "c7BaselineRun", "migrationRun"):
        done = call(f"print(ports.port({key!r}))")
        assert done.returncode == 0, done.stderr
        assert int(done.stdout) == FILE[key]


def test_environment_overrides_per_runtime():
    assert int(call("print(ports.port('camundaRun','c8'))", C8RUN_PORT="9101", C7RUN_PORT="9102").stdout) == 9101
    assert int(call("print(ports.port('camundaRun','c7'))", C8RUN_PORT="9101", C7RUN_PORT="9102").stdout) == 9102
    assert int(call("print(ports.port('c7BaselineRun'))", C7BASELINE_PORT="9103").stdout) == 9103
    assert int(call("print(ports.port('migrationRun'))", MIGRATION_RUN_PORT="9104").stdout) == 9104
    # one runtime's variable does not leak onto the other
    assert int(call("print(ports.port('camundaRun','c8'))", C7RUN_PORT="9102").stdout) == FILE["camundaRun"]


def test_a_bad_value_or_missing_file_stops_with_a_sentence(tmp_path):
    assert call("print(ports.port('camundaRun'))", C8RUN_PORT="nope").returncode != 0
    assert call("print(ports.port('camundaRun'))", C8RUN_PORT="70000").returncode != 0
    done = call("print(ports.port('camundaRun'))", STUDIO_REPO_ROOT=str(tmp_path))
    assert done.returncode != 0 and "configuration" in done.stderr


def test_local_url():
    assert call("print(ports.local_url('c7BaselineRun','/engine-rest'))").stdout.strip() == f"http://localhost:{FILE['c7BaselineRun']}/engine-rest"


def test_migrate_tools_do_not_repeat_the_numbers():
    for name in ("runtime_smoke.py", "c7_baseline.py", "code_gate.py"):
        code = re.sub(r'"""[\s\S]*?"""', "", next(_SKILLS.glob(f"*/scripts/{name}")).read_text(encoding="utf-8"))
        code = re.sub(r"#.*", "", code)
        for number in (FILE["camundaRun"], FILE["c7BaselineRun"], FILE["migrationRun"]):
            assert str(number) not in code, f"{name} repeats port {number}: read it with .claude/skills/orkest-core/scripts/ports.py"
