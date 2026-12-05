"""
File filtering logic for the scanner.
"""

from pathlib import Path

from scanner.config import (
    IGNORED_DIRECTORIES,
    IGNORED_FILES,
    SUPPORTED_EXTENSIONS,
)


def is_ignored_directory(
    path: Path,
) -> bool:
    """
    Return True when the file is inside a runtime/tooling directory.
    """

    return any(
        part in IGNORED_DIRECTORIES
        for part in path.parts
    )


def is_ignored_file(
    path: Path,
) -> bool:
    """
    Return True for explicitly ignored files.
    """

    return path.name in IGNORED_FILES


def is_supported_file(
    path: Path,
) -> bool:
    """
    Return True when the file type is supported.
    """

    return (
        path.suffix.lower()
        in SUPPORTED_EXTENSIONS
    )


def should_skip(
    path: Path,
) -> bool:
    """
    Decide whether the scanner should ignore a filesystem entry.

    The scanner does NOT exclude application directories by their names.
    It only excludes genuine tooling/runtime directories and unsupported
    file types.
    """

    if path.is_dir():
        return True

    if is_ignored_directory(path):
        return True

    if is_ignored_file(path):
        return True

    if not is_supported_file(path):
        return True

    return False