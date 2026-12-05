"""Validates a project's required-settings file: the NAMES of the secrets and settings its generated application needs, never a value.

    projects/<slug>/<requirements>/<slug>-required-env.json
    {"variables": [{"name": "GMAIL_APP_PASSWORD", "purpose": "plain words: what it is for", "neededFor": "optional: the feature or stage", "optional": false}]}

A name must match ^[A-Z][A-Z0-9_]{2,63}$. The only keys allowed are name, purpose, neededFor, optional and howToGet (an object with steps, link and format, see
below; its limits are in configuration/env-help.json): any other key (value, default, secret ...) makes the file invalid,
so a value can never be recorded here. Studio reads the same file (apps/studio/server/src/openbao/required-env.ts) with the same rules.

    python .claude/skills/orkest-core/scripts/required_env.py --project projects/<slug>                    exit 0 valid or absent, 1 invalid
    python .claude/skills/orkest-core/scripts/required_env.py sync-example --project projects/<slug>       writes .env.example (names, empty values, how to get each) in each application
                                                                                     folder and the .gitignore rules; idempotent; keeps anything outside its markers
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import project_paths as pp  # noqa: E402

NAME = re.compile(r"^[A-Z][A-Z0-9_]{2,63}$")
ALLOWED = {"name", "purpose", "neededFor", "optional", "howToGet"}
HELP_KEYS = {"steps", "link", "format"}
HELP_CONFIG = Path(__file__).resolve().parents[4] / "configuration" / "env-help.json"


def help_limits() -> dict:
    """maxSteps, maxStepLength and maxFormatLength from configuration/env-help.json, the one place that holds them."""
    return json.loads(HELP_CONFIG.read_text(encoding="utf-8"))["limits"]


def check_link(link: object) -> bool:
    """True for an https address with a host and no user name or password in it."""
    if not isinstance(link, str) or link != link.strip() or any(c.isspace() or ord(c) < 32 for c in link):
        return False
    try:
        u = urlsplit(link)
        return u.scheme == "https" and bool(u.hostname) and u.username is None and u.password is None
    except ValueError:
        return False


def check_help(where: str, how: object, limits: dict) -> list[str]:
    if not isinstance(how, dict):
        return [f"{where}: howToGet must be an object with steps, link and format."]
    problems = [f"{where}: '{k}' is not allowed in howToGet." for k in sorted(set(how) - HELP_KEYS)]
    steps = how.get("steps")
    if not isinstance(steps, list) or not 1 <= len(steps) <= limits["maxSteps"]:
        problems.append(f"{where}: howToGet.steps must be a list of 1 to {limits['maxSteps']} short sentences.")
    else:
        for n, step in enumerate(steps, 1):
            if not isinstance(step, str) or not step.strip() or len(step) > limits["maxStepLength"]:
                problems.append(f"{where}: step {n} must be plain text of at most {limits['maxStepLength']} characters.")
    if "link" in how and not check_link(how["link"]):
        problems.append(f"{where}: howToGet.link must be an https address with no user name or password in it.")
    if "format" in how and (not isinstance(how["format"], str) or not how["format"].strip() or len(how["format"]) > limits["maxFormatLength"]):
        problems.append(f"{where}: howToGet.format must be text of at most {limits['maxFormatLength']} characters.")
    return problems


def check(data: object) -> list[str]:
    """Why the file is not acceptable, one line each; empty when it is."""
    if not isinstance(data, dict) or set(data) - {"variables"}:
        return ['The file must be an object with only a "variables" list.']
    items = data.get("variables")
    if not isinstance(items, list):
        return ['"variables" must be a list.']
    problems, seen = [], set()
    limits = help_limits()
    for i, item in enumerate(items):
        where = f"variables[{i}]"
        if not isinstance(item, dict):
            problems.append(f"{where}: must be an object.")
            continue
        for key in sorted(set(item) - ALLOWED):
            problems.append(f"{where}: '{key}' is not allowed. Record names only, never a value.")
        name = item.get("name")
        if not isinstance(name, str) or not NAME.match(name):
            problems.append(f"{where}: name must match ^[A-Z][A-Z0-9_]{{2,63}}$.")
        elif name in seen:
            problems.append(f"{where}: {name} is listed twice.")
        else:
            seen.add(name)
        if not isinstance(item.get("purpose"), str) or not item["purpose"].strip():
            problems.append(f"{where}: purpose must say in plain words what it is for.")
        if "neededFor" in item and not isinstance(item["neededFor"], str):
            problems.append(f"{where}: neededFor must be text.")
        if "optional" in item and not isinstance(item["optional"], bool):
            problems.append(f"{where}: optional must be true or false.")
        if "howToGet" in item:
            problems.extend(check_help(where, item["howToGet"], limits))
    return problems


def help_config() -> dict:
    return json.loads(HELP_CONFIG.read_text(encoding="utf-8"))


def builtin_help(name: str) -> dict | None:
    """The built-in help entry for a setting NAME (first pattern that matches), or None. Same table the Studio card uses."""
    for entry in help_config()["entries"]:
        if re.search(entry["match"], name, re.IGNORECASE):
            return entry
    return None


def effective_help(item: dict) -> dict | None:
    """The agent's howToGet when it wrote one, else the built-in entry: {steps, format, link, unverified}."""
    how = item.get("howToGet")
    if isinstance(how, dict):
        return {"steps": how.get("steps", []), "format": how.get("format"), "link": how.get("link"), "unverified": False}
    entry = builtin_help(item["name"])
    if entry is None:
        return None
    return {"steps": entry["steps"], "format": entry.get("format"), "link": entry.get("source"), "unverified": entry.get("unverified") is True}


