"""
c7_project.py  --  read-only view of a generated Camunda 7 project, shared by graph_check.py, bpmn_quality_gate.py and pega_coverage.py

Layout (`.claude/standards/camunda7-bpmn.md`): projects/<slug>/backend/ is the Maven project; the embedded engine deploys
src/main/resources/processes/*.bpmn, dmn/*.dmn and forms/*.form; src/main/java holds the delegate beans and the external-task
workers, src/test/java the tests. Source scanning is identifier- and idiom-based: a check fails only on evidence of a gap.
Nothing is executed here except `run_camunda_tool`, which calls the bundled camunda-tool.mjs on one model.
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

ROOT = Path(__file__).resolve().parents[4]
TOOL_DIR = Path(__file__).resolve().parent
CAMUNDA_TOOL = _SKILLS / "camunda7-bpmn" / "scripts" / "camunda-tool.mjs"

BPMN = "http://www.omg.org/spec/BPMN/20100524/MODEL"
DMN = "https://www.omg.org/spec/DMN/20191111/MODEL/"
CAM = "http://camunda.org/schema/1.0/bpmn"
SKIP_DIRS = {"target", "node_modules", ".git", ".idea", ".vscode", ".mvn"}

ACTIVITY_TAGS = {"task", "userTask", "serviceTask", "scriptTask", "businessRuleTask", "sendTask", "receiveTask",
                 "manualTask", "callActivity", "subProcess", "adHocSubProcess", "transaction"}
GATEWAY_TAGS = {"exclusiveGateway", "inclusiveGateway", "parallelGateway", "eventBasedGateway", "complexGateway"}
DIVERGING_GATEWAYS = {"exclusiveGateway", "inclusiveGateway", "eventBasedGateway"}
# Implicit objects of a JUEL expression; the first name of `${execution.setVariable(..)}` is not a bean.
IMPLICIT_OBJECTS = {"execution", "task", "processInstance", "authenticatedUserId", "caseExecution", "variableScope", "externalTask",
                    "true", "false", "null", "not", "empty"}


def q(tag):
    return "{%s}%s" % (BPMN, tag)


def cam(el, attr):
    return el.get("{%s}%s" % (CAM, attr), "")


def local(element):
    return element.tag.rsplit("}", 1)[-1]


def strip_java_comments(text: str) -> str:
    keep = lambda m: re.sub(r"[^\n]", " ", m.group(0))  # noqa: E731  (line numbers stay stable)
    text = re.sub(r"/\*.*?\*/", keep, text, flags=re.S)
    return re.sub(r"(?<![:\"'])//[^\n]*", keep, text)


def decap(name: str) -> str:
    return name[:1].lower() + name[1:]


class Bpmn:
    """One parsed BPMN file."""

    def __init__(self, path: Path, rel: str):
        self.path, self.rel = path, rel
        self.error: str | None = None
        self.root = None
        self.processes: list = []
        try:
            self.root = ET.parse(path).getroot()
        except (ET.ParseError, OSError) as exc:
            self.error = str(exc)
            return
        self.processes = self.root.findall(q("process"))
        self.parents = {child: parent for parent in self.root.iter() for child in parent}

    def elements(self):
        """(process, element) for every element with an id inside a process (flows included)."""
        for process in self.processes:
            for el in process.iter():
                if el.get("id") and el is not process:
                    yield process, el

    def ancestors(self, element):
        node = self.parents.get(element)
        while node is not None:
            yield node
            node = self.parents.get(node)


def element_kind(el) -> str:
    """The step implementationType an element realises, or '' when it is plumbing (flows, events, definitions)."""
    tag = local(el)
    if tag in ("userTask", "serviceTask", "businessRuleTask", "scriptTask", "sendTask", "callActivity"):
        return tag
    if tag in ("subProcess", "adHocSubProcess", "transaction"):
        return "subProcess"
    return "gateway" if tag in GATEWAY_TAGS else ""


CONNECT_IDS = ("http-connector", "soap-http-connector")
MAIL_IDS = ("mail-send", "mail-poll", "mail-delete")
MAIL_SEND_ID = MAIL_IDS[0]  # the one mail connector that sends; its step is a bpmn:sendTask, the receiving ones stay service tasks


def connector_id(el) -> str:
    """The camunda:connectorId of a Camunda Connect step (camunda:connector in its extensionElements), or ''."""
    for ext in el:
        if local(ext) == "extensionElements":
            for c in ext:
                if local(c) == "connector":
                    for part in c:
                        if local(part) == "connectorId":
                            return (part.text or "").strip()
    return ""


def implementation(el) -> tuple[str, str] | None:
    """How a service-like element is implemented: ('delegate', bean) | ('external-task', topic) | ('class', fqcn) | ('expression', text)
    | ('connect', connectorId) for Camunda Connect (http-connector, soap-http-connector) | ('mail', connectorId) for the community mail connector (mail-*)."""
    cid = connector_id(el)
    if cid:
        return ("mail" if cid.startswith("mail-") else "connect", cid)
    de, ex, cls = cam(el, "delegateExpression"), cam(el, "expression"), cam(el, "class")
    if cam(el, "type") == "external":
        return ("external-task", cam(el, "topic"))
    if de:
        m = re.fullmatch(r"\$\{\s*([A-Za-z_]\w*)\s*\}", de.strip())
        return ("delegate", m.group(1) if m else de.strip())
    if cls:
        return ("class", cls)
    if ex:
        return ("expression", ex.strip())
    return None


def delegate_refs(bpmn: Bpmn):
    """(element, attribute, value) for every delegateExpression, class and expression an activity or a listener names."""
    for proc in bpmn.processes:
        for el in proc.iter():
            listener = el.tag in ("{%s}taskListener" % CAM, "{%s}executionListener" % CAM)
            for attr in ("delegateExpression", "class", "expression"):
                value = el.get(attr, "") if listener else cam(el, attr)
                if value:
                    yield el, attr, value.strip()


def text_of(el) -> str:
    return " ".join("".join(el.itertext()).split()) if el is not None else ""


def documentation(el) -> str:
    return " ".join(text_of(d) for d in el.findall(q("documentation")))


def is_stub(el) -> bool:
    for prop in el.iter("{%s}property" % CAM):
        if prop.get("name") == "stub" and (prop.get("value") or "").strip().lower() == "true":
            return True
    return False


_ANN = r"(?:\s*@\w+(?:\([^)]*\))?)*"
_COMPONENT = re.compile(r"@(?:Component|Service|Named|Repository)\b(?:\s*\(([^)]*)\))?" + _ANN +
                        r"\s*(?:(?:public|protected|private|final|static|abstract)\s+)*(?:class|record)\s+(\w+)")
_BEAN = re.compile(r"@Bean\b(?:\s*\(([^)]*)\))?" + _ANN + r"\s*(?:(?:public|protected|private|final|static)\s+)*[\w<>\[\],.? ]+?\s+(\w+)\s*\(")
_TOPIC = re.compile(r"""(?:@ExternalTaskSubscription\s*\(\s*(?:(?:value|topicName)\s*=\s*)?|\.subscribe\(\s*|\.topic\(\s*|\.put\(\s*|\.register\(\s*|topicName\s*=\s*)"([^"]+)\"""")
_SUBSCRIPTION = re.compile(r"""@ExternalTaskSubscription\s*\(\s*(?:(?:value|topicName)\s*=\s*)?"([^"]+)\"""")


def _names(args: str | None) -> list[str]:
    return re.findall(r'"([^"]+)"', args or "")


class Backend:
    """Source files of projects/<slug>/backend, read once."""

    def __init__(self, project: Path):
        self.project = Path(project)
        self.root = self.project / "backend"
        self.exists = self.root.is_dir()
        self.resources = self.root / "src" / "main" / "resources"
        files = [p for p in self.root.rglob("*") if p.is_file() and not (set(p.relative_to(self.root).parts[:-1]) & SKIP_DIRS)] if self.exists else []
        self.bpmn = [Bpmn(p, self.rel(p)) for p in sorted(files) if p.suffix == ".bpmn" and self.resources in p.parents]
        self.dmn_files = [p for p in sorted(files) if p.suffix == ".dmn" and self.resources in p.parents]
        self.form_files = [p for p in sorted(files) if p.suffix == ".form" and self.resources in p.parents]
        java = {p: strip_java_comments(p.read_text(encoding="utf-8", errors="replace")) for p in files if p.suffix == ".java"}
        self.test_java = {p: t for p, t in java.items() if "src/test/" in str(p).replace("\\", "/")}
        self.src_java = {p: t for p, t in java.items() if p not in self.test_java}
        self.config = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in files
                                if self.resources in p.parents and p.suffix in (".yaml", ".yml", ".properties"))
        self.surefire = self.root / "target" / "surefire-reports"

    def rel(self, p: Path) -> str:
        return str(p.relative_to(self.root)).replace("\\", "/")

    # ---- models
    def valid_bpmn(self):
        return [b for b in self.bpmn if b.root is not None]

    def element_index(self) -> dict:
        """id -> (Bpmn, element) for every process and every element with an id."""
        index: dict = {}
        for b in self.valid_bpmn():
            for p in b.processes:
                index.setdefault(p.get("id"), (b, p))
            for _, el in b.elements():
                index.setdefault(el.get("id"), (b, el))
        return index

    def decisions(self) -> dict[str, tuple[Path, ET.Element]]:
        """decision id -> (file, decision element) over every readable DMN file."""
        out = {}
        for p in self.dmn_files:
            try:
                root = ET.parse(p).getroot()
            except (ET.ParseError, OSError):
                continue
            for d in root.iter():
                if local(d) == "decision" and d.get("id"):
                    out.setdefault(d.get("id"), (p, d))
        return out

    def forms(self) -> set[str]:
        """Form ids: the file name stem and the `id` the JSON declares."""
        out = set()
        for p in self.form_files:
            out.add(p.stem)
            try:
                form_id = json.loads(p.read_text(encoding="utf-8")).get("id")
            except (OSError, ValueError, AttributeError):
                form_id = None
            if form_id:
                out.add(form_id)
        return out

    # ---- java
    def beans(self) -> dict[str, Path]:
        """Spring bean name -> file, from @Component/@Service/@Named (class name decapitalised when unnamed) and @Bean methods."""
        out: dict[str, Path] = {}
        for p, text in self.src_java.items():
            for m in _COMPONENT.finditer(text):
                for name in _names(m.group(1))[:1] or [decap(m.group(2))]:
                    out.setdefault(name, p)
            for m in _BEAN.finditer(text):
                for name in _names(m.group(1)) or [m.group(2)]:
                    out.setdefault(name, p)
        return out

    def topics(self) -> dict[str, Path]:
        """External-task topic -> file registering a handler for it."""
        out: dict[str, Path] = {}
        for p, text in self.src_java.items():
            for m in _SUBSCRIPTION.finditer(text):
                out.setdefault(m.group(1), p)
            if "ExternalTask" in text:
                for m in _TOPIC.finditer(text):
                    out.setdefault(m.group(1), p)
        return out

    def find_class(self, fqn: str) -> tuple[Path, str] | None:
        simple = fqn.rsplit(".", 1)[-1]
        package = fqn.rsplit(".", 1)[0] if "." in fqn else None
        for p, text in self.src_java.items():
            if p.stem != simple:
                continue
            declared = re.search(r"^\s*package\s+([\w.]+)\s*;", text, re.M)
            if package is None or (declared and declared.group(1) == package):
                return p, text
        return None

    def test_source(self, cls: str) -> str | None:
        return next((t for p, t in self.test_java.items() if p.stem == cls.rsplit(".", 1)[-1]), None)

    # ---- results
    def surefire_results(self) -> dict[tuple[str, str], str] | None:
        """{(classname, testcase): 'passed'|'failed'|'skipped'} from target/surefire-reports, None when there are none."""
        files = sorted(self.surefire.glob("TEST-*.xml")) if self.surefire.is_dir() else []
        if not files:
            return None
        return junit_results(files)


def junit_results(files) -> dict[tuple[str, str], str]:
    results: dict[tuple[str, str], str] = {}
    for f in files:
        try:
            root = ET.parse(f).getroot()
        except ET.ParseError:
            continue
        for case in root.iter("testcase"):
            bad = any(c.tag in ("failure", "error") for c in case)
            results[(case.get("classname", ""), case.get("name", ""))] = "failed" if bad else "skipped" if case.find("skipped") is not None else "passed"
    return results


def scenario_statuses(results, cls: str, method: str | None) -> list[str]:
    """Statuses of the test cases a scenario names (a class, or one method including parameterised runs)."""
    return [st for (c, m), st in results.items()
            if (c == cls or c.endswith("." + cls)) and (not method or m == method or m.startswith(method + "["))]


# ------------------------------------------------------------------ the bundled Node tool
def toolchain_problem() -> str | None:
    """Why camunda-tool.mjs cannot run here, or None when it can."""
    if shutil.which("node") is None:
        return "node is not on PATH, so camunda-tool.mjs cannot run (install Node.js 18 or newer)"
    if not CAMUNDA_TOOL.is_file():
        return f"{CAMUNDA_TOOL} is missing"
    if not (TOOL_DIR / "node_modules" / "bpmn-moddle").is_dir():
        return f"the node dependencies of tools/camunda7 are not installed: run `npm install` in {TOOL_DIR}"
    return None


LAYOUT_AUDIT = _SKILLS / "camunda-bpmn" / "scripts" / "bpmn-layout-audit.mjs"


def run_layout_audit(model: Path) -> tuple[list[str], str | None]:
    """Runs .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs (labels on lines, overlapping or too close lines, lines through shapes, shared gateway exits) and
    returns (error lines, failure). A run that printed no `Result:` line is a failed toolchain, never a pass."""
    if shutil.which("node") is None:
        return [], "node is not on PATH, so the layout audit cannot run"
    if not LAYOUT_AUDIT.is_file():
        return [], f"{LAYOUT_AUDIT} is missing"
    res = subprocess.run(["node", str(LAYOUT_AUDIT), str(model)], capture_output=True, text=True, encoding="utf-8", errors="replace")
    out = res.stdout.splitlines()
    if not any(line.startswith("Result:") for line in out):
        return [], f"the layout audit gave no verdict (exit {res.returncode}): {(res.stderr or res.stdout).strip()[:300]}"
    return [line.strip() for line in out if line.startswith("ERROR ")], None


def run_camunda_tool(command: str, model: Path) -> tuple[list[str], list[str], str | None]:
    """Runs `camunda-tool.mjs validate|lint <model>` and returns (errors, warnings, toolchain_failure).

    The tool exits 1 for an invalid model, and for lint also for warnings, and Node exits 1 on a crash too, so the verdict
    comes from its printed lines: a run that printed no verdict line is a failed toolchain, never a pass."""
    problem = toolchain_problem()
    if problem:
        return [], [], problem
    res = subprocess.run(["node", str(CAMUNDA_TOOL), command, str(model)], capture_output=True, text=True, encoding="utf-8", errors="replace")
    out = res.stdout.splitlines()
    errors: list[str] = []
    warnings: list[str] = []
    if command == "validate":
        if any(line.startswith("VALID:") for line in out) and res.returncode == 0:
            warnings = [line.strip()[1:].strip() for line in out if line.strip().startswith("!")]
            return errors, warnings, None
        if any(line.startswith(("INVALID:", "Missing layout", "Overlapping shapes")) for line in out):
            return [line.strip() for line in out if line.strip()], [], None
        return [], [], f"camunda-tool validate gave no verdict (exit {res.returncode}): {(res.stderr or res.stdout).strip()[:300]}"
    if any(line.startswith(("Found ", "No problems found")) for line in out):
        for line in out:
            m = re.match(r"\s*\[(ERROR|WARN)\]\s*(.*)", line)
            if m:
                (errors if m.group(1) == "ERROR" else warnings).append(m.group(2))
        return errors, warnings, None
    return [], [], f"camunda-tool lint gave no verdict (exit {res.returncode}): {(res.stderr or res.stdout).strip()[:300]}"
