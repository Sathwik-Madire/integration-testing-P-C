"""Inventory every entry in a Pega application ZIP and nested JAR/ZIP files."""
from __future__ import annotations

import json
import zipfile
from pathlib import Path
from typing import BinaryIO

ARCHIVE_SUFFIXES = {".zip", ".jar", ".sar", ".par"}
MAX_NESTED_ARCHIVE_BYTES = 256 * 1024 * 1024


def inspect_archive_tree(source: str | Path, output_path: str | Path | None = None, max_depth: int = 8) -> dict:
    source = Path(source)
    entries: list[dict] = []
    errors: list[dict] = []

    def walk(stream: BinaryIO, archive_name: str, depth: int) -> None:
        if depth > max_depth:
            errors.append({"archive": archive_name, "error": f"Maximum nested archive depth ({max_depth}) exceeded"})
            return
        try:
            with zipfile.ZipFile(stream) as archive:
                for info in archive.infolist():
                    name = f"{archive_name}!/{info.filename}" if archive_name else info.filename
                    suffix = Path(info.filename).suffix.lower()
                    is_dir = info.is_dir()
                    entry = {
                        "archive": archive_name or source.name,
                        "entry": info.filename,
                        "qualified_name": name,
                        "depth": depth,
                        "is_directory": is_dir,
                        "size": info.file_size,
                        "compressed_size": info.compress_size,
                        "compression": str(info.compress_type),
                        "suffix": suffix,
                        "is_nested_archive": suffix in ARCHIVE_SUFFIXES and not is_dir,
                    }
                    entries.append(entry)
                    if is_dir or suffix not in ARCHIVE_SUFFIXES:
                        continue
                    if info.file_size > MAX_NESTED_ARCHIVE_BYTES:
                        errors.append({"archive": name, "error": "Nested archive exceeds configured inspection size limit"})
                        continue
                    try:
                        nested_bytes = archive.read(info)
                        import io
                        walk(io.BytesIO(nested_bytes), name, depth + 1)
                    except Exception as exc:
                        errors.append({"archive": name, "error": str(exc)})
        except Exception as exc:
            errors.append({"archive": archive_name or source.name, "error": str(exc)})

    with source.open("rb") as handle:
        walk(handle, source.name, 0)
    result = {
        "source_archive": str(source),
        "entry_count": len(entries),
        "nested_archive_count": sum(1 for item in entries if item["is_nested_archive"]),
        "entries": entries,
        "errors": errors,
    }
    if output_path is not None:
        target = Path(output_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
    return result
