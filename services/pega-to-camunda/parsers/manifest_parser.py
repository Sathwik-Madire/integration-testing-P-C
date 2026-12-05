"""
Manifest parsing utilities.
"""

from pathlib import Path


def parse_manifest(file_path: str) -> dict:
    """
    Parse a manifest file.
    """

    path = Path(file_path)

    manifest = {}

    try:
        with open(
            path,
            "r",
            encoding="utf-8",
        ) as file:

            for line in file:

                line = line.strip()

                if ":" not in line:
                    continue

                key, value = line.split(
                    ":",
                    1,
                )

                manifest[key.strip()] = value.strip()

        return {
            "file_name": path.name,
            "manifest": manifest,
        }

    except Exception as exc:
        return {
            "file_name": path.name,
            "error": str(exc),
        }