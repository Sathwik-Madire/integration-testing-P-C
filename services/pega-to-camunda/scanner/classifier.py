"""
File classification utilities.
"""

from pathlib import Path

from scanner.config import SUPPORTED_FILE_TYPES


def classify_file(path: Path) -> str:
    """
    Determine the type of a file based on its extension.
    """

    return SUPPORTED_FILE_TYPES.get(
        path.suffix.lower(),
        "unknown",
    )
