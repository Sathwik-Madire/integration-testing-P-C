"""The integration options of Camunda 7, Kogito and Temporal, read from configuration/connector-options.json (the one source; Studio reads the same file).

A profile is named as the engine registry names it (`connectorProfile` in .claude/skills/orkest-core/scripts/generation-state/engine.js): camunda7, kogito, temporal. Camunda 8 is not
in the file. Each option has an `id` (what Studio records in the signed choices file) and a `mechanism` (the kind of binding graph_check check [3b] looks for).
No option id is written in a tool: .claude/skills/orkest-core/scripts/tests/test_connector_options.py keeps every other copy equal to this file.

The second half is Camunda 8's: whether a connector element template works with a project's Camunda version, judged only by the `engines.camunda` range the
template declares (the same reading as Studio's marketplace.ts and c8ctl: against the version's templateEngineVersion). A template that declares nothing
is not taken to work.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder


def _file() -> Path:
    return Path(os.environ.get("STUDIO_REPO_ROOT") or Path(__file__).resolve().parents[4]).resolve() / "configuration" / "connector-options.json"


def profile(name: str) -> dict:
    try:
        return json.loads(_file().read_text(encoding="utf-8"))["profiles"][name]
    except (OSError, ValueError, KeyError) as error:
        raise SystemExit(f"Cannot read the '{name}' options from {_file()} ({error}). Restore the file from the repository.")


def option_ids(name: str) -> tuple[str, ...]:
    return tuple(o["id"] for o in profile(name)["options"])


def mechanisms(name: str) -> dict[str, str]:
    """option id -> the binding kind it must produce."""
    return {o["id"]: o["mechanism"] for o in profile(name)["options"]}


def binding_kinds(name: str) -> set[str]:
    """Every binding kind the engine accepts: the options' mechanisms plus the profile's `bindingKinds` (Camunda 7 also binds a plain expression)."""
    return set(mechanisms(name).values()) | set(profile(name).get("bindingKinds", []))


def node_type(name: str) -> str:
    """The requirements-graph node type whose steps the person chooses for (connector, integration or activity)."""
    return profile(name)["nodeTypes"][0]


def badge_options(name: str) -> list[dict]:
    """The badge-only vocabulary of an engine (`badgeProfiles`, Camunda 8): options with a `match` on the step's zeebe:taskDefinition type or template; not choices."""
    try:
        return json.loads(_file().read_text(encoding="utf-8"))["badgeProfiles"][name]["options"]
    except (OSError, ValueError, KeyError) as error:
        raise SystemExit(f"Cannot read the '{name}' badge options from {_file()} ({error}). Restore the file from the repository.")


def connector_task_prefixes(name: str) -> tuple[str, ...]:
    """The job-type prefixes that only a connector or the AI Agent template owns (a task with such a type must carry its element template)."""
    return tuple(p for o in badge_options(name) if o["mechanism"] in ("connector", "agent") for p in o.get("match", {}).get("taskTypePrefixes", []))


# ---------------------------------------------------------------- Camunda 8: element templates and the project's Camunda version
_VERSIONS_FILE = _SKILLS / "camunda-e2e-pipeline" / "scripts" / "camunda-versions.json"
_COMPARATOR = re.compile(r"^(\^|~|>=|<=|>|<|=)?v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$")
_SKIPPED_FOLDERS = {"node_modules", "target", "dist", "build", ".git", ".venv", "versions"}


def declared_range(template) -> str | None:
    """The `engines.camunda` range a template declares, or None."""
    engines = template.get("engines") if isinstance(template, dict) else None
    value = engines.get("camunda") if isinstance(engines, dict) else None
    return value.strip() if isinstance(value, str) and value.strip() else None


def _comparator_holds(comparator: str, have: tuple[int, int, int]) -> bool:
    m = _COMPARATOR.match(comparator)
    if not m:
        return comparator == "*"
    major, minor, patch = (None if p is None or p in ("x", "X", "*") else int(p) for p in m.groups()[1:])
    low = (major, minor or 0, 0 if minor is None else patch or 0)
    # The first version after everything the written (possibly shortened) version stands for.
    after = (low[0] + 1, 0, 0) if minor is None else (low[0], low[1] + 1, 0) if patch is None else (low[0], low[1], low[2] + 1)
    op = m.group(1)
    if op == "^":
        return low <= have < ((low[0] + 1, 0, 0) if low[0] > 0 else (0, low[1] + 1, 0))
    if op == "~":
        return low <= have < ((low[0] + 1, 0, 0) if minor is None else (low[0], low[1] + 1, 0))
    if op == ">=":
        return have >= low
    if op == ">":
        return have >= after
    if op == "<":
        return have < low
    if op == "<=":
        return have < after
    return low <= have < after


def engine_holds(declared: str | None, camunda: str) -> bool:
    """Whether a declared range such as "^8.9" holds for a Camunda version such as "8.9". A missing range, or a form not understood, does not hold."""
    if not declared:
        return False
    try:
        rows = json.loads(_VERSIONS_FILE.read_text(encoding="utf-8"))["versions"]
    except (OSError, ValueError, KeyError):
        rows = []
    exact = next((r.get("templateEngineVersion") for r in rows if r.get("id") == camunda), None) or camunda
    m = re.match(r"^(\d+)\.(\d+)(?:\.(\d+))?", exact)
    if not m:
        return False
    have = (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))
    for part in declared.split("||"):
        comparators = re.sub(r"(\^|~|>=|<=|>|<|=)\s+", r"\1", part.strip()).split()
        if comparators and all(_comparator_holds(c, have) for c in comparators):
            return True
    return False


