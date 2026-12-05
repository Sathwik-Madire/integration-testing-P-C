"""Shared helpers for the Orkest-Migrate tools: namespaces, identity, hashing, JSON I/O, findings."""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import tempfile
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import project_paths as pp  # noqa: E402
from urllib.parse import urlsplit

TOOL_VERSION = "orkest-migrate-0.1.0"
PACKAGE_ROOT = Path(__file__).resolve().parents[5]  # repository root (.claude/skills/migrate-pipeline/scripts/c7c8/common.py)
VERSIONS_FILE = _SKILLS / "camunda-e2e-pipeline" / "scripts" / "camunda-versions.json"


def configure_stdio() -> None:
    """Make stdout/stderr UTF-8 (undecodable text replaced) so printing non-ASCII finding text
    never raises UnicodeEncodeError on a cp1252 Windows console. Call first in every CLI main()."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure:
            reconfigure(encoding="utf-8", errors="replace")


def tools_home() -> Path:
    """Where downloaded helper tools live: $ORKEST_HOME, else <repo>/.tools if the repository is writable,
    else ~/.cache/orkest-migrate/.tools."""
    env = os.environ.get("ORKEST_HOME")
    if env:
        return Path(env)
    if os.access(PACKAGE_ROOT, os.W_OK):
        return PACKAGE_ROOT / ".tools"
    return Path.home() / ".cache" / "orkest-migrate" / ".tools"

SLUG_MAX_LENGTH = 48
SCHEMA_VERSION = "1.0"


def _versions_table() -> dict:
    return json.loads(VERSIONS_FILE.read_text(encoding="utf-8"))


# The Camunda 8 versions a migration can target, and the default, come from the one version table.
DEFAULT_TARGET = _versions_table()["default"]
SUPPORTED_TARGETS = tuple(v["id"] for v in _versions_table()["versions"] if v.get("migration"))


def app_stack(target: str) -> dict:
    """The stack of the application written for `target` (the `migration` block of its row in the version table).
    A value the row does not record (8.8 and 8.10 record only the converter) comes from the default row."""
    rows = {v["id"]: v for v in _versions_table()["versions"]}
    if target not in SUPPORTED_TARGETS:
        raise SystemExit(f"ERROR: unsupported target '{target}'. Supported: {', '.join(SUPPORTED_TARGETS)}")
    fallback = rows[DEFAULT_TARGET]["migration"]
    own = rows[target]["migration"]
    return {key: own[key] if own[key] is not None else fallback[key] for key in own if key not in ("verified", "evidence")}

NS = {
    "bpmn": "http://www.omg.org/spec/BPMN/20100524/MODEL",
    "bpmndi": "http://www.omg.org/spec/BPMN/20100524/DI",
    "dc": "http://www.omg.org/spec/DD/20100524/DC",
    "di": "http://www.omg.org/spec/DD/20100524/DI",
    "camunda": "http://camunda.org/schema/1.0/bpmn",
    "zeebe": "http://camunda.org/schema/zeebe/1.0",
    "modeler": "http://camunda.org/schema/modeler/1.0",
    "xsi": "http://www.w3.org/2001/XMLSchema-instance",
    "conversion": "http://camunda.org/schema/conversion/1.0",
}
CAMUNDA_DMN_NS = "http://camunda.org/schema/1.0/dmn"
DMN13_NS = "https://www.omg.org/spec/DMN/20191111/MODEL/"
DMN_LEGACY_NS = {
    "http://www.omg.org/spec/DMN/20151101/dmn.xsd": "1.1",
    "http://www.omg.org/spec/DMN/20180521/MODEL/": "1.2",
    DMN13_NS: "1.3",
}
DMNDI13_NS = "https://www.omg.org/spec/DMN/20191111/DMNDI/"
# DMN 1.3 has its OWN diagram-common namespace; the BPMN one (NS["dc"]) makes the Camunda 8 broker reject the whole DMN
DMNDC13_NS = "http://www.omg.org/spec/DMN/20180521/DC/"

BPMN_SUFFIXES = (".bpmn", ".bpmn20.xml")
DMN_SUFFIXES = (".dmn", ".dmn11.xml")
SKIP_DIRS = {"node_modules", "target", "build", "dist", ".git", ".idea", ".gradle", ".venv", "venv",
             "__pycache__", ".mvn", ".camunda-migration", pp.STATE_DIR}

_GENERIC_NAME = re.compile(r"^(?:workflow|project|application|app|process|demo|example)(?:[-_ ]*v?\d+)?$", re.I)


def q(prefix: str, local: str) -> str:
    """Clark-notation tag, e.g. q('bpmn', 'process') -> '{http://...}process'."""
    return f"{{{NS[prefix]}}}{local}"


def local_name(tag) -> str:
    return tag.split("}", 1)[1] if isinstance(tag, str) and "}" in tag else str(tag)


def ns_of(tag) -> str:
    return tag[1:].split("}", 1)[0] if isinstance(tag, str) and tag.startswith("{") else ""


def slugify(value: str) -> str:
    """Same algorithm as engine.js (.claude/skills/orkest-core/scripts/tests/test_slug_parity.py checks it): NFKD, strip accents, kebab-case, max 48 chars."""
    text = unicodedata.normalize("NFKD", str(value or ""))
    text = "".join(ch for ch in text if not unicodedata.combining(ch)).lower()
    slug = re.sub(r"[^a-z0-9]+", "-", text).strip("-")[:SLUG_MAX_LENGTH].rstrip("-")
    return slug


def is_generic_name(name: str) -> bool:
    return bool(_GENERIC_NAME.fullmatch((name or "").strip()))


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read_json(path: Path, label: str = "file"):
    path = Path(path)
    if not path.is_file():
        raise SystemExit(f"ERROR: {label} not found: {path}")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise SystemExit(f"ERROR: {label} is not valid JSON ({path}): {e}")


def write_json(path: Path, data) -> None:
    """Atomic JSON write (temp file + replace)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name, dir=path.parent)
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, path)


