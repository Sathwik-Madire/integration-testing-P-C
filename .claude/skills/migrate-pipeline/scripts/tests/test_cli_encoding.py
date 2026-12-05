"""CLIs must not crash printing non-ASCII finding text on a cp1252 console."""
from __future__ import annotations

import json
import os
import subprocess
import sys

from mfixtures import script


def test_unresolved_survives_cp1252_console(workspace):
    inv_path = next((workspace / "migration").glob("*-c7-inventory.json"))
    inv = json.loads(inv_path.read_text(encoding="utf-8"))
    inv["findings"].append({"id": "ZZ1", "severity": "TASK", "category": "arrow", "processId": None,
                            "elementId": None, "message": "port delegate → worker"})
    inv_path.write_text(json.dumps(inv), encoding="utf-8")
    bindings = next((workspace / "migration").glob("*-migration-bindings.json"))
    env = {**os.environ, "PYTHONIOENCODING": "cp1252", "PYTHONUTF8": "0"}
    done = subprocess.run([sys.executable, str(script("migration_query.py")), "--inventory", str(inv_path),
                           "--bindings", str(bindings), "unresolved"], capture_output=True, env=env)
    assert b"UnicodeEncodeError" not in done.stderr, done.stderr.decode("utf-8", "replace")
    assert done.returncode == 1  # an unresolved finding is a gate failure, not a crash
    assert "UNRESOLVED".encode() in done.stdout and "→".encode("utf-8") in done.stdout
