"""Detect the Pega Platform release from explicit export metadata.

The detector is intentionally conservative. It does not infer a platform
version from application/ruleset versions, timestamps, file names, or known
projects. Only explicit Pega/Platform version evidence is accepted.

Which version lines Orkest lists, what they are called and how well each is evidenced come from ``versions/registry.py``; no version
number is written here. The minor tells the lines apart where a line needs it (a line listed as ``8.8``), and a bare number or a number inside a
longer dotted number ("1.8.8", "08.08.01") is never taken as a version.
"""
from __future__ import annotations

import re
from typing import Any

from versions import registry

# Majors just outside the listed ones that are still reported as a (unsupported) Pega version, so "22.1" or "27.1" is named instead of ignored.
_NEIGHBOUR_MAJORS = 3

# A stamp inside one record says which release last saved THAT rule, not which release saved the export (an upgraded application mixes them).
_RECORD_PATH = "record_catalog["

_EXPLICIT_KEY_RE = re.compile(
    r"(?:pega|platform|system|product)[^a-z0-9]{0,8}(?:version|release)|"
    r"(?:version|release)[^a-z0-9]{0,8}(?:pega|platform)",
    re.I,
)
# A version is a major with an optional minor and patch; it must not sit inside a longer dotted number.
_NUMBER = r"(?<![\d.])(\d{1,2})(?:[.\-](\d+))?(?:[.\-](\d+))?(?!\d)"
_VALUE_RE = re.compile(r"(?:pega(?:\s+platform)?\s*)?['r]?" + _NUMBER, re.I)
_STRONG_VALUE_RE = re.compile(r"pega(?:\s+platform)?\s*['r]?" + _NUMBER, re.I)


def _normalize_key(value: Any) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(value or "").lower()).strip()


def _listed_majors() -> tuple[set[int], set[int]]:
    """(majors listed with a minor, majors listed as a whole year line)."""
    with_minor: set[int] = set()
    whole: set[int] = set()
    for line in registry.lines():
        parts = [int(p) for p in line.split(".")]
        (with_minor if len(parts) > 1 else whole).add(parts[0])
    return with_minor, whole


def _plausible(major: int, minor: int | None) -> bool:
    """Whether major (and minor) look like a Pega release: a listed line, another minor of a line that needs one, or a year next to the listed ones."""
    with_minor, whole = _listed_majors()
    if major in with_minor:
        return minor is not None
    if major in whole:
        return True
    if not whole:
        return False
    return min(whole) - _NEIGHBOUR_MAJORS <= major <= max(whole) + _NEIGHBOUR_MAJORS and major > max(with_minor | {0})


def _extract_version(text: Any, *, strong_context: bool) -> tuple[int, int | None, str] | None:
    value = str(text or "").strip()
    if not value:
        return None
    match = (_VALUE_RE if strong_context else _STRONG_VALUE_RE).search(value)
    if not match:
        return None
    major = int(match.group(1))
    minor = int(match.group(2)) if match.group(2) is not None else None
    if not _plausible(major, minor):
        return None
    return major, minor, ".".join(p for p in match.groups() if p is not None)


def _walk(value: Any, path: str = ""):
    if isinstance(value, dict):
        for key, item in value.items():
            child = f"{path}.{key}" if path else str(key)
            yield child, key, item
            yield from _walk(item, child)
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from _walk(item, f"{path}[{index}]")


def _candidate(extracted: tuple[int, int | None, str], **fields: Any) -> dict[str, Any]:
    major, minor, version = extracted
    return {"major": major, "minor": minor, "version": version, "line": registry.line_of(major, minor), **fields}


def _result(status: str, supported: bool | None, **fields: Any) -> dict[str, Any]:
    lines = registry.lines()
    base: dict[str, Any] = {"status": status, "detected": False, "version": None, "major": None, "line": None, "releases": [], "evidence_level": None,
                            "supported": supported, "supported_lines": lines, "evidence": []}
    return {**base, **fields}


