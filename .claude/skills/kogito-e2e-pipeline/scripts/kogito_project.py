"""
kogito_project.py  --  read-only view of a generated Kogito project, shared by graph_check.py and kogito_quality_gate.py

Layout (`.claude/standards/kogito-implementation.md`): projects/<slug>/backend/ is the Maven project; its
src/main/resources holds the BPMN, DMN, DRL and .wid files, src/main/java the beans and handlers,
src/test/java the tests. Everything is read once. Nothing is executed and nothing is written.
"""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
STANDARD = ROOT / ".claude" / "standards" / "kogito-implementation.md"
BPMN_CHECKER = ROOT / ".claude" / "skills" / "kogito-bpmn" / "scripts" / "check-bpmn.py"

BPMN = "http://www.omg.org/spec/BPMN/20100524/MODEL"
DROOLS = "http://www.jboss.org/drools"
SKIP_DIRS = {"target", "node_modules", ".git", ".idea", ".vscode", ".mvn"}
BPMN_EXTS = {".bpmn", ".bpmn2"}

ACTIVITY_TAGS = {"task", "userTask", "serviceTask", "scriptTask", "businessRuleTask", "sendTask", "receiveTask",
                 "manualTask", "callActivity", "subProcess", "adHocSubProcess", "transaction"}
EVENT_TAGS = {"startEvent", "intermediateCatchEvent", "intermediateThrowEvent", "boundaryEvent", "endEvent"}
GATEWAY_TAGS = {"exclusiveGateway", "inclusiveGateway", "parallelGateway", "eventBasedGateway", "complexGateway"}
DIVERGING_GATEWAYS = {"exclusiveGateway", "inclusiveGateway", "eventBasedGateway"}
EVENT_DEFINITIONS = {"timerEventDefinition": "timer", "signalEventDefinition": "signal", "messageEventDefinition": "message"}
# Annotations that make a class a bean the engine can call (CDI and Spring stereotypes).
BEAN_ANNOTATIONS = re.compile(r"@(?:ApplicationScoped|Singleton|RequestScoped|Dependent|Named|Component|Service|Repository|Configuration)\b")


def q(tag):
    return "{%s}%s" % (BPMN, tag)


def local(element):
    return element.tag.rsplit("}", 1)[-1]


def norm(name: str) -> str:
    """Case/underscore-insensitive identifier key."""
    return re.sub(r"[^a-z0-9]", "", (name or "").lower())


def strip_java_comments(text: str) -> str:
    keep = lambda m: re.sub(r"[^\n]", " ", m.group(0))  # noqa: E731  (line numbers stay stable)
    text = re.sub(r"/\*.*?\*/", keep, text, flags=re.S)
    return re.sub(r"(?<![:\"'])//[^\n]*", keep, text)


class Bpmn:
    """One parsed BPMN file."""

    def __init__(self, path: Path, rel: str):
        self.path, self.rel = path, rel
        self.error: str | None = None
        self.root = None
        try:
            self.root = ET.parse(path).getroot()
        except (ET.ParseError, OSError) as exc:
            self.error = str(exc)
            return
        self.processes = self.root.findall(q("process"))
        self.parents = {child: parent for parent in self.root.iter() for child in parent}

    def elements(self):
        """(process, element) for every element with an id inside a process."""
        for process in (self.processes if self.root is not None else []):
            for el in process.iter():
                if el.get("id") and el is not process:
                    yield process, el

    def ancestors(self, element):
        node = self.parents.get(element)
        while node is not None:
            yield node
            node = self.parents.get(node)


def element_kind(el) -> str:
    """The step implementationType an element realises, or '' when it is plumbing (flows, data, definitions)."""
    tag = local(el)
    if tag == "userTask":
        return "userTask"
    if tag == "serviceTask":
        return "serviceTask"
    if tag == "businessRuleTask":
        return "businessRuleTask"
    if tag == "scriptTask":
        return "scriptTask"
    if tag == "task" and el.get("{%s}taskName" % DROOLS):
        return "customTask"
    if tag == "callActivity":
        return "callActivity"
    if tag == "subProcess":
        return "eventSubProcess" if el.get("triggeredByEvent") == "true" else "subProcess"
    if tag == "adHocSubProcess":
        return "adHocSubProcess"
    if tag in GATEWAY_TAGS:
        return "gateway"
    if tag in EVENT_TAGS:
        for child in el:
            kind = EVENT_DEFINITIONS.get(local(child))
            if kind:
                return f"{kind}Event"
    return ""


