"""The only place that knows which Pega version lines Orkest reads, what each is called and how well each is evidenced.

* ``profiles/pega-<line>.json``: id, label, releases, documented differences (each with a source URL and the date it was read), notes.
* ``evidence/pega-<line>.json``: recorded conformance runs (see ``conformance.py``). A line is ``verified`` only when one run passed.

No version number is written in code: lines come from the profile files, the evidence level is computed from the runs.
"""
from __future__ import annotations

import importlib
import json
from pathlib import Path
from typing import Callable

HERE = Path(__file__).resolve().parent
PROFILES_DIR = HERE / "profiles"
EVIDENCE_DIR = HERE / "evidence"
OVERRIDES_PACKAGE = "versions.overrides"


class RegistryError(Exception):
    """A profile or evidence file is missing something it must have."""


def _stem(line: str) -> str:
    return "pega-" + line.replace(".", "-")


def _read(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise RegistryError(f"{path.name}: cannot be read ({exc})") from exc
    if not isinstance(data, dict):
        raise RegistryError(f"{path.name}: must be a JSON object")
    return data


def _sort_key(line: str) -> tuple[int, ...]:
    return tuple(int(p) for p in line.split("."))


def load_profiles(directory: Path = PROFILES_DIR) -> dict[str, dict]:
    profiles: dict[str, dict] = {}
    for path in sorted(directory.glob("pega-*.json")):
        data = _read(path)
        line = str(data.get("id") or "")
        if not line or _stem(line) != path.stem:
            raise RegistryError(f"{path.name}: id '{line}' does not match the file name")
        if not all(p.isdigit() for p in line.split(".")):
            raise RegistryError(f"{path.name}: id '{line}' is not a version line")
        if not str(data.get("label") or "").strip():
            raise RegistryError(f"{path.name}: label is required")
        diffs = data.get("differences") or []
        for diff in diffs:
            if not isinstance(diff, dict) or not str(diff.get("text") or "").strip():
                raise RegistryError(f"{path.name}: every difference needs text")
            if not str(diff.get("source") or "").startswith("https://"):
                raise RegistryError(f"{path.name}: a difference without a source URL is refused ({diff.get('text')!r})")
            if not str(diff.get("read") or "").strip():
                raise RegistryError(f"{path.name}: a difference needs the date its source was read ({diff.get('text')!r})")
        internal = data.get("internalVersions") or []
        for alias in internal:
            if not isinstance(alias, dict) or not isinstance(alias.get("major"), int) or not isinstance(alias.get("minor"), int):
                raise RegistryError(f"{path.name}: an internal version needs a whole major and minor")
            sourced = str(alias.get("source") or "").startswith("https://") and str(alias.get("read") or "").strip()
            # A stamp no public source documents yet may be listed only if a named person states it; it is shown as unsourced.
            if not sourced and not str(alias.get("statedBy") or "").strip():
                raise RegistryError(f"{path.name}: an internal version without a source URL and read date, or a named statedBy, is refused (8.{alias.get('minor')})")
        profiles[line] = {**data, "id": line, "releases": [str(r) for r in data.get("releases") or []], "differences": diffs, "internalVersions": internal}
    return dict(sorted(profiles.items(), key=lambda kv: _sort_key(kv[0])))


def load_evidence(directory: Path = EVIDENCE_DIR, profiles: dict[str, dict] | None = None) -> dict[str, list[dict]]:
    known = profiles if profiles is not None else load_profiles()
    by_line: dict[str, list[dict]] = {line: [] for line in known}
    for path in sorted(directory.glob("pega-*.json")):
        line = next((ln for ln in known if _stem(ln) == path.stem), None)
        if line is None:
            raise RegistryError(f"{path.name}: evidence for something that is not a known version line")
        runs = _read(path).get("runs")
        if not isinstance(runs, list):
            raise RegistryError(f"{path.name}: 'runs' must be a list")
        by_line[line] = [r for r in runs if isinstance(r, dict)]
    return by_line


def lines() -> list[str]:
    return list(load_profiles())


def line_of(major: int, minor: int | None) -> str | None:
    """The line a detected major and minor belong to, or None when Orkest does not list it. A line id with a minor needs both. A line also owns the
    internal release stamps its profile lists with a source (``internalVersions``), so a stamp such as 8.24.x is the year line it is documented to be."""
    for line, profile in load_profiles().items():
        parts = [int(p) for p in line.split(".")]
        if parts[0] == major and (len(parts) == 1 or (minor is not None and parts[1] == minor)):
            return line
        if minor is not None and any(a["major"] == major and a["minor"] == minor for a in profile["internalVersions"]):
            return line
    return None


def evidence_level(line: str, *, evidence_dir: Path = EVIDENCE_DIR, profiles: dict[str, dict] | None = None) -> str:
    known = profiles if profiles is not None else load_profiles()
    if line not in known:
        raise RegistryError(f"unknown version line '{line}'")
    runs = load_evidence(evidence_dir, known).get(line, [])
    return "verified" if any(r.get("result") == "passed" for r in runs) else "not_verified"


def describe(line: str) -> dict:
    profiles = load_profiles()
    if line not in profiles:
        raise RegistryError(f"unknown version line '{line}'")
    runs = load_evidence(profiles=profiles)[line]
    profile = profiles[line]
    return {"line": line, "label": profile["label"], "releases": profile["releases"], "evidenceLevel": evidence_level(line, profiles=profiles),
            "evidenceRuns": sum(1 for r in runs if r.get("result") == "passed"), "differences": profile["differences"], "notes": profile.get("notes", "")}


def override_for(line: str | None, package: str = OVERRIDES_PACKAGE) -> Callable[[dict, list], dict] | None:
    """The line's own analysis module (``overrides/pega_<line>.py`` with ``apply(analysis, parsed)``), or None when the shared analysis is used."""
    if not line:
        return None
    name = f"{package}.pega_{line.replace('.', '_')}"
    try:
        module = importlib.import_module(name)
    except ModuleNotFoundError as exc:
        if exc.name == name:
            return None
        raise
    return getattr(module, "apply", None)
