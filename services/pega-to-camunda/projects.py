"""Find Pega exports in the projects folder and prepare one for parsing.

The projects folder (PEGA_PROJECTS_DIR, default ``projects``) holds
exports as extracted folders or ``.zip`` files. A project is addressed by its
short name, the part of the export name before the first underscore
(``MyApp_010101_..._GMT`` -> ``MyApp``).

Everything generated for a project lives in ``<PEGA_OUTPUT_DIR>/<name>/``
(including a zip's extracted copy), so deleting that folder removes the
project completely.
"""

from __future__ import annotations

import json
import os
import shutil
import zipfile
from dataclasses import dataclass
from pathlib import Path

from scanner.archive_inventory import inspect_archive_tree

REPO_ROOT = Path(__file__).resolve().parent
DEFAULT_PROJECTS_DIR = "projects"
DEFAULT_OUTPUT_DIR = "output"
EXTRACT_MARKER = ".source_zip.json"
MAX_UNZIPPED_BYTES = int(os.environ.get("PEGA_MAX_UNZIPPED_MB", "1500")) * 1024 * 1024
MAX_ENTRIES = int(os.environ.get("PEGA_MAX_ZIP_ENTRIES", "20000"))


def check_archive_size(archive: zipfile.ZipFile, name: str) -> None:
    """Refuse an archive (the export or a jar inside it) that expands beyond the limits, before anything is read from it."""
    members = archive.infolist()
    if len(members) > MAX_ENTRIES:
        raise ValueError(f"{name}: more than {MAX_ENTRIES} entries (PEGA_MAX_ZIP_ENTRIES)")
    if sum(m.file_size for m in members) > MAX_UNZIPPED_BYTES:
        raise ValueError(f"{name}: expands beyond {MAX_UNZIPPED_BYTES // (1024 * 1024)} MB (PEGA_MAX_UNZIPPED_MB)")


@dataclass(frozen=True)
class ProjectEntry:
    name: str
    stem: str
    path: Path
    is_zip: bool
    mtime: float


def _from_repo(value: str) -> Path:
    path = Path(value).expanduser()
    return path if path.is_absolute() else (REPO_ROOT / path).resolve()


def projects_dir() -> Path:
    return _from_repo(os.environ.get("PEGA_PROJECTS_DIR") or DEFAULT_PROJECTS_DIR)


def output_root() -> Path:
    return _from_repo(os.environ.get("PEGA_OUTPUT_DIR") or DEFAULT_OUTPUT_DIR)


def prepare_source(entry: ProjectEntry, output_dir: Path) -> Path:
    """Return a directory the parser can scan.

    Folders are used in place. A zip is extracted into ``<output>/source`` and
    only re-extracted when the zip changed.
    """
    if not entry.is_zip:
        return entry.path

    inventory_path = output_dir / "scan" / "archive_inventory.json"
    if not inventory_path.exists():
        inspect_archive_tree(entry.path, inventory_path)

    target = output_dir / "source"
    stat = entry.path.stat()
    signature = {"zip": str(entry.path), "size": stat.st_size, "mtime_ns": stat.st_mtime_ns}
    marker = target / EXTRACT_MARKER
    try:
        if json.loads(marker.read_text(encoding="utf-8")) == signature:
            return target
    except (OSError, json.JSONDecodeError):
        pass

    if target.exists():
        shutil.rmtree(target)
    target.mkdir(parents=True)
    root = target.resolve()
    with zipfile.ZipFile(entry.path) as archive:
        check_archive_size(archive, entry.path.name)
        for member in archive.infolist():
            destination = (root / member.filename).resolve()
            if root != destination and root not in destination.parents:
                raise SystemExit(f"Unsafe path in {entry.path.name}: {member.filename}")
        archive.extractall(root)
    marker.write_text(json.dumps(signature), encoding="utf-8")
    return target