class Backend:
    """Source files of projects/<slug>/backend, read once."""

    def __init__(self, project: Path):
        self.project = Path(project)
        self.root = self.project / "backend"
        self.exists = self.root.is_dir()
        self.resources = self.root / "src" / "main" / "resources"
        files = [p for p in self.root.rglob("*") if p.is_file() and not (set(p.relative_to(self.root).parts[:-1]) & SKIP_DIRS)] if self.exists else []
        self.bpmn = [Bpmn(p, self.rel(p)) for p in sorted(files) if p.suffix in BPMN_EXTS and self.resources in p.parents]
        self.drl = [p for p in files if p.suffix == ".drl"]
        self.wid = [p for p in files if p.suffix == ".wid"]
        java = {p: strip_java_comments(p.read_text(encoding="utf-8", errors="replace")) for p in files if p.suffix == ".java"}
        self.test_java = {p: t for p, t in java.items() if "src/test/" in str(p).replace("\\", "/")}
        self.src_java = {p: t for p, t in java.items() if p not in self.test_java}
        pom = self.root / "pom.xml"
        self.pom = pom.read_text(encoding="utf-8", errors="replace") if pom.exists() else None
        props = self.resources / "application.properties"
        self.properties = props.read_text(encoding="utf-8", errors="replace") if props.exists() else ""
        self.surefire = self.root / "target" / "surefire-reports"

    def rel(self, p: Path) -> str:
        return str(p.relative_to(self.root)).replace("\\", "/")

    # ---- model
    def valid_bpmn(self):
        return [b for b in self.bpmn if b.root is not None]

    def process_packages(self) -> dict[str, str]:
        """process id -> drools:packageName ('' when unset)."""
        return {p.get("id", ""): p.get("{%s}packageName" % DROOLS, "") for b in self.valid_bpmn() for p in b.processes}

    def element_index(self) -> dict[str, tuple[Bpmn, object]]:
        index: dict[str, tuple[Bpmn, object]] = {}
        for b in self.valid_bpmn():
            for _, el in b.elements():
                index.setdefault(el.get("id"), (b, el))
        return index

    # ---- java
    def find_class(self, fqn: str) -> tuple[Path, str] | None:
        """The source of a class named by its fully qualified (or simple) name."""
        simple = fqn.rsplit(".", 1)[-1]
        package = fqn.rsplit(".", 1)[0] if "." in fqn else None
        for p, text in self.src_java.items():
            if p.stem != simple:
                continue
            declared = re.search(r"^\s*package\s+([\w.]+)\s*;", text, re.M)
            if package is None or (declared and declared.group(1) == package):
                return p, text
        return None

    @staticmethod
    def has_public_method(text: str, method: str) -> bool:
        return bool(re.search(r"\bpublic\s+(?:static\s+)?(?:final\s+)?[\w<>\[\],.? ]+?\s+%s\s*\(" % re.escape(method), text))

    def handler_registrations(self) -> dict[str, Path]:
        """task name -> file registering a work item handler under that name (DefaultWorkItemHandlerConfig subclasses)."""
        out = {}
        for p, text in self.src_java.items():
            if "DefaultWorkItemHandlerConfig" not in text:
                continue
            for m in re.finditer(r"""\bregister\s*\(\s*"([^"]+)"\s*,""", text):
                out[m.group(1)] = p
        return out

    def application_classes(self) -> list[tuple[Path, str, str]]:
        """(file, class name, @SpringBootApplication annotation text) for each Spring Boot main class."""
        out = []
        for p, text in self.src_java.items():
            m = re.search(r"@SpringBootApplication\b(\([^)]*\))?\s*(?:@\w+(?:\([^)]*\))?\s*)*public\s+class\s+(\w+)", text, re.S)
            if m:
                out.append((p, m.group(2), m.group(1) or ""))
        return out


def scan_packages(annotation: str) -> list[str]:
    """Entries of scanBasePackages = { "a", "b.**" } with the wildcard removed; [] when the attribute is absent."""
    m = re.search(r"scanBasePackages\s*=\s*(\{[^}]*\}|\"[^\"]*\")", annotation)
    if not m:
        return []
    return [e.rstrip(".*").rstrip(".") for e in re.findall(r"\"([^\"]+)\"", m.group(1))]


def package_scanned(package: str, scanned: list[str]) -> bool:
    return any(package == s or package.startswith(s + ".") for s in scanned)


# ------------------------------------------------------------------ the standard
def standard_pins(path: Path = STANDARD) -> dict[str, str]:
    """Version-table rows of the standard, read at run time so no version is written into this tool.

    Keys: kogito, quarkus, springBoot, javaRelease, port. Missing rows are absent from the result."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return {}
    rows = {m.group(1).strip().lower(): m.group(2).strip() for m in re.finditer(r"^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$", text, re.M)}
    pins = {}
    for key, label in (("kogito", "kogito / apache kie"), ("quarkus", "quarkus"), ("springBoot", "spring boot"), ("port", "application port")):
        value = re.match(r"[\w.\-]+", rows.get(label, ""))
        if value:
            pins[key] = value.group(0)
    release = re.search(r"maven\.compiler\.release=(\d+)", rows.get("jdk", ""))
    if release:
        pins["javaRelease"] = release.group(1)
    return pins


def pom_value(pom: str, tag: str) -> str | None:
    m = re.search(r"<%s>\s*([^<\s][^<]*?)\s*</%s>" % (re.escape(tag), re.escape(tag)), pom)
    return m.group(1) if m else None


def pom_runtime(pom: str) -> str | None:
    """'quarkus', 'spring-boot' or None, by the detection rule in the standard."""
    quarkus = "quarkus-bom" in pom or "quarkus-maven-plugin" in pom
    spring = "spring-boot-starter-parent" in pom or "spring-boot-maven-plugin" in pom
    return "quarkus" if quarkus and not spring else "spring-boot" if spring and not quarkus else None