def c8ctl_cache_file() -> Path:
    """The element template cache `c8ctl element-template sync` writes (the same folder rule as c8ctl itself)."""
    base = os.environ.get("C8CTL_DATA_DIR")
    if not base:
        home = Path.home()
        if sys.platform == "win32":
            base = Path(os.environ.get("APPDATA") or home / "AppData" / "Roaming") / "c8ctl"
        elif sys.platform == "darwin":
            base = home / "Library" / "Application Support" / "c8ctl"
        else:
            base = Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config") / "c8ctl"
    return Path(base) / "element-templates" / "templates.json"


def _read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _templates_in(data) -> list[dict]:
    return [t for t in (data if isinstance(data, list) else [data]) if isinstance(t, dict) and isinstance(t.get("id"), str)]


def _project_templates(project: Path) -> list[dict]:
    """The project's own element templates: every JSON file under a folder named element-templates."""
    found = []
    for folder, folders, files in os.walk(project):
        folders[:] = [f for f in folders if f not in _SKIPPED_FOLDERS]
        if "element-templates" in Path(folder).relative_to(project).parts:
            for name in files:
                if name.endswith(".json"):
                    found += _templates_in(_read_json(Path(folder) / name))
    return found


def _builtin_listed(library: Path) -> dict[str, list]:
    """The built-in connectors Studio listed for the project (template id -> the versions that work with its Camunda version)."""
    data = _read_json(library / "_candidates.json")
    listed = data.get("builtin") if isinstance(data, dict) else None
    return {e["templateId"]: e.get("versions") or [] for e in listed or [] if isinstance(e, dict) and isinstance(e.get("templateId"), str)}


def connector_version_findings(project: Path, used: list[tuple[str, str, object]], camunda: str, library: Path) -> tuple[list[str], list[str]]:
    """(errors, warnings) for the templates a project uses, each given as (where, template id, template version). The template is looked for in
    Studio's copy for the project, in the project's own element-templates folders, in Studio's list of built-in connectors and in c8ctl's cache."""
    errors: list[str] = []
    warnings: list[str] = []
    own = _project_templates(project)
    listed = _builtin_listed(library)
    cache: list[dict] | None = None
    seen: set = set()
    for where, template_id, version in used:
        if (template_id, str(version)) in seen:
            continue
        seen.add((template_id, str(version)))
        copy = _read_json(library / f"{template_id}.json") if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", template_id) else None

        def same(t, template_id=template_id, version=version):
            return t.get("id") == template_id and str(t.get("version")) == str(version)

        found = next((t for t in [*_templates_in(copy), *own] if same(t)), None)
        if found is None:
            if str(version) in [str(v) for v in listed.get(template_id, [])]:
                continue
            if cache is None:
                cache = _templates_in(_read_json(c8ctl_cache_file()) or [])
            found = next((t for t in cache if same(t)), None)
        named = f"{template_id} version {version}"
        if found is None:
            warnings.append(f"{where}: could not check {named} against Camunda {camunda}: its template file was not found on this computer (run c8ctl element-template sync)")
            continue
        declared = declared_range(found)
        if declared is None:
            errors.append(f"{where}: {named} declares no Camunda version (engines.camunda), so it cannot be used for Camunda {camunda}; use a template that declares it, or add it to your own template")
        elif not engine_holds(declared, camunda):
            errors.append(f"{where}: {named} is for Camunda {declared}, not Camunda {camunda}; use a version that fits (c8ctl element-template info <id> --engine-version), and if the person chose this one ask them to choose again in Studio")
    return errors, warnings


def recorded_choice_problems(choices: dict, camunda: str, library: Path) -> list[str]:
    """The person's recorded connector picks that Studio's copy for this project no longer covers. Studio copies and lists only what works with the
    project's Camunda version, so a pick missing from it (or held at another version) has to be chosen again. Nothing is judged without that copy."""
    if not library.is_dir():
        return []
    listed = _builtin_listed(library)
    problems = []
    for node, entry in choices.items():
        if not isinstance(entry, dict) or entry.get("decision") != "user" or entry.get("source") not in ("orkest", "hub", "marketplace", "builtin"):
            continue
        template_id, version = str(entry.get("templateId")), entry.get("templateVersion")
        if entry["source"] == "builtin":
            if listed and version not in listed.get(template_id, []):
                problems.append(f"{node}: {template_id} version {version} is not among the built-in connectors that work with Camunda {camunda}")
            continue
        copy = _read_json(library / f"{template_id}.json")
        if not isinstance(copy, dict) or not engine_holds(declared_range(copy), camunda):
            problems.append(f"{node}: {template_id} is not among Studio's templates that work with Camunda {camunda}")
        elif copy.get("version") != version:
            problems.append(f"{node}: Studio now holds version {copy.get('version')} of {template_id}, not the chosen version {version}")
    return problems
