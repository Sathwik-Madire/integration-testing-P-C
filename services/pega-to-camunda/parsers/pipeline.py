"""
Parser pipeline.
"""

import asyncio
import json
from pathlib import Path

from parsers.dispatcher import parse_file


SCAN_RESULTS_PATH = Path(
    "output/scan/scan_results.json"
)

PARSED_RESULTS_PATH = Path(
    "output/parsed/parsed_results.json"
)


async def parse_single_file(
    file_metadata: dict,
) -> dict:
    """
    Parse one file in a worker thread.
    """

    try:

        return await asyncio.to_thread(
            parse_file,
            file_metadata,
        )

    except Exception as exc:

        return {
            "file_name": file_metadata.get(
                "name"
            ),
            "error": str(exc),
        }


async def parse_project(
    scan_results_path: str | Path = SCAN_RESULTS_PATH,
    output_path: str | Path = PARSED_RESULTS_PATH,
) -> None:
    """
    Parse all scanner-discovered files in parallel.
    """

    scan_results_path = Path(scan_results_path)
    output_path = Path(output_path)

    if not scan_results_path.exists():

        raise FileNotFoundError(
            "Scan results file was not found."
        )

    with open(
        scan_results_path,
        "r",
        encoding="utf-8",
    ) as file:

        scan_results = json.load(
            file
        )

    tasks = [
        parse_single_file(
            file_metadata
        )
        for file_metadata in scan_results
    ]

    parsed_results = await asyncio.gather(
        *tasks
    )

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
            parsed_results,
            file,
            indent=4,
            ensure_ascii=False,
        )

    print(
        f"Successfully parsed "
        f"{len(parsed_results)} files."
    )