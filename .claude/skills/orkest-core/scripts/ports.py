"""The ports Orkest names, read from configuration/ports.json, the one file that holds them (Studio's config.ts reads the same file).

An environment variable wins for its port: C8RUN_PORT and C7RUN_PORT for the Camunda Run (``camundaRun``), C7BASELINE_PORT, MIGRATION_RUN_PORT.
No port number is written in this module: a missing or unreadable file stops with a plain sentence.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

_ENV = {
    "camundaRun": ("C8RUN_PORT", "C7RUN_PORT"),
    "c7BaselineRun": ("C7BASELINE_PORT",),
    "migrationRun": ("MIGRATION_RUN_PORT",),
}


def _repo_root() -> Path:
    return Path(os.environ.get("STUDIO_REPO_ROOT") or Path(__file__).resolve().parents[4]).resolve()


def _valid(value: object, where: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 65535:
        raise ValueError(f"{where} must be a whole number from 1 to 65535.")
    return value


def port(key: str, runtime: str | None = None) -> int:
    """The port named ``key`` in configuration/ports.json. ``runtime`` ('c7' or 'c8') picks which Run variable overrides ``camundaRun``."""
    names = _ENV.get(key, ())
    if key == "camundaRun" and runtime:
        names = ("C7RUN_PORT",) if runtime == "c7" else ("C8RUN_PORT",)
    for name in names:
        given = os.environ.get(name)
        if given:
            try:
                return _valid(int(given), name)
            except ValueError:
                raise ValueError(f"{name} must be a whole number from 1 to 65535.") from None
    file = _repo_root() / "configuration" / "ports.json"
    try:
        value = json.loads(file.read_text(encoding="utf-8")).get(key)
    except (OSError, ValueError):
        raise ValueError(f"Cannot read {file}. It names the port '{key}'; restore it from the repository.") from None
    return _valid(value, f'{file}: "{key}"')


def local_url(key: str, path: str = "", runtime: str | None = None) -> str:
    """http://localhost:<port><path> for the named port."""
    return f"http://localhost:{port(key, runtime)}{path}"