# ----------------------------------------------------------------------------------------------------------------- .env.example and .gitignore

EXAMPLE_FILE = ".env.example"
GITIGNORE_FILE = ".gitignore"
EXAMPLE_BEGIN = "# BEGIN ORKEST REQUIRED SETTINGS (written by .claude/skills/orkest-core/scripts/required_env.py sync-example; edit outside these two lines)"
EXAMPLE_END = "# END ORKEST REQUIRED SETTINGS"
IGNORE_BEGIN = "# BEGIN ORKEST ENV FILES (written by .claude/skills/orkest-core/scripts/required_env.py sync-example; edit outside these two lines)"
IGNORE_END = "# END ORKEST ENV FILES"
IGNORE_LINES = [".env", ".env.*", "!" + EXAMPLE_FILE]
REAL_ENV_FILES = (".env", ".env.local")
UNVERIFIED_NOTE = "Check this with your administrator: it was not checked against an official page."


def declared(project: Path) -> list[dict]:
    """The declared variables of a project whose file is valid; [] when the file is absent or invalid."""
    file = project / pp.REQUIREMENTS_DIR / f"{project.name}-required-env.json"
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return data["variables"] if not check(data) else []


def _files_cfg() -> dict:
    return help_config()["exampleFiles"]


def app_roots(project: Path) -> list[Path]:
    """The application folders of a generated project: folders that hold a build file, found up to maxScanDepth levels down (a root is not searched inside).
    A project with none yet (nothing built so far) has the project folder itself as its one root. Backend roots come before frontend ones."""
    cfg = _files_cfg()
    markers, skip, depth_max = set(cfg["buildMarkers"]), set(cfg["skipFolders"]) | {pp.REQUIREMENTS_DIR, pp.DOCS_DIR, pp.STATE_DIR, pp.RESOURCES_DIR}, cfg["maxScanDepth"]
    found: list[Path] = []

    def walk(folder: Path, depth: int) -> None:
        try:
            names = {e.name for e in folder.iterdir() if e.is_file()}
            subs = sorted(e for e in folder.iterdir() if e.is_dir() and not e.is_symlink() and not e.name.startswith(".") and e.name not in skip)
        except OSError:
            return
        if names & markers:
            found.append(folder)
            return
        if depth < depth_max:
            for sub in subs:
                walk(sub, depth + 1)

    walk(project, 0)
    if not found:
        return [project]
    return sorted(found, key=lambda r: (r.joinpath("package.json").exists() and not any(r.joinpath(m).exists() for m in markers if m != "package.json"), str(r)))


def _wrap(text: str, indent: str = "# ") -> list[str]:
    import textwrap
    width = help_config()["limits"]["commentWidth"]
    return textwrap.wrap(" ".join(text.split()), width=width, initial_indent=indent, subsequent_indent=indent, break_long_words=False, break_on_hyphens=False) or [indent.rstrip()]


