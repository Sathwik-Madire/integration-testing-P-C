"""
Metadata extraction utilities.
"""

from pathlib import Path

from scanner.classifier import classify_file


def extract_metadata(path: Path) -> dict:
    """
    Extract metadata from a file.
    """

    return {
        "name": path.name,
        "path": str(path.resolve()),
        "extension": path.suffix,
        "size": path.stat().st_size,
        "type": classify_file(path),
    }