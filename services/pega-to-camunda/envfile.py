"""
Writes one `KEY=VALUE` line into a `.env` file (and into `os.environ`).

The only thing the Pega pipeline needs from a `.env` file is to remember which export it is working on.
"""

from __future__ import annotations

import os
import re
import tempfile
from pathlib import Path

DEFAULT_ENV_PATH = Path(__file__).resolve().parent / ".env"
_KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

# Windows refuses an environment variable longer than 32,767 characters, and `os.environ` would raise AFTER the file was
# written. Refuse first so the file and the process never disagree.
MAX_VALUE_LENGTH = 32_000

# Everything that ends a line for some reader: CR, LF, NUL, the other C0 controls (vertical tab, form feed and the file
# separators are line breaks to `str.splitlines`, which this module's own earlier version used to read the file back, so a
# value holding one became a second, chosen line on the next write), NEL and the Unicode line and paragraph separators.
# Tab is the one control character a value may hold.
_LINE_BREAKING = frozenset("\x85  \x7f")


def _is_unsafe(char: str) -> bool:
    return (ord(char) < 0x20 and char != "\t") or char in _LINE_BREAKING


def set_env_value(key: str, value: str, path: str | Path = DEFAULT_ENV_PATH) -> None:
    """Set `key=value` in `.env` (replace the line or append) and in `os.environ`.

    The file is written to a temporary file next to it and moved over the original, so a failure never leaves a half
    written `.env`. Other lines (comments, other keys, their line endings) are kept exactly. Messages never hold the value.
    """

    # A line break or NUL in a value would write a second, attacker-chosen setting into the file; refuse it.
    # The messages never include the value (it may be a secret).
    if not isinstance(key, str) or not _KEY.match(key):
        raise ValueError("The setting name must be letters, digits and underscores, and not start with a digit.")
    if not isinstance(value, str) or any(_is_unsafe(ch) for ch in value):
        raise ValueError(f"The value of {key} must be one line of text.")
    if len(value) > MAX_VALUE_LENGTH:
        raise ValueError(f"The value of {key} is longer than {MAX_VALUE_LENGTH} characters.")

    env_path = Path(path)
    # Split on the line feed only: other separators inside an existing line are not line ends for a `.env` reader, and
    # re-splitting on them would rewrite lines this function has no business touching.
    existing = env_path.read_bytes().decode("utf-8") if env_path.exists() else ""
    lines = existing.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    new_line = f"{key}={value}"
    for index, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("#"):
            continue
        if stripped.partition("=")[0].strip() == key:
            # Keep this line's own ending (a Windows file keeps CRLF) and replace only its content.
            lines[index] = new_line + ("\r" if line.endswith("\r") else "")
            break
    else:
        lines.append(new_line)

    payload = ("\n".join(lines) + "\n").encode("utf-8")
    env_path.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix=f".{env_path.name}.", suffix=".tmp", dir=env_path.parent)
    try:
        with os.fdopen(handle, "wb") as out:
            out.write(payload)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temporary, env_path)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise
    os.environ[key] = value
