"""
Central scanner configuration.
"""

from pathlib import Path


SCAN_OUTPUT_PATH = Path(
    "output/scan/scan_results.json"
)


SUPPORTED_FILE_TYPES = {
    ".jar": "java_archive",
    ".xml": "xml_file",
    ".properties": "properties_file",
    ".mf": "manifest_file",
}


SUPPORTED_EXTENSIONS = frozenset(
    SUPPORTED_FILE_TYPES.keys()
)


IGNORED_FILES = frozenset(
    {
        ".gitignore",
        ".DS_Store",
        "Thumbs.db",
    }
)


IGNORED_DIRECTORIES = frozenset(
    {
        ".git",
        ".venv",
        "venv",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".idea",
        ".vscode",
        "node_modules",
    }
)