def iter_files(root: Path):
    """Yield files under root (or root itself), skipping build/vendor directories, sorted for determinism."""
    root = Path(root)
    if root.is_file():
        yield root
        return
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        for name in sorted(filenames):
            yield Path(dirpath) / name


def target_tuple(target: str) -> tuple[int, int]:
    major, minor = str(target).split(".")[:2]
    return int(major), int(minor)


def at_least(target: str, version: str) -> bool:
    return target_tuple(target) >= target_tuple(version)


# The first Camunda 8 version that supports a feature a migration depends on (`migrationFeatureSince` in camunda-versions.json), so no version is written in the code.
FEATURE_SINCE: dict[str, str] = _versions_table()["migrationFeatureSince"]


def since(feature: str) -> str:
    """The first Camunda 8 version with this feature, e.g. since("taskListener")."""
    return FEATURE_SINCE[feature]


def before(feature: str) -> str:
    """The newest supported target that still lacks the feature (falls back to the feature's own version when every target has it)."""
    below = [t for t in SUPPORTED_TARGETS if not at_least(t, since(feature))]
    return max(below, key=target_tuple) if below else since(feature)


def supports(target: str, feature: str) -> bool:
    return at_least(target, since(feature))


def normalize_target(target: str | None) -> str:
    t = (target or DEFAULT_TARGET).strip()
    t = ".".join(t.split(".")[:2])
    if t not in SUPPORTED_TARGETS:
        raise SystemExit(f"ERROR: unsupported target '{target}'. Supported: {', '.join(SUPPORTED_TARGETS)}")
    return t


LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")