def _export_level(strongest: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Metadata about the export itself wins over per-record stamps. With only record stamps, the newest listed line is the export's: an application is at
    least as new as the newest rule saved in it, so stamps from before an upgrade are not a conflict."""
    about_export = [c for c in strongest if _RECORD_PATH not in c["source_path"]]
    if about_export:
        return about_export
    order = registry.lines()
    listed = [c for c in strongest if c["line"] in order]
    if not listed:
        return strongest
    newest = max(order.index(c["line"]) for c in listed)
    return [c for c in listed if order.index(c["line"]) == newest]


def analyze_pega_version(parsed_data: list[dict[str, Any]]) -> dict[str, Any]:
    candidates: list[dict[str, Any]] = []

    for item_index, item in enumerate(parsed_data):
        if not isinstance(item, dict):
            continue
        file_name = str(item.get("file_name") or f"parsed[{item_index}]")
        for path, key, value in _walk(item):
            if isinstance(value, (dict, list)):
                continue
            key_text = _normalize_key(key)
            explicit_key = bool(_EXPLICIT_KEY_RE.search(key_text))
            extracted = _extract_version(value, strong_context=explicit_key)
            if extracted is not None:
                candidates.append(_candidate(
                    extracted, source_file=file_name, source_path=path, evidence_key=str(key), evidence_value=str(value),
                    confidence="high" if explicit_key else "medium", score=2 if explicit_key else 1,
                ))

            # JAR text entries are retained as raw strings. Parse manifest/
            # properties-style lines so keys such as ``Pega-Version: 25.1``
            # are treated as explicit evidence without requiring a project-
            # specific parser or filename.
            if isinstance(value, str) and ("\n" in value or "\r" in value):
                for line_number, line in enumerate(value.splitlines(), start=1):
                    separator = ":" if ":" in line else ("=" if "=" in line else None)
                    if separator is None:
                        continue
                    line_key, line_value = line.split(separator, 1)
                    if not _EXPLICIT_KEY_RE.search(_normalize_key(line_key)):
                        continue
                    line_version = _extract_version(line_value, strong_context=True)
                    if line_version is None:
                        continue
                    candidates.append(_candidate(
                        line_version, source_file=file_name, source_path=f"{path}:line{line_number}", evidence_key=line_key.strip(),
                        evidence_value=line_value.strip(), confidence="high", score=2,
                    ))

    if not candidates:
        return _result(
            "unknown", None, display="Unknown",
            detail="No explicit Pega Platform version metadata was found in the parsed export; no version was guessed.",
        )

    candidates.sort(key=lambda item: (-item["score"], item["source_file"], item["source_path"]))
    best_score = candidates[0]["score"]
    strongest = _export_level([item for item in candidates if item["score"] == best_score])
    # Two releases of one listed line are one line; unlisted versions are compared by their major.
    kinds = {item["line"] or f"major {item['major']}" for item in strongest}
    if len(kinds) != 1:
        return _result(
            "conflicting", False, display="Conflicting metadata", evidence=strongest[:10],
            detail="Conflicting explicit Pega Platform version metadata was found; native compatibility was not assumed.",
        )

    first = strongest[0]
    major, line = first["major"], first["line"]
    versions = [item["version"] for item in strongest]
    version = max(versions, key=lambda value: (len(value.split(".")), value))
    common = {"detected": True, "version": version, "major": major, "line": line, "display": f"Pega Platform {version}", "evidence": strongest[:10]}
    if line is None:
        return _result(
            "unsupported", False, **common,
            detail=f"Explicit export metadata identifies Pega Platform {version}, which is not one of the listed lines ({', '.join(registry.lines())}).",
        )
    info = registry.describe(line)
    return _result(
        "supported", True, **common, releases=info["releases"], evidence_level=info["evidenceLevel"],
        detail=f"Explicit export metadata identifies Pega Platform {version}, which belongs to the {info['label']} line.",
    )