def example_block(variables: list[dict]) -> str:
    """The generated section of .env.example: for each name its purpose, Required or Optional, how to get it, and `NAME=` with an empty value."""
    lines = [EXAMPLE_BEGIN]
    for v in variables:
        lines.append("")
        lines += _wrap(f"{v['name']}: {v['purpose'].strip()}" + (f" Needed for {v['neededFor'].strip()}." if v.get("neededFor", "").strip() else ""))
        lines += _wrap("Optional." if v.get("optional") is True else "Required.")
        h = effective_help(v)
        if h:
            lines += _wrap("How to get it:")
            for n, step in enumerate(h["steps"], 1):
                lines += _wrap(f"{n}. {step}", "#   ")
            if h.get("format"):
                lines += _wrap(f"What it looks like: {h['format']}", "#   ")
            if h.get("unverified"):
                lines += _wrap(UNVERIFIED_NOTE, "#   ")
            if h.get("link"):
                lines += _wrap(f"More help: {h['link']}", "#   ")
        lines.append(f"{v['name']}=")
    lines += ["", EXAMPLE_END]
    return "\n".join(lines) + "\n"


def merge_block(existing: str, begin: str, end: str, block: str) -> str:
    """Puts `block` between the markers of `existing`, keeping everything outside them; appends it when there are no markers."""
    text = existing.replace("\r\n", "\n")
    i, j = text.find(begin), text.find(end)
    if i != -1 and j > i:
        j = text.find("\n", j)
        j = len(text) if j == -1 else j + 1
        return text[:i] + block + text[j:]
    if text and not text.endswith("\n"):
        text += "\n"
    return text + ("\n" if text.strip() else "") + block


def _write_if_changed(file: Path, text: str) -> bool:
    try:
        if file.read_text(encoding="utf-8").replace("\r\n", "\n") == text:
            return False
    except OSError:
        pass
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(text.encode("utf-8"))
    return True


def sync_example(project: Path) -> tuple[list[Path], list[str]]:
    """Writes the .env.example of every application folder and the .gitignore rules. Returns (files changed, problems). Never writes a value."""
    file = project / pp.REQUIREMENTS_DIR / f"{project.name}-required-env.json"
    if not file.exists():
        return [], []
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
    except ValueError as error:
        return [], [f"{file.name}: not valid JSON ({error})."]
    problems = check(data)
    if problems:
        return [], [f"{file.name}: {p}" for p in problems]
    block = example_block(data["variables"])
    ignore_block = "\n".join([IGNORE_BEGIN, *IGNORE_LINES, IGNORE_END]) + "\n"
    changed: list[Path] = []
    roots = app_roots(project)
    for root in roots:
        target = root / EXAMPLE_FILE
        current = target.read_text(encoding="utf-8") if target.exists() else ""
        if _write_if_changed(target, merge_block(current, EXAMPLE_BEGIN, EXAMPLE_END, block)):
            changed.append(target)
    for folder in dict.fromkeys([project, *roots]):
        target = folder / GITIGNORE_FILE
        current = target.read_text(encoding="utf-8") if target.exists() else ""
        if _write_if_changed(target, merge_block(current, IGNORE_BEGIN, IGNORE_END, ignore_block)):
            changed.append(target)
    return changed, []


def _ignores(lines: list[str], name: str) -> bool:
    """A small .gitignore reading for one top-level file name: the last matching rule wins."""
    import fnmatch
    result = False
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        negate = line.startswith("!")
        pattern = line[1:] if negate else line
        pattern = pattern.lstrip("/")
        if pattern.startswith("**/"):
            pattern = pattern[3:]
        if "/" not in pattern and fnmatch.fnmatchcase(name, pattern):
            result = not negate
    return result


def _example_names(text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in text.splitlines():
        m = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$", line)
        if m:
            out[m.group(1)] = m.group(2).strip().strip("'\"")
    return out


_READS = [
    re.compile(r"""System\.getenv\(\s*["']([A-Z][A-Z0-9_]{2,63})["']"""),
    re.compile(r"""process\.env\.([A-Z][A-Z0-9_]{2,63})\b"""),
    re.compile(r"""process\.env\[\s*["']([A-Z][A-Z0-9_]{2,63})["']"""),
    re.compile(r"""os\.(?:environ\[|environ\.get\(|getenv\()\s*["']([A-Z][A-Z0-9_]{2,63})["']"""),
    re.compile(r"""\$\{([A-Z][A-Z0-9_]{2,63})(?::[^}]*)?\}"""),
]


def undeclared_reads(project: Path, names: set[str]) -> list[str]:
    """Names that application source reads from the environment and the project did not declare (best effort, names only)."""
    cfg = _files_cfg()
    exts, skip, cap = set(cfg["sourceExtensions"]), set(cfg["skipFolders"]) | {".git", pp.STATE_DIR}, cfg["maxScanBytes"]
    ignore = set(help_config()["ignoreEnvNames"]) | names
    seen: set[str] = set()
    for root in app_roots(project):
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in skip and not d.startswith(".")]
            for f in filenames:
                path = Path(dirpath) / f
                if path.suffix.lower() not in exts:
                    continue
                try:
                    if path.stat().st_size > cap:
                        continue
                    text = path.read_text(encoding="utf-8", errors="ignore")
                except OSError:
                    continue
                for rx in _READS:
                    seen.update(m for m in rx.findall(text) if m not in ignore)
    return sorted(seen)