def require_local(url: str) -> str:
    """The address of an engine or cluster, if it is this machine. Anything else is refused, so a run never writes to a
    shared Camunda 7 engine or Camunda 8 cluster. A person who really means it sets ORKEST_ALLOW_REMOTE_CLUSTER=1."""
    host = (urlsplit(url).hostname or "").lower()
    if host not in LOCAL_HOSTS and os.environ.get("ORKEST_ALLOW_REMOTE_CLUSTER") != "1":
        raise SystemExit(f"ERROR: only a local engine or cluster is used here, not '{host or url}'. "
                         "Set ORKEST_ALLOW_REMOTE_CLUSTER=1 to use another address on purpose.")
    return url


class Project:
    """Paths of one migration project directory (see docs/migration-architecture.md §3)."""

    def __init__(self, root: Path):
        self.root = Path(root)
        self.slug = self.root.name

    @property
    def snapshot(self) -> Path:
        return self.root / "c7-source"

    @property
    def migration(self) -> Path:
        return self.root / "migration"

    @property
    def resources(self) -> Path:
        return self.root / pp.RESOURCES_DIR

    @property
    def app(self) -> Path:
        return self.root / "app"

    @property
    def inventory(self) -> Path:
        return self.migration / f"{self.slug}-c7-inventory.json"

    @property
    def bindings(self) -> Path:
        return self.migration / f"{self.slug}-migration-bindings.json"

    @property
    def converter_dir(self) -> Path:
        return self.migration / "converter"


def require_project(project: "Project", need_inventory: bool = True) -> "Project":
    """Stop with a plain message when the folder is not a migration project (missing; run_checks and readiness need only the folder), instead of crashing or creating folders under a wrong path."""
    if not project.root.is_dir() or (need_inventory and not project.inventory.is_file()):
        raise SystemExit(f"ERROR: {project.root} is not a migration project: {project.inventory.name} was not found in {project.migration}. "
                         "Pass the --project folder that c7_inventory.py created.")
    return project


class Findings:
    """Accumulates findings with stable ids F0001, F0002, ..."""

    SEVERITIES = ("INFO", "REVIEW", "WARNING", "TASK", "BLOCKER")

    def __init__(self, start: int = 1, prefix: str = "F"):
        self.items: list[dict] = []
        self._next = start
        self._prefix = prefix
        self._seen: set[tuple] = set()

    def add(self, severity: str, category: str, message: str, *, node_id: str | None = None,
            file: str | None = None, line: int | None = None, auto_fix: bool = False,
            target: str | None = None, source: str = "inventory", element_id: str | None = None,
            process_id: str | None = None) -> dict | None:
        assert severity in self.SEVERITIES, severity
        key = (category, node_id, element_id, message)
        if key in self._seen:
            return None
        self._seen.add(key)
        item = {
            "id": f"{self._prefix}{self._next:04d}",
            "severity": severity,
            "category": category,
            "nodeId": node_id,
            "processId": process_id,
            "elementId": element_id,
            "file": file,
            "line": line,
            "message": message,
            "autoFix": auto_fix,
            "target": target,
            "source": source,
        }
        self._next += 1
        self.items.append(item)
        return item


def long_path(p) -> Path:
    """Windows: paths over 260 characters fail with WinError 3/206 unless they carry the extended prefix (deep Maven repositories).
    Other platforms: unchanged."""
    p = Path(p)
    if os.name != "nt":
        return p
    s = str(p.resolve())
    if s.startswith('\\\\?\\'):
        return Path(s)
    return Path('\\\\?\\UNC\\' + s[2:]) if s.startswith('\\\\') else Path('\\\\?\\' + s)


def parse_safe(path, remove_blank_text: bool = False):
    """Parses a model from a project that may not be trusted: no entities, no network, no size-limit override."""
    from lxml import etree

    parser = etree.XMLParser(remove_blank_text=remove_blank_text, resolve_entities=False, no_network=True, load_dtd=False, huge_tree=False)
    return etree.parse(str(path), parser)
