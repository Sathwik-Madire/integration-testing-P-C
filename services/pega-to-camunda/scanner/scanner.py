"""
Application artifact scanner.
"""

import json
from pathlib import Path

from scanner.config import (
    SCAN_OUTPUT_PATH,
)

from scanner.filters import (
    should_skip,
)

from scanner.metadata import (
    extract_metadata,
)


class ProjectScanner:
    """
    Scanner responsible for discovering supported application artifacts.
    """

    def __init__(
        self,
        root_path: str | Path,
    ) -> None:

        self.root_path = Path(
            root_path
        ).resolve()

    def discover_files(
        self,
    ) -> list[Path]:
        """
        Recursively discover supported application files.
        """

        if not self.root_path.exists():

            raise FileNotFoundError(
                f"Scanner root does not exist: "
                f"{self.root_path}"
            )

        if not self.root_path.is_dir():

            raise NotADirectoryError(
                f"Scanner root is not a directory: "
                f"{self.root_path}"
            )

        discovered_files = []

        for path in self.root_path.rglob("*"):

            if should_skip(path):
                continue

            discovered_files.append(
                path
            )

        discovered_files.sort(
            key=lambda item:
            str(item).lower()
        )

        return discovered_files

    def scan(
        self,
    ) -> list[dict]:
        """
        Scan the application root.
        """

        files = self.discover_files()

        results = []

        for path in files:

            results.append(
                extract_metadata(
                    path
                )
            )

        return results


def save_scan_results(
    results: list[dict],
    output_path: str | Path = SCAN_OUTPUT_PATH,
) -> None:
    """
    Persist scanner results.
    """

    output_path = Path(output_path)

    output_path.parent.mkdir(
        parents=True,
        exist_ok=True,
    )

    with open(
        output_path,
        "w",
        encoding="utf-8",
    ) as file:

        json.dump(
            results,
            file,
            indent=4,
            ensure_ascii=False,
        )


def scan_project(
    root_path: str | Path,
    output_path: str | Path = SCAN_OUTPUT_PATH,
) -> list[dict]:
    """
    Public scanner entry point.
    """

    scanner = ProjectScanner(
        root_path
    )

    results = scanner.scan()

    save_scan_results(
        results,
        output_path,
    )

    return results