def gate_check(project: Path) -> tuple[list[str], list[str]]:
    """(failures, warnings) of the required-settings rules for a generated project; names only, never a value.
    Fails when a real .env or .env.local sits inside the project, when a declared name is missing from an .env.example or an .env.example holds a value, or
    when the project's .gitignore does not ignore .env. Warns about environment variables the code reads that the project did not declare."""
    failures: list[str] = []
    warnings: list[str] = []
    skip = set(_files_cfg()["skipFolders"]) | {".git"}
    for dirpath, dirnames, filenames in os.walk(project):
        dirnames[:] = [d for d in dirnames if d not in skip]
        for f in filenames:
            if f in REAL_ENV_FILES or (f.startswith(".env.") and f != EXAMPLE_FILE and f not in (".env.sample", ".env.template")):
                failures.append(f"A real settings file is inside the generated project: {(Path(dirpath) / f).relative_to(project).as_posix()}. Remove it; keep values outside the project (Studio keeps them in its own folder) and list names in {EXAMPLE_FILE}.")
    variables = declared(project)
    if not variables:
        return failures, warnings
    names = [v["name"] for v in variables]
    for root in app_roots(project):
        rel = (root / EXAMPLE_FILE).relative_to(project).as_posix()
        try:
            held = _example_names((root / EXAMPLE_FILE).read_text(encoding="utf-8"))
        except OSError:
            failures.append(f"{rel} does not exist: run `python .claude/skills/orkest-core/scripts/required_env.py sync-example --project projects/{project.name}`.")
            continue
        missing = [n for n in names if n not in held]
        if missing:
            failures.append(f"{rel} is missing: {', '.join(missing)}. Run sync-example.")
        filled = [n for n in names if held.get(n)]
        if filled:
            failures.append(f"{rel} gives a value to: {', '.join(filled)}. An example file lists names with empty values only.")
    try:
        lines = (project / GITIGNORE_FILE).read_text(encoding="utf-8").splitlines()
    except OSError:
        lines = []
    if not (_ignores(lines, ".env") and _ignores(lines, ".env.local") and not _ignores(lines, EXAMPLE_FILE)):
        failures.append(f"{GITIGNORE_FILE} of the project must ignore .env and .env.* but not {EXAMPLE_FILE}. Run sync-example.")
    extra = undeclared_reads(project, set(names))
    if extra:
        warnings.append("The code reads environment variables the project did not declare: " + ", ".join(extra) + ". Declare them if the person must fill them in.")
    return failures, warnings


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("command", nargs="?", choices=["check", "sync-example"], default="check",
                    help="check (default): validate the file; sync-example: write .env.example and .gitignore rules in the application folders")
    ap.add_argument("--project", required=True)
    args = ap.parse_args(argv)
    project = Path(args.project)
    file = project / pp.REQUIREMENTS_DIR / f"{project.name}-required-env.json"
    if not file.exists():
        print(f"No required-settings file ({file.name}): nothing declared.")
        return 0
    if args.command == "sync-example":
        changed, problems = sync_example(project)
        for p in problems:
            print(p)
        for c in changed:
            print(f"Wrote {c.relative_to(project).as_posix()}")
        if not problems and not changed:
            print("Already up to date.")
        return 1 if problems else 0
    try:
        problems = check(json.loads(file.read_text(encoding="utf-8")))
    except ValueError as error:
        problems = [f"Not valid JSON ({error})."]
    for p in problems:
        print(f"{file.name}: {p}")
    if not problems:
        print(f"{file.name}: valid.")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
