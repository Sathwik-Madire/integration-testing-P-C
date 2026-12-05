"""
Properties file parsing utilities.
"""

from pathlib import Path


def parse_properties(file_path: str) -> dict:
    """
    Parse a Java properties file.
    """

    path = Path(file_path)

    properties = {}

    try:
        with open(
            path,
            "r",
            encoding="utf-8",
        ) as file:

            for line in file:

                line = line.strip()

                if not line:
                    continue

                if line.startswith("#"):
                    continue

                if "=" in line:
                    key, value = line.split(
                        "=",
                        1,
                    )

                    properties[key.strip()] = value.strip()

        return {
            "file_name": path.name,
            "properties": properties,
        }

    except Exception as exc:
        return {
            "file_name": path.name,
            "error": str(exc),
        }