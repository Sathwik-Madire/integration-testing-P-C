#!/usr/bin/env python3
"""
pega_migration_report.py  --  what from the Pega project was migrated into the Camunda workflow, and how it performs on the chosen runtime.

Writes projects/<slug>/<slug>-pega-migration-report.json (schemaVersion 1). Studio shows it in the "Migration report" tab, only on the last stage of a Pega project (what was moved from Pega to Camunda, never before the end).
Nothing is guessed: every number comes from a file the pipeline already wrote, and what is missing is said in plain words.

Inputs (all read-only; the report records the sha256 of each so a changed input makes the report stale):
  graph      BRD/<slug>/pega-graph.json (+ pega-operational-facts.json beside it: facts a person or document supplied)
  matrix     projects/<slug>/requirements/<slug>-pega-mapping.json   (Pega element -> Camunda element, status)
  bindings   projects/<slug>/requirements/<slug>-design-bindings.json (testScenarios)
  models     Camunda 8: projects/<slug>/resources/*.bpmn   Camunda 7: projects/<slug>/backend/src/main/resources
  runs       <slug>-scenario-run-report.json (real runs on the local Camunda Run), <slug>-test-results.json (Camunda 8 process tests),
             backend/target/surefire-reports (Camunda 7 tests)

Usage:
    python .claude/skills/pega-camunda8-e2e-pipeline/scripts/pega_migration_report.py --project projects/<slug> [--out FILE] [--if-stale] [--json]
      --if-stale   write only when an input changed since the report was written (Studio uses this)
Exit: 0 written or already fresh, 2 not a Pega project or unusable arguments.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

sys.path.insert(0, str(_SKILLS / "camunda7-e2e-pipeline" / "scripts"))
import graph_common as gc  # noqa: E402
import project_paths as pp  # noqa: E402
import pega_graph as pg  # noqa: E402
import c7_project as cp  # noqa: E402

SCHEMA_VERSION = 1
MAPPING_SCHEMA = _SKILLS / "pega-camunda7-e2e-pipeline" / "scripts" / "pega_mapping_schema.json"
TARGETS = {"pega-camunda7": ("camunda7", "Camunda 7"), "pega-camunda8": ("camunda8", "Camunda 8")}
MODEL_EXTS = {".bpmn", ".dmn", ".form"}
MAX_TEXT = 300
MAX_NEEDS = 60
# Plain meaning of each result. "difference" is never shown as a bare label: what is different is always written next to it.
STATUS_WORDS = {"migrated": "Same as Pega", "difference": "Changed", "yet_to_migrate": "Not done yet", "not_migrated": "Not carried over", "decision": "Needs your decision"}
ELEMENT_WORDS = {
    "process": "Process", "userTask": "User task", "serviceTask": "Service task", "scriptTask": "Script task", "businessRuleTask": "Decision task",
    "callActivity": "Call activity", "subProcess": "Subprocess", "sendTask": "Send task", "receiveTask": "Receive task", "manualTask": "Manual task",
    "task": "Task", "exclusiveGateway": "Exclusive gateway", "inclusiveGateway": "Inclusive gateway", "parallelGateway": "Parallel gateway",
    "eventBasedGateway": "Event-based gateway", "startEvent": "Start event", "endEvent": "End event", "boundaryEvent": "Boundary event",
    "intermediateCatchEvent": "Wait event", "intermediateThrowEvent": "Throw event", "sequenceFlow": "Sequence flow",
}
ZEEBE = "http://camunda.org/schema/zeebe/1.0"


def report_name(slug: str) -> str:
    return f"{slug}-pega-migration-report.json"


EMAIL = re.compile(r"[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
PERSON_WORDS = "a named person"


def scrub(value):
    """Operator ids and email addresses are personal data: the report never carries one."""
    if isinstance(value, str):
        return EMAIL.sub(PERSON_WORDS, value)
    if isinstance(value, dict):
        return {k: scrub(v) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub(v) for v in value]
    return value


def short(value, limit: int = MAX_TEXT) -> str:
    text = scrub(" ".join(str(value).split())) if value is not None else ""
    return text if len(text) <= limit else text[: limit - 1] + "…"


_TAG = re.compile(r"\s*\[\s*(?:plan decision|plan assumption|assumption|decision|open question|conflict)[^\]]*\]\s*", re.I)
# Internal pointers into the plan or interview: "plan decision Q5", "interview decision 1", "conflict C2", "plan section 4.1", "element 4".
_PTR = r"(?:(?:plan|interview)\s+)?(?:decision|assumption|conflict|question)\s+[QAC]?\d+|(?:plan\s+)?section\s+\d+(?:\.\d+)*|element\s+\d+"
_PTR_LIST = re.compile(rf"(?:\b(?:the|a|an)\s+)?(?<![A-Za-z0-9_])(?:{_PTR})(?:\s*(?:,|;|&|\band\b)\s*(?:{_PTR}))*", re.I)
_REF_BARE = re.compile(r"(?<![A-Za-z0-9_])[QAC]\d{1,3}(?![A-Za-z0-9_])")
_PLAN_MARK = re.compile(r"\(\s*plan\s*(?:[,;]\s*)?", re.I)
# A pointer that is the subject of a sentence ("plan decision Q5 sends ...") is replaced by these words, so the sentence still reads.
POINTER_SUBJECT = "the design"
_NOT_A_VERB = re.compile(r"^\s+(?!(?:and|or|but|so|in|of|to|for|on|at|by|with|as)\b)[a-z]")
_FOUR_EYES_CHECK = re.compile(r"(?:\b(?:a|an|the)\s+)?four[- ]eyes\s+(?:execution\s+|task\s+)?listeners?", re.I)
FOUR_EYES_CHECK_WORDS = "the automatic check that the checker is a different person than the maker"
_FOUR_EYES = re.compile(r"(?:the )?four[- ]eyes(?: principle| check| rule)?", re.I)
_PEGA_RULE = re.compile(r"(?<![A-Za-z])p[xyz][A-Z]\w*")
_ID_PREFIX = r"(?:(?:Service|User|Script|Send|Receive|Manual|BusinessRule|Call)Task|(?:Start|End|Boundary|IntermediateCatch|IntermediateThrow)Event|(?:Exclusive|Inclusive|Parallel|EventBased)?Gateway|Flow|Activity|SubProcess|Process|Event|Task)_\w+"
_ELEMENT_ID = re.compile(rf"(?<![A-Za-z0-9]){_ID_PREFIX}")
_ID_IN_PARENS = re.compile(rf"\s*\(\s*{_ID_PREFIX}(?:\s*[,;]\s*{_ID_PREFIX})*\s*\)")
_ID_WITH_ARTICLE = re.compile(rf"(?:(?<![A-Za-z0-9])(the|a|an)\s+)?(?<![A-Za-z0-9]){_ID_PREFIX}", re.I)
_CAMEL = re.compile(r"[A-Z]+(?![a-z])|[A-Z][a-z]+|[a-z]+")
# A variable, counter, field or property named in prose, and any camelCase or snake_case identifier left over: technical, not business wording.
_NAMED_VARIABLE_PAREN = re.compile(r"\s*\(\s*(?:counter|variable|field|property|attribute|flag)\s+[^)]*\)", re.I)
_CAMEL_ID = r"[a-z]+(?:[A-Z][a-z0-9]+)+"
_PASCAL_ID = r"(?:[A-Z][a-z0-9]+){2,}"
_NAMED_VARIABLE = re.compile(rf"(?:\b(?:the\s+)?(?:counter|variable|field|property|attribute)\s+)\.?(?:{_CAMEL_ID}|{_PASCAL_ID}|[a-z]+_\w+|\.[A-Za-z]\w*)\b", re.I)
_IDENTIFIER = re.compile(rf"(?<![A-Za-z0-9_\u201c])(?:{_CAMEL_ID}|{_PASCAL_ID}|[a-z]+_[a-z0-9_]+)(?![A-Za-z0-9_\u201d])")
_ALL_CAPS = re.compile(r"(?<![A-Za-z0-9_])[A-Z]{8,}(?![A-Za-z0-9_])")
# Technical words a business user does not read, in the order they are replaced (longer phrases first).
JARGON = (
    (re.compile(r"\b(?:incoming|inbound) (?:sequence )?flows?\b", re.I), "path coming in"),
    (re.compile(r"\b(?:outgoing|outbound) (?:sequence )?flows?\b", re.I), "path going out"),
    (re.compile(r"\bsequence flows?\b", re.I), "path"),
    (re.compile(r"\bsub-?flows?\b", re.I), "separate flow"),
    (re.compile(r"\b(?:exclusive|inclusive|parallel) gateways?\b", re.I), "choice between paths"),
    (re.compile(r"\bgateways?\b", re.I), "choice between paths"),
    (re.compile(r"\b(?:execution |task )?listeners?\b", re.I), "automatic check"),
    (re.compile(r"\bdelegates?\b", re.I), "automatic step"),
    (re.compile(r"\bservice tasks?\b", re.I), "automatic step"),
    (re.compile(r"\bBPMN\b"), "process diagram"),
)
_DOUBLE_ARTICLE = re.compile(r"\b(?:a|an|the)\s+(the|a|an)\b", re.I)
_LEADING_CONJUNCTION = re.compile(r"^(?:and|but|or|so|then)\b[\s;,:]*", re.I)
_LEFTOVER = re.compile(r"[A-Za-z0-9]+_[A-Za-z0-9_]+|(?<![A-Za-z0-9])[QAC]\d+(?![A-Za-z0-9])|\b(?:plan decision|interview decision|plan section|assumption|conflict)\b|\belement\s+\d|\(\s*plan\b|\{\{|\$\{", re.I)
# Wording that shows a removal left a hole: a dangling article or preposition, a stray bracket or mark.
_BROKEN = re.compile(r"\b(?:a|an|the)\s+(?:a|an|the)\b|\b(?:is|are|of|to|and|or|with|by|as|for|from|the|a|an)\s*[.,;)]|\bthe\s+(?:ends|is|are)\b|\(\s*[;,:]|\(\s*\)|\s[,;.:)]|[;,]\s*[;,]|\.\s*[;,]", re.I)
MIN_PLAIN = 4
MIN_WORDS_AROUND_NAME = 3
# What Pega calls a step kind, for the sentence written when a reason is empty or not plain.
PEGA_KIND_WORDS = {"start": "stage start", "end": "end of the flow", "assignment": "task for a person", "decision": "decision", "subprocess": "separate flow",
                   "utility": "automatic step", "connector": "connection to another system", "integration": "connection to another system", "wait": "wait", "timer": "timer",
                   "split": "split into paths", "join": "point where paths come back together", "workflow": "workflow", "condition": "condition between steps"}
# Written in full when Pega has a shape that Camunda does not mirror one to one.
GENERATED_DIFFERENCE = {
    "start": "Pega's stage start has no matching shape in Camunda; the task starts from the previous step instead.",
    "end": "Pega's stage end has no end event of its own in Camunda; the process moves on along the path to the next step.",
    "condition": "A condition between two Pega steps is not a separate shape in Camunda; the path between the steps carries it.",
}
_KNOWN_NAMES: dict = {}


def _flat(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", str(name).lower())


def set_known_names(workflows: list) -> None:
    """The readable names of the Pega workflows, so an ALL-CAPS rule name in a reason can be shown as its flow name (CLAIMINTAKE -> Claim Intake)."""
    _KNOWN_NAMES.clear()
    for w in workflows:
        for raw in (w.get("display_name"), w.get("flow_name")):
            name = re.sub(r"\s*\([^)]*\)", "", str(raw or "")).strip()
            if name:
                _KNOWN_NAMES.setdefault(_flat(name), name)


def _readable_caps(m: re.Match) -> str:
    return _KNOWN_NAMES.get(_flat(m.group(0))) or m.group(0).title()


def _id_words(match: re.Match) -> str:
    article = match.group(1) or ""
    tail = match.group(0)[len(article):].lstrip().split("_", 1)[1]
    if re.search(r"\d", tail):
        return ""  # the id cannot be made readable: it goes with its article
    return (article + " " if article else "") + "\u201c" + " ".join(w.lower() for w in _CAMEL.findall(tail.replace("_", " "))) + "\u201d"


def _pointer(m: re.Match) -> str:
    return POINTER_SUBJECT if _NOT_A_VERB.match(m.string[m.end():]) else ""


# ------------------------------------------------------------------ naming the two ends of a condition
_ID_LIKE_NAME = re.compile(rf"^(?:__\w+__|[A-Za-z]+\d+|[A-Z0-9_]{{2,}}|\S*_\S*|{_CAMEL_ID}|{_PASCAL_ID})$")
KIND_NOUN = {"decision": "decision", "utility": "automatic step", "activity": "automatic step", "assignment": "task for a person", "subprocess": "separate flow", "connector": "connection to another system",
             "integration": "connection to another system", "wait": "wait", "timer": "timer", "split": "split into paths", "join": "point where paths come back together"}
ORDINALS = ("first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth")
END_WORDS, START_WORDS = "the end of the flow", "the start of the flow"


def readable_name(name) -> bool:
    """False for an empty name, a placeholder such as [Utility] and an id (Decision1, ASSIGNMENT63, __END__, MakerReview): those are never shown."""
    text = str(name or "").strip()
    return bool(text) and not text.startswith("[") and not _ID_LIKE_NAME.match(text)


# The kinds of Pega flow action that are not a condition: they are the button of the step itself.
NOT_A_CONDITION = ("always", "action")


def condition_words(cond: dict, nodes: list, from_id) -> str:
    """When a path is taken, in words: only a real condition with a readable wording; the button of the step, its own name or an id is left out."""
    if str(cond.get("type") or "").lower() in NOT_A_CONDITION:
        return ""
    text = plain_reason(cond.get("label") or cond.get("when") or "")
    source = next((n for n in nodes if n.get("id") == from_id), {})
    return text if readable_name(text) and text != str(source.get("display_name") or "") else ""


def endpoint_label(nodes: list, node_id) -> str:
    """One end of a condition in words: the step's own name in quotes, or its plain kind (with its position when several look alike), never its id."""
    if node_id == "__END__":
        return END_WORDS
    if node_id == "__START__":
        return START_WORDS
    node = next((n for n in nodes if n.get("id") == node_id), None)
    if node is None:
        return "another step"
    kind = str(node.get("type") or "").lower()
    if kind == "end":
        return END_WORDS
    if kind == "start":
        return START_WORDS
    if readable_name(node.get("display_name")):
        return "\u201c" + short(node.get("display_name"), 80) + "\u201d"
    unnamed = [n for n in nodes if str(n.get("type") or "").lower() == kind and not readable_name(n.get("display_name"))]
    noun = KIND_NOUN.get(kind, "step")
    if len(unnamed) > 1:
        i = unnamed.index(node)
        return f"the {ORDINALS[i] if i < len(ORDINALS) else 'number ' + str(i + 1)} {noun}"
    return f"the {noun}"


def step_words(nodes: list, node: dict) -> str:
    """A step in plain words for a list: its own name, or its plain kind (with its position when several look alike); never its id."""
    return endpoint_label(nodes, node.get("id")).strip("\u201c\u201d")


def tidy(text: str) -> str:
    """Punctuation and grammar left behind by the removals: empty brackets, marks next to brackets, doubled or spaced marks, a leading
    conjunction, a small first letter."""
    out = text
    for _ in range(3):
        out = re.sub(r"\(\s*[;,:]+\s*", "(", out)
        out = re.sub(r"\s*\(\s*\)", "", out)
    out = re.sub(r"[;,:]\s*\)", ")", out)
    out = re.sub(r"\(\s+", "(", out)
    out = _DOUBLE_ARTICLE.sub(lambda m: m.group(1), out)
    out = re.sub(r"\s+([,.;:)])", r"\1", out)
    out = re.sub(r"([,;:])(?:\s*[,;:])+", r"\1", out)
    out = re.sub(r"\.\s*[,;:]+", ".", out)
    out = " ".join(out.split()).strip(" ;,:")
    previous = None
    while previous != out:
        previous, out = out, _LEADING_CONJUNCTION.sub("", out).lstrip(" ;,:")
    return re.sub(r"(^|[.!?]\s+)([a-z])", lambda m: m.group(1) + m.group(2).upper(), out)


def plain_reason(text: str) -> str:
    """A reason from the mapping or the person's plan, in words a business user reads: pointers into the plan or interview, element and flow
    ids and technical words removed or rewritten, Pega rule names and four-eyes explained, stray punctuation and a leading "and" cleaned.
    The original is kept beside it (reasonOriginal) and shown under Technical details."""
    out = _TAG.sub(" ", text or "")
    out = _PTR_LIST.sub(_pointer, out)
    out = _REF_BARE.sub("", out)
    out = _PLAN_MARK.sub("(", out)
    out = _FOUR_EYES_CHECK.sub(FOUR_EYES_CHECK_WORDS, out)
    out = _FOUR_EYES.sub("the rule that the checker must be a different person than the maker", out)
    out = _PEGA_RULE.sub("a standard Pega rule", out)
    out = _ID_IN_PARENS.sub("", out)
    out = _ID_WITH_ARTICLE.sub(_id_words, out)
    out = _NAMED_VARIABLE_PAREN.sub("", out)
    out = _NAMED_VARIABLE.sub("", out)
    out = _IDENTIFIER.sub("", out)
    out = _ALL_CAPS.sub(_readable_caps, out)
    for pattern, words in JARGON:
        out = pattern.sub(words, out)
    return tidy(out)


def is_plain(text: str) -> bool:
    """True when the wording is long enough to say something and holds no id, pointer, template mark or hole left by a removal."""
    if len(text or "") < MIN_PLAIN or _LEFTOVER.search(text) or _BROKEN.search(text) or _ALL_CAPS.search(text):
        return False
    # A sentence that is only a name taken from an id says nothing: it needs words of its own around the quoted name.
    return "“" not in text or len(re.sub("“[^”]*”", "", text).split()) >= MIN_WORDS_AROUND_NAME


def generated_difference(pega_type: str | None, camunda_plain: str | None = None, name: str | None = None, camunda_name: str | None = None, shared: bool = False) -> str:
    """A plain sentence for what is different, written from the structured data when the mapping's own wording is empty or not plain."""
    kind = str(pega_type or "").lower()
    if kind == "workflow":
        target = f"the single Camunda process \u201c{camunda_name}\u201d" if camunda_name and shared else "the single Camunda process" if shared else f"the Camunda process \u201c{camunda_name}\u201d" if camunda_name else "a Camunda process"
        label = f"The Pega flow \u201c{name}\u201d" if name else "This Pega flow"
        return f"{label} becomes part of {target}" + (" (all the Pega flows are one process)." if shared else ".")
    if kind in GENERATED_DIFFERENCE:
        return GENERATED_DIFFERENCE[kind]
    words = PEGA_KIND_WORDS.get(kind, "step")
    if camunda_plain:
        return f"Pega's {words} becomes {camunda_plain[:1].lower() + camunda_plain[1:]}."
    return f"Pega's {words} has no one-to-one shape in Camunda, so it is built in a different form."


def plain_or_generated(text: str, pega_type: str | None = None, camunda_plain: str | None = None, name: str | None = None, camunda_name: str | None = None, shared: bool = False) -> str:
    cleaned = plain_reason(text)
    return cleaned if is_plain(cleaned) else generated_difference(pega_type, camunda_plain, name, camunda_name, shared)


_ISO = re.compile(r"^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$")


def iso_words(value) -> str:
    """PT1H -> '1 hour', P1DT2H -> '1 day 2 hours'. Anything that is not an ISO duration is returned as it is."""
    text = str(value).strip() if value is not None else ""
    m = _ISO.match(text)
    if not m or not any(m.groups()):
        return text
    parts = [f"{int(n)} {unit}{'' if int(n) == 1 else 's'}" for n, unit in zip(m.groups(), ("week", "day", "hour", "minute", "second")) if n and int(n)]
    return " ".join(parts) or text


def read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def digest_of(paths: list[Path]) -> str | None:
    """One sha256 over several files (names and contents); None when there are none."""
    files = [p for p in sorted(paths) if p.is_file()]
    if not files:
        return None
    h = hashlib.sha256()
    for p in files:
        h.update(p.name.encode())
        h.update(gc.sha256_file(p).encode())
    return h.hexdigest()


def local(el) -> str:
    return el.tag.rsplit("}", 1)[-1]


# ------------------------------------------------------------------ project facts
class Project:
    def __init__(self, root: Path, graph_path: Path | None):
        self.root = root
        self.slug = root.name
        state = read_json(root / pp.STATE_DIR / "generation-state.json") or {}
        self.engine = state.get("engine")
        self.engine_version = state.get("engineVersion") if isinstance(state.get("engineVersion"), str) else None
        self.target, self.label = TARGETS.get(self.engine, (None, None))
        self.graph_path = graph_path or gc.BRD_DIR / self.slug / "pega-graph.json"
        self.facts_path = self.graph_path.with_name(pg.FACTS_FILE)
        self.mapping_path = root / pp.REQUIREMENTS_DIR / f"{self.slug}-pega-mapping.json"
        self.bindings_path = root / pp.REQUIREMENTS_DIR / f"{self.slug}-design-bindings.json"
        self.run_path = root / f"{self.slug}-scenario-run-report.json"
        self.results_path = root / f"{self.slug}-test-results.json"
        self.model_dir = root.joinpath(*pp.C7_MODEL_ROOT) if self.target == "camunda7" else root / pp.RESOURCES_DIR
        self.surefire_dir = root / "backend" / "target" / "surefire-reports"

    def model_files(self) -> list[Path]:
        if not self.model_dir.is_dir():
            return []
        return [p for p in sorted(self.model_dir.rglob("*")) if p.is_file() and not p.is_symlink() and p.suffix.lower() in MODEL_EXTS
                and not (set(p.relative_to(self.model_dir).parts[:-1]) & cp.SKIP_DIRS)]

    def surefire_files(self) -> list[Path]:
        return sorted(self.surefire_dir.glob("TEST-*.xml")) if self.surefire_dir.is_dir() else []

    def inputs(self) -> dict:
        """name -> {path, sha256}: what the report is made from. A missing file has sha256 null."""
        def one(p: Path | None):
            if p is None:
                return {"path": None, "sha256": None}
            try:
                return {"path": self._rel(p), "sha256": gc.sha256_file(p) if p.is_file() else None}
            except OSError:
                return {"path": self._rel(p), "sha256": None}
        models = self.model_files()
        out = {
            "pegaGraph": one(self.graph_path), "operationalFacts": one(self.facts_path), "mapping": one(self.mapping_path),
            "bindings": one(self.bindings_path), "scenarioRun": one(self.run_path),
            "models": {"path": self._rel(self.model_dir), "sha256": digest_of(models)},
        }
        out["testResults"] = one(self.results_path) if self.target == "camunda8" else {"path": self._rel(self.surefire_dir), "sha256": digest_of(self.surefire_files())}
        out["generator"] = {"path": None, "sha256": gc.sha256_file(Path(__file__).resolve())}
        out["selection"] = {"path": None, "sha256": hashlib.sha256(f"{self.engine}|{self.engine_version}".encode()).hexdigest()}
        return out

    def _rel(self, p: Path) -> str:
        for base in (self.root, gc.BRD_DIR):
            try:
                return p.resolve().relative_to(base.resolve().parent if base is gc.BRD_DIR else base).as_posix()
            except ValueError:
                continue
        return p.name


def inputs_digest(inputs: dict) -> str:
    flat = {k: v.get("sha256") for k, v in sorted(inputs.items())}
    return hashlib.sha256(json.dumps(flat, sort_keys=True).encode()).hexdigest()


def who_words(label: str, value) -> str:
    """Who a Camunda task is for, in words. Group names are shown; a named user or assignee is personal data and is never shown."""
    v = str(value or "").strip()
    if v.startswith(("${", "#{", "=")):
        return "someone chosen while the process runs"
    if label == "group":
        names = [x.strip() for x in v.split(",") if x.strip()]
        return ("the group '" + "', '".join(short(n, 60) for n in names) + "'") if len(names) == 1 else ("the groups '" + "', '".join(short(n, 60) for n in names) + "'")
    return "named people" if label == "user" and "," in v else PERSON_WORDS


PLAIN_ELEMENT = {
    "process": "The whole process", "serviceTask": "An automatic step done by code", "scriptTask": "An automatic step that runs a small script", "businessRuleTask": "An automatic decision using a rule table",
    "callActivity": "A call to another process", "subProcess": "A group of steps inside the process", "sendTask": "An automatic step that sends a message", "receiveTask": "A step that waits for a message",
    "manualTask": "A step done by a person outside the system", "task": "A step", "exclusiveGateway": "A choice between paths", "inclusiveGateway": "A choice that can take several paths",
    "parallelGateway": "A split into paths that all run", "eventBasedGateway": "A wait for whichever event happens first", "startEvent": "Starts the process", "endEvent": "Ends the process",
    "boundaryEvent": "A trigger attached to a step", "intermediateCatchEvent": "A wait", "intermediateThrowEvent": "A signal sent from the process", "sequenceFlow": "No shape of its own: the process moves straight on along the path to the next step",
}


# What a plan sentence says about how a step is carried out (first match wins), and what each kind of implementation is, in plain words.
PLAN_IMPLEMENTATION = (
    (re.compile(r"\bexternal[- ]task", re.I), "external-task"), (re.compile(r"\bmail connector\b", re.I), "mail"), (re.compile(r"\bconnector\b", re.I), "connect"),
    (re.compile(r"\bjob worker\b", re.I), "job-worker"), (re.compile(r"\b(?:java )?delegate\b", re.I), "delegate"),
)
IMPLEMENTATION_PLAIN = {
    "external-task": "an external task worker (separate code that picks the job up)", "delegate": "code that runs inside the application", "class": "code that runs inside the application",
    "connect": "a connector that calls another system", "mail": "a mail connector", "job-worker": "a job worker (code that picks the job up)", "expression": "a short expression",
}
SAME_IMPLEMENTATION = {"delegate": {"delegate", "class"}, "class": {"delegate", "class"}}


def implementation_note(plan_text: str, model_kind: str | None) -> str:
    """One plain line when the plan names how a step is carried out and the model does it another way; empty when they agree or either is not stated."""
    planned = next((kind for pattern, kind in PLAN_IMPLEMENTATION if pattern.search(plan_text or "")), None)
    if not planned or not model_kind or model_kind in SAME_IMPLEMENTATION.get(planned, {planned}):
        return ""
    return f"The plan says: {IMPLEMENTATION_PLAIN[planned]}; the process model uses: {IMPLEMENTATION_PLAIN.get(model_kind, 'something else')}."


# How a service step is carried out, in plain words, by the way its model implements it.
IMPLEMENTATION_WORDS = {
    "external-task": "An external task worker that picks the step up as a job",
    "connect": "An automatic step that calls another system through a connector",
    "mail": "An automatic step that sends an e-mail",
    "delegate": "An automatic step done by code",
    "class": "An automatic step done by code",
    "expression": "An automatic step that runs a short expression",
}


# ------------------------------------------------------------------ the Camunda models
class Models:
    """The deployable BPMN, indexed by element id (processes and flows included)."""

    def __init__(self, project: Project):
        self.files = [cp.Bpmn(p, p.name) for p in project.model_files() if p.suffix.lower() == ".bpmn"]
        self.index: dict = {}
        self.broken: list[str] = []
        for b in self.files:
            if b.root is None:
                self.broken.append(b.path.name)
                continue
            for proc in b.processes:
                self.index.setdefault(proc.get("id"), (b, proc))
            for _, el in b.elements():
                self.index.setdefault(el.get("id"), (b, el))

    def describe(self, element_id: str | None) -> dict | None:
        found = self.index.get(element_id) if element_id else None
        if not found:
            return None
        bpmn, el = found
        kind = local(el)
        words = ELEMENT_WORDS.get(kind, kind)
        if kind == "boundaryEvent" and el.find(cp.q("timerEventDefinition")) is not None:
            words = "Timer boundary event"
        elif kind == "startEvent" and el.find(cp.q("timerEventDefinition")) is not None:
            words = "Timer start event"
        detail = ""
        impl = cp.implementation(el) if kind in ("serviceTask", "sendTask", "businessRuleTask", "scriptTask") else None
        if impl:
            detail = f"{impl[0]} {impl[1]}"
        for child in el.iter():
            if local(child) == "taskDefinition" and child.get("type"):
                detail = f"job type {child.get('type')}"
            if local(child) == "calledDecision" and child.get("decisionId"):
                words, detail = "Decision (DMN)", f"decision {child.get('decisionId')}"
        if cp.cam(el, "decisionRef"):
            words, detail = "Decision (DMN)", f"decision {cp.cam(el, 'decisionRef')}"
        plain = PLAIN_ELEMENT.get(kind, words)
        if kind == "userTask":
            who = self.carriers(element_id).get("assignedTo")
            plain = f"A user task for {who}" if who else "A user task for a person"
        elif kind == "endEvent":
            plain = f"Ends the process: {short(el.get('name'), 80)}" if el.get("name") else "Ends the process"
        elif impl and kind in ("serviceTask", "sendTask"):
            plain = IMPLEMENTATION_WORDS.get(impl[0], plain)
        elif any(local(child) == "taskDefinition" for child in el.iter()) and kind in ("serviceTask", "sendTask"):
            plain = "An automatic step done by code (a job worker)"
        elif words in ("Timer boundary event", "Timer start event"):
            plain = "A timer that starts the process" if kind == "startEvent" else "A timer attached to a step"
        elif words == "Decision (DMN)":
            plain = "An automatic decision using a rule table"
        impl_kind = impl[0] if impl else ("job-worker" if any(local(c) == "taskDefinition" for c in el.iter()) else None)
        return {"id": element_id, "type": words, "name": short(el.get("name") or ""), "file": bpmn.path.name, "detail": short(detail), "plain": short(plain), "implementation": impl_kind}

    def timers_of(self, element_id: str | None) -> list[str]:
        found = self.index.get(element_id) if element_id else None
        if not found:
            return []
        bpmn, el = found
        out = []
        for _, other in bpmn.elements():
            if local(other) == "boundaryEvent" and other.get("attachedToRef") == element_id:
                timer = other.find(cp.q("timerEventDefinition"))
                if timer is not None:
                    text = " ".join(" ".join("".join(t.itertext()).split()) for t in timer if "".join(t.itertext()).strip())
                    out.append(f"a timer of {short(text, 80)}" if text else "a timer")
        return out

    def has_process_deadline(self) -> bool:
        """True when a process carries a timer for the whole case: an event subprocess started by a timer, or a timer attached to a subprocess or call."""
        for b in self.files:
            if b.root is None:
                continue
            for _, el in b.elements():
                kind = local(el)
                if kind == "startEvent" and el.find(cp.q("timerEventDefinition")) is not None:
                    parent = b.parents.get(el)
                    if parent is not None and local(parent) == "subProcess" and parent.get("triggeredByEvent") == "true":
                        return True
                if kind == "boundaryEvent" and el.find(cp.q("timerEventDefinition")) is not None:
                    target = self.index.get(el.get("attachedToRef"))
                    if target is not None and local(target[1]) in ("subProcess", "callActivity"):
                        return True
        return False

    def carriers(self, element_id: str | None) -> dict:
        """What the Camunda element states for time, priority and who works on it (read from the model, never assumed)."""
        found = self.index.get(element_id) if element_id else None
        out: dict = {"dueDate": None, "followUpDate": None, "priority": None, "assignedTo": None, "timers": self.timers_of(element_id)}
        if not found:
            return out
        el = found[1]
        for attr in ("dueDate", "followUpDate", "priority"):
            value = cp.cam(el, attr)
            if value:
                out[attr] = short(value, 80)
        who = [who_words(label, cp.cam(el, a)) for label, a in (("group", "candidateGroups"), ("user", "candidateUsers"), ("person", "assignee")) if cp.cam(el, a)]
        for child in el.iter():
            name = local(child)
            if name == "taskSchedule":
                for attr in ("dueDate", "followUpDate"):
                    if child.get(attr):
                        out[attr] = short(child.get(attr), 80)
            elif name == "priorityDefinition" and child.get("priority"):
                out["priority"] = short(child.get("priority"), 80)
            elif name == "assignmentDefinition":
                who += [who_words(label, child.get(a)) for label, a in (("person", "assignee"), ("group", "candidateGroups"), ("user", "candidateUsers")) if child.get(a)]
        out["assignedTo"] = "; ".join(dict.fromkeys(who)) or None
        return out


# ------------------------------------------------------------------ matrix and graph
def row_status(row: dict | None, models: Models, has_models: bool, pega_type: str | None = None, name: str | None = None, shared: bool = False) -> tuple[str, str]:
    """(status key, reason in plain words) of one Pega element from its matrix row. The matrix wording is cleaned by plain_reason."""
    if row is None:
        return "yet_to_migrate", "The mapping between Pega and Camunda has no entry for this item yet."
    status = row.get("status")
    if status == "unsupported":
        return "not_migrated", short(plain_reason(row.get("reason") or "") or "The mapping marks it as not carried over.")
    element = row.get("bpmnElementId")
    if has_models and element and element not in models.index:
        return "yet_to_migrate", "It is planned in Camunda but is missing from the process."
    if status == "deviation":
        described = models.describe(element) if element else None
        return "difference", short(plain_or_generated(row.get("reason") or "", pega_type, described["plain"] if described else None, name, (described or {}).get("name") or None, shared))
    if status == "mapped":
        return "migrated", ""
    return "yet_to_migrate", "The mapping does not say yet whether this was carried over."


def original_reason(row: dict | None) -> str:
    """The matrix's own wording, kept for Technical details when plain_reason changed it."""
    raw = str((row or {}).get("reason") or "")
    return short(raw) if raw and (short(plain_reason(raw)) != short(raw) or not is_plain(plain_reason(raw))) else ""


def graph_inventory(graph: dict) -> list[dict]:
    return [w for w in graph.get("workflows", []) if isinstance(w, dict)]


def node_category(node: dict) -> str:
    t = str(node.get("type") or "").lower()
    if t == "decision":
        return "decisions"
    if any(w in t for w in ("connector", "integration", "utility", "service", "subprocess", "call")):
        return "connectors"
    return "steps"


def tally(entries: list[dict]) -> dict:
    counts = {"found": len(entries), "migrated": 0, "difference": 0, "yet_to_migrate": 0, "not_migrated": 0, "decision": 0}
    for e in entries:
        counts[e["status"]] += 1
    return counts


# ------------------------------------------------------------------ operational facts
def interval_text(value) -> str | None:
    if isinstance(value, dict):
        iso = value.get("iso")
        return short(iso, 60) if iso else None
    return short(value, 60) if value else None


def urgency_words(urgency, after) -> str | None:
    """Urgency as a person reads it: 'Urgency starts at 10, then 20 at the deadline'. None when the export states none."""
    initial = urgency.get("initial") if isinstance(urgency, dict) else urgency
    has_initial = initial not in (None, "", 0)
    later = []
    for label, key in (("goal", "goal"), ("deadline", "deadline"), ("late", "passedDeadline")):
        value = after.get(key) if isinstance(after, dict) else None
        if value in (None, "", 0) and isinstance(urgency, dict):
            value = urgency.get(key)
        if value not in (None, "", 0):
            later.append(f"{value} at the {label}" if label != "late" else f"{value} once late")
    if not has_initial and not later:
        return None
    head = f"Urgency starts at {initial}" if has_initial else "Urgency"
    if not later:
        return short(head, 160)
    return short(head + (", then " if has_initial else " ") + " and ".join(later), 160)


def times_words(values: dict) -> str:
    parts = [f"{label} {iso_words(values[k])}" for label, k in (("goal", "goal"), ("deadline", "deadline"), ("late after", "passedDeadline")) if values.get(k)]
    return ", ".join(parts)


def sla_block(node: dict, follows_case: bool = False) -> dict:
    sla = node.get("sla")
    if not isinstance(sla, dict):
        return {"status": "not_read", "text": "Not read: this export was prepared before deadlines were extracted. This is unknown, not “none”.", "values": {}}
    status = sla.get("status")
    rule = sla.get("rule") if isinstance(sla.get("rule"), dict) else {}
    values = {k: interval_text(sla.get(k)) or interval_text(rule.get(k)) for k in ("goal", "deadline", "passedDeadline")}
    values = {k: v for k, v in values.items() if v}
    urgency = sla.get("urgency") if sla.get("urgency") not in (None, "", {}) else rule.get("urgency")
    urgency_text = urgency_words(urgency, rule.get("urgencyAfter"))
    if urgency_text:
        values["urgency"] = urgency_text
    if status == "configured":
        rule_name = short(sla.get("serviceLevelRule") or rule.get("name") or "", 80)
        times = times_words(values)
        text = "A deadline is set on this step" + (f" through the service-level rule “{rule_name}”" if rule_name else "")
        if times:
            text += f": {times}" + (f". {urgency_text}" if urgency_text else "")
        else:
            text += ", but the export does not give its times; they sit in a service-level rule that could not be read"
        return {"status": "configured", "text": text + ".", "values": values}
    if status in ("none_configured", "not_set_on_step") and follows_case:
        return {"status": "follows_case", "text": "Follows the case deadline: this step sets no deadline of its own, so the deadline for the whole case applies.", "values": {}}
    if status in ("none_configured", "not_set_on_step"):
        return {"status": "none_configured", "text": "No deadline is set on this step in Pega (its own setting is “Never”).", "values": {}}
    if status == "not_in_export":
        return {"status": "not_in_export", "text": "Not stated in the Pega export.", "values": {}}
    return {"status": "not_parsed", "text": "Not read: this step’s details could not be read from the export. This is unknown, not “none”.", "values": {}}


def operator_words(value) -> str:
    v = str(value or "").strip()
    return "the current operator" if re.match(r"^(\.|p[xyz][A-Z]|Param\.)", v) or v.lower() in ("current", "currentoperator") else PERSON_WORDS


def routing_text(node: dict) -> tuple[str, str | None]:
    routing = node.get("routing")
    if not isinstance(routing, dict):
        return "not_stated", None
    parts = []
    for k in ("work_basket", "operator", "route_to", "router"):
        if not routing.get(k):
            continue
        if k in ("operator", "route_to"):
            parts.append(operator_words(routing[k]))
        elif k == "work_basket":
            parts.append(f"the work queue “{short(routing[k], 80)}”")
        else:
            parts.append(f"router {short(routing[k], 80)}")
    return ("configured", "Goes to " + "; ".join(parts)) if parts else ("not_stated", None)


def timer_text(node: dict) -> tuple[str, str | None]:
    timer = node.get("timer")
    if not isinstance(timer, dict):
        return "not_stated", None
    props = timer.get("properties") if isinstance(timer.get("properties"), dict) else {}
    return "configured", short("; ".join(f"{k} {v}" for k, v in props.items()) or "a wait or timer step", 160)


def service_level_rules(graph: dict, facts: list[dict], sidecar_rules: list[dict] | None = None) -> list[dict]:
    """The service-level rules the export holds (and any a person supplied), each with its times in words and who uses it."""
    ops = graph.get("operational_facts") if isinstance(graph.get("operational_facts"), dict) else {}
    found: dict[str, dict] = {}

    def add(rule):
        if isinstance(rule, dict) and rule.get("name"):
            found.setdefault(str(rule["name"]).strip().upper(), rule)
    for r in ops.get("service_level_rules") or []:
        add(r)
    # An older export has no rules in the graph: use the ones the facts file beside it holds, and say so.
    from_sidecar: set[str] = set()
    if not found:
        for r in sidecar_rules or []:
            add(scrub(r))
        from_sidecar = set(found)
    cases = [c for c in ops.get("case_service_levels") or [] if isinstance(c, dict)]
    for c in cases:
        add(c.get("rule"))
    users: dict[str, list[str]] = {}
    for w in graph_inventory(graph):
        wname = w.get("display_name") or w.get("flow_name") or w.get("id")
        for node in w.get("nodes", []):
            sla = node.get("sla") if isinstance(node.get("sla"), dict) else {}
            add(sla.get("rule"))
            ref = str(sla.get("serviceLevelRule") or "").strip().upper()
            if ref and sla.get("status") == "configured":
                users.setdefault(ref, []).append(f"{step_words(w.get('nodes', []), node)} ({wname})")
    out = []
    for key, r in found.items():
        values = {k: interval_text(r.get(k)) for k in ("goal", "deadline", "passedDeadline")}
        values = {k: v for k, v in values.items() if v}
        urgency = urgency_words(r.get("urgency"), r.get("urgencyAfter"))
        used = [short(x, 120) for x in dict.fromkeys(users.get(key, []))]
        case = any(str(c.get("ruleName") or "").strip().upper() == key for c in cases)
        times = times_words(values)
        plain = (times[:1].upper() + times[1:] if times else "The export states no times for this rule") + ("." if not urgency else f". {urgency}.")
        if used:
            usage = "Used by " + ", ".join(used[:5]) + (f" and {len(used) - 5} more" if len(used) > 5 else "") + "."
        elif case:
            usage = "Set as the default for the whole case. Steps whose own setting is “Never” follow it. Please confirm this reading."
        else:
            usage = "No step we could read points to this rule. The case type may still apply it by default; please confirm."
        if key in from_sidecar:
            usage = (usage + " " if used else "") + "Listed in the facts file beside the export, not in the export itself. Still to be reviewed."
        out.append({"name": short(r["name"], 80), "source": "supplied" if key in from_sidecar else "export", "goal": iso_words(values["goal"]) if "goal" in values else None,
                    "deadline": iso_words(values["deadline"]) if "deadline" in values else None, "lateAfter": iso_words(values["passedDeadline"]) if "passedDeadline" in values else None,
                    "urgency": urgency, "plain": short(plain, 300), "usedBy": used, "appliesToCase": case, "usage": usage, "needsReview": bool(case and not used) or key in from_sidecar})
    for f in facts:
        if f.get("invalid") or f.get("kind") not in ("sla", "urgency") or f.get("step"):
            continue
        vals = f.get("values") if isinstance(f.get("values"), dict) else {}
        vals = {k: interval_text(vals.get(k)) for k in ("goal", "deadline", "passedDeadline")}
        times = times_words({k: v for k, v in vals.items() if v})
        who = f.get("workflow") or "the whole case"
        out.append({"name": f"Supplied for {short(who, 80)}", "source": "supplied", "goal": iso_words(vals["goal"]) if vals.get("goal") else None,
                    "deadline": iso_words(vals["deadline"]) if vals.get("deadline") else None, "lateAfter": iso_words(vals["passedDeadline"]) if vals.get("passedDeadline") else None,
                    "urgency": None, "plain": short((times[:1].upper() + times[1:] if times else short(f.get("quote"), 200)) + ".", 300), "usedBy": [],
                    "appliesToCase": not f.get("workflow"), "usage": f"Supplied by {f.get('provenance')} ({short(f.get('source'), 80)}). Still to be reviewed.", "needsReview": True})
    return out


CASE_CAMUNDA_PLAN = "a due date and a timer on the whole process (and an escalation when it passes), not on each step"
LEVEL_CAMUNDA_PLAN = {
    "case": CASE_CAMUNDA_PLAN,
    "stage": "a timer on the stage\u2019s subprocess or on its user tasks (and an escalation when it passes)",
    "process": "a timer on the subprocess that replaces this flow (and an escalation when it passes)",
    "assignment": "a due date or a timer on that user task",
}
LEVEL_NAMES = {"case": "Whole case", "stage": "Stage", "process": "Process", "assignment": "Assignment steps"}


def property_words(rule: dict | None) -> str:
    """Goal or deadline times a rule takes from a property: known only when a case runs, so neither a value nor none."""
    props = (rule or {}).get("intervalProperties") or {}
    parts = [f"{label} comes from the property {short(props[k], 60)}" for label, k in (("goal", "goal"), ("deadline", "deadline"), ("late time", "passedDeadline")) if props.get(k)]
    return ("; ".join(parts) + " (known only when a case runs)") if parts else ""


def rule_status_words(level: dict) -> str:
    """Plain words for a level whose rule is not linked: the setting alone, an unknown rule, several rules of one name."""
    status, name = level.get("ruleStatus"), short(level.get("ruleName") or "", 80)
    if status == "never":
        return "its setting is Never: the export states no service level here"
    if status == "ambiguous":
        where = ", ".join(sorted({short(c.get("class") or c.get("ruleset") or c.get("id"), 80) for c in level.get("candidates") or []}))
        return f"it names the service level \u201c{name}\u201d and the export holds more than one rule of that name ({where}); a person must confirm which applies"
    if status == "referenced_not_in_export":
        return f"it names the service level \u201c{name}\u201d, which is referenced but not in the export, so its times are unknown, not none"
    return "the export states a service-level setting but not which rule it uses, so its times are unknown, not none"


def level_block(graph: dict, case_block: list[dict]) -> dict:
    """Every level that carries a service level, in the same plain words for case, stage, process and assignment steps.
    Read from operational_facts.service_levels; nothing is assumed and no precedence between levels is invented."""
    ops = graph.get("operational_facts") if isinstance(graph.get("operational_facts"), dict) else {}
    sl = ops.get("service_levels") if isinstance(ops.get("service_levels"), dict) else {}
    out = []
    for lv in sl.get("levels") or []:
        if not isinstance(lv, dict):
            continue
        kind = lv.get("level")
        if kind == "case":
            continue  # shown in full by caseLevel
        if kind == "assignment":
            counts = lv.get("counts") or {}
            parts = [f"{counts[k]} {w}" for k, w in (("configured", "state a service level"), ("not_set_on_step", "are set to Never"), ("not_in_export", "have none in the export"), ("not_parsed", "could not be read")) if counts.get(k)]
            plain = "Assignment steps: " + (", ".join(parts) or "none read") + "."
        else:
            rule = lv.get("rule") if isinstance(lv.get("rule"), dict) else None
            label = short(lv.get("name") or "", 80)
            if rule:
                values = {k: interval_text(rule.get(k)) for k in ("goal", "deadline", "passedDeadline")}
                times = times_words({k: v for k, v in values.items() if v})
                extra = property_words(rule)
                plain = (f"{LEVEL_NAMES[kind]} \u201c{label}\u201d: " + (times or ("the export states no fixed times" if extra else "the export states no times"))
                         + (f"; {extra}" if extra else "") + f" (service level \u201c{short(rule.get('name'), 80)}\u201d).")
            else:
                plain = f"{LEVEL_NAMES[kind]} \u201c{label}\u201d: {rule_status_words(lv)}."
        out.append({"level": kind, "levelName": LEVEL_NAMES.get(kind, kind), "name": short(lv.get("name") or "", 80), "plain": short(plain, 500),
                    "status": lv.get("ruleStatus"), "camundaPlan": LEVEL_CAMUNDA_PLAN.get(kind, ""), "needsReview": bool(lv.get("needsReview"))})
    found = [k for k in sl.get("levelsFound") or [] if k in LEVEL_NAMES]
    return {"levels": out, "levelsFound": found, "precedence": sl.get("precedence") or ""}


def case_level_block(graph: dict, facts: list[dict], models: Models, has_models: bool, steps_following: int) -> list[dict]:
    """The deadline that applies to the whole case, in words. Read from operational_facts.case_service_levels; nothing here is assumed.
    A person's supplied fact (kind sla, provenance person, naming no workflow or step) marks it as confirmed."""
    ops = graph.get("operational_facts") if isinstance(graph.get("operational_facts"), dict) else {}
    cases = [c for c in ops.get("case_service_levels") or [] if isinstance(c, dict)]
    confirm = next((f for f in facts if not f.get("invalid") and f.get("kind") == "sla" and f.get("provenance") == "person" and not f.get("workflow") and not f.get("step")), None)
    built = has_models and models.has_process_deadline()
    out = []
    for c in cases:
        rule = c.get("rule") if isinstance(c.get("rule"), dict) else None
        name = short(c.get("ruleName") or "", 80)
        stages = [s for s in c.get("stages") or [] if isinstance(s, dict)]
        never = [s for s in stages if str(s.get("slaType") or "").lower() == "never"]
        stages_never = bool(stages) and len(never) == len(stages)
        where = "Set once on the case type, not on stages or steps." if stages_never or not stages else "Set on the case type. Some stages have a setting of their own: " + ", ".join(short(s.get("name"), 60) for s in stages if s not in never) + "."
        values = {k: interval_text(rule.get(k)) for k in ("goal", "deadline", "passedDeadline")} if rule else {}
        values = {k: v for k, v in values.items() if v}
        urgency = urgency_words(rule.get("urgency") if rule else None, rule.get("urgencyAfter") if rule else None) if rule else None
        if rule is None:
            if c.get("ruleStatus") == "never":
                plain = f"The case type\u2019s own setting is Never: the export states no deadline for the whole case. {where}"
            elif c.get("ruleStatus") in ("ambiguous", "not_named"):
                plain = f"The case has a service level, but {rule_status_words(c)}. {where}"
            else:
                plain = f"A service level named “{name}” applies to the whole case, but its times are not in the export (referenced but not in the export: unknown, not none). {where}"
        else:
            times = times_words({k: v for k, v in values.items() if k != "passedDeadline"})
            inner = [x for x in ([f"late after {iso_words(values['passedDeadline'])}"] if values.get("passedDeadline") else []) + ([urgency[:1].lower() + urgency[1:]] if urgency else []) if x]
            extra = property_words(rule)
            plain = ("Deadline for the whole case: " + (times or ("the export states no fixed times" if extra else "the export states no times")) + (f"; {extra}" if extra else "")
                     + (f" ({'; '.join(inner)})" if inner else "") + f". {where}")
        follows = []
        if stages_never:
            follows.append(f"{len(never)} {'stage says' if len(never) == 1 else 'stages say'} “no separate deadline”")
        if steps_following:
            follows.append(f"{steps_following} {'step sets' if steps_following == 1 else 'steps set'} none of {'its' if steps_following == 1 else 'their'} own")
        follow_text = (" and ".join(follows) + ": they follow the case’s.") if follows else ""
        if c.get("ruleStatus") == "never":
            camunda = {"state": "none", "text": "Nothing to build: the export states no service level for the whole case."}
        elif built:
            camunda = {"state": "built", "text": "Built: the Camunda process carries a timer for the whole case, not one per step."}
        elif has_models:
            camunda = {"state": "not_built", "text": f"Not built yet: the Camunda process has no timer for the whole case. In Camunda this becomes: {CASE_CAMUNDA_PLAN}."}
        else:
            camunda = {"state": "not_built", "text": f"Not built yet. In Camunda this becomes: {CASE_CAMUNDA_PLAN}."}
        entry = {"ruleName": name, "plain": short(plain, 500), "goal": iso_words(values["goal"]) if "goal" in values else None, "deadline": iso_words(values["deadline"]) if "deadline" in values else None,
                 "lateAfter": iso_words(values["passedDeadline"]) if "passedDeadline" in values else None, "urgency": urgency, "stagesNever": stages_never,
                 "followText": short(follow_text, 300), "camunda": camunda, "confirmed": None, "needsReview": c.get("ruleStatus") != "never", "ruleStatus": c.get("ruleStatus")}
        if confirm:
            vals = confirm.get("values") if isinstance(confirm.get("values"), dict) else {}
            differs = [k for k in ("goal", "deadline", "passedDeadline") if vals.get(k) and values.get(k) and iso_words(vals[k]) != iso_words(values[k])]
            entry["confirmed"] = {"by": "you", "source": short(confirm.get("source"), 120), "quote": short(confirm.get("quote"), 200), "differs": differs}
            entry["needsReview"] = bool(differs)
        out.append(entry)
    return out


def operational_block(graph: dict, graph_path: Path, rows: dict, models: Models, has_models: bool, matrix_ok: bool) -> tuple[dict, list[dict]]:
    facts = pg.load_facts(graph_path)
    items, needs = [], []
    groups: dict[str, list[str]] = {}
    counts = {"configured": 0, "none_configured": 0, "not_in_export": 0, "not_parsed": 0, "not_read": 0}
    for f in facts:
        if f.get("invalid"):
            needs.append({"kind": "supplied-fact", "text": f"A fact you supplied ({f['id']}) could not be used: {short('; '.join(f['invalid']), 200)}. Fix or resend it."})
    top_ops = graph.get("operational_facts") if isinstance(graph.get("operational_facts"), dict) else {}
    cases_present = any(isinstance(c, dict) and c.get("ruleStatus") != "never" for c in top_ops.get("case_service_levels") or [])
    following = sum(1 for w in graph_inventory(graph) for n in w.get("nodes", []) if isinstance(n.get("sla"), dict) and n["sla"].get("status") in ("not_set_on_step", "none_configured")) if cases_present else 0
    case_block = case_level_block(graph, facts, models, has_models, following)
    case_built = bool(case_block) and case_block[0]["camunda"]["state"] == "built"
    for w in graph_inventory(graph):
        wname = w.get("display_name") or w.get("flow_name") or w.get("id")
        for node in w.get("nodes", []):
            if node.get("type") != "assignment" and not any(isinstance(node.get(k), dict) for k in ("sla", "routing", "timer")):
                continue
            pid = f"{w.get('id')}/{node.get('id')}"
            row = rows.get(pid)
            element = row.get("bpmnElementId") if row else None
            carriers = models.carriers(element) if has_models else {}
            sla = sla_block(node, follows_case=cases_present)
            counts[sla["status"]] = counts.get(sla["status"], 0) + 1
            rkind, rtext = routing_text(node)
            tkind, ttext = timer_text(node)
            supplied = [scrub({"id": f["id"], "kind": f["kind"], "provenance": f["provenance"], "values": f["values"], "source": short(f["source"], 120),
                               "quote": short(f["quote"], 200), "needsReview": True}) for f in facts if not f.get("invalid") and pg._fact_matches(f, w, node)]
            carried = []
            if carriers.get("dueDate"):
                carried.append(f"a due date of {iso_words(carriers['dueDate'])}")
            if carriers.get("followUpDate"):
                carried.append(f"a follow-up date of {iso_words(carriers['followUpDate'])}")
            if carriers.get("priority"):
                carried.append(f"priority {carriers['priority']}")
            carried += carriers.get("timers", [])
            if carried:
                carry_text = "In Camunda this step has " + ", ".join(carried) + "."
            elif element and has_models:
                carry_text = "In Camunda this step has no deadline, priority or timer."
            elif not has_models:
                carry_text = "Not built yet. The Camunda process is built in the Process design stage."
            else:
                carry_text = "This step is not in the Camunda process yet."
            if sla["status"] == "follows_case":
                carry_text = ("In Camunda the deadline sits on the whole process, not on this step." if case_built else
                              "Not built yet. The deadline for the whole case is built on the whole process, not on this step." if not has_models else
                              "Not built yet: the Camunda process has no timer for the whole case, so this step has no deadline yet.")
            status = ("migrated" if case_built else "yet_to_migrate") if sla["status"] == "follows_case" else "migrated" if (sla["status"] == "configured" and carried) else "decision" if sla["status"] == "configured" else "migrated" if sla["status"] == "none_configured" else "decision"
            label = f"{step_words(w.get('nodes', []), node)} ({wname})"
            if sla["status"] == "configured" and not carried and not supplied:
                groups.setdefault("configured", []).append(label)
            elif sla["status"] in ("not_in_export", "not_parsed", "not_read") and not supplied:
                groups.setdefault(sla["status"], []).append(label)
            items.append({"workflow": short(wname, 120), "pegaId": pid, "step": short(step_words(w.get("nodes", []), node), 120), "sla": sla, "statusKey": status,
                          "status": "Follows the case deadline" if sla["status"] == "follows_case" else STATUS_WORDS[status] if sla["status"] != "none_configured" else "No deadline on this step in Pega",
                          "routing": {"status": rkind, "text": rtext or "Not stated in the Pega export."},
                          "timer": {"status": tkind, "text": ttext or "Not stated in the Pega export."},
                          "camundaElement": element, "camundaCarries": carry_text, "camundaAssignedTo": carriers.get("assignedTo"), "supplied": supplied,
                          "source": short((node.get("sla") or {}).get("source") if isinstance(node.get("sla"), dict) else "", 40),
                          "confidence": (node.get("sla") or {}).get("confidence") if isinstance(node.get("sla"), dict) else None,
                          "evidence": short(json.dumps((node.get("sla") or {}).get("evidence"), sort_keys=True) if isinstance(node.get("sla"), dict) else "", 300)})
    sentences = {
        "configured": "Pega states a service level for {n} step(s) but the Camunda step carries no deadline. Confirm the deadline to build",
        "not_in_export": "The Pega export states no service level for {n} step(s). Tell us the target time to finish each, or that there is none",
        "not_parsed": "The service level of {n} step(s) could not be read from the export (unknown, not none). Tell us the target time to finish each, or that there is none",
        "not_read": "No service level has been read from the export for {n} step(s). Tell us the target time to finish each, or that there is none",
    }
    for key in ("configured", "not_in_export", "not_parsed", "not_read"):
        names = groups.get(key)
        if names:
            more = f" and {len(names) - 5} more" if len(names) > 5 else ""
            needs.append({"kind": "service-level", "text": sentences[key].format(n=len(names)) + f": {', '.join(names[:5])}{more}. Add it as a document, a screenshot or a message."})
    top = graph.get("operational_facts") if isinstance(graph.get("operational_facts"), dict) else {}
    rules = service_level_rules(graph, facts, pg.load_sidecar_rules(graph_path))
    export_rules = [r for r in rules if r["source"] == "export"]
    original = short(top.get("statement") or "", 500)
    statement = original or ("This export carries no service-level information." if not items else "")
    summary_sentence = ""
    if not items:
        statement = statement or "The export has no assignment steps."
    else:
        words = [("follows_case", "follow the deadline of the whole case"), ("configured", "state a deadline"), ("none_configured", "have no deadline set on the step itself"), ("not_in_export", "are not stated in the export"),
                 ("not_parsed", "could not be read"), ("not_read", "have not been read yet")]
        parts = [f"{counts[k]} {w}" for k, w in words if counts.get(k)]
        summary_sentence = f"Of {len(items)} {'step' if len(items) == 1 else 'steps'} checked for a deadline, urgency, who does the work and timers: " + ", ".join(parts) + "."
        statement = original if (original and not rules and not top.get("case_service_levels")) else summary_sentence
    rules_statement = ""
    if export_rules:
        n = len(export_rules)
        in_use = [r for r in export_rules if r["usedBy"] or r["appliesToCase"]]
        rules_statement = f"The export holds {n} service-level rule{'' if n == 1 else 's'}. " + (
            f"{len(in_use)} of them {'is' if len(in_use) == 1 else 'are'} used by a step or by the whole case." if in_use else
            "These rules exist in the export but no step we could read points to them. The case type may still apply one by default; please confirm.")
        statement = f"{rules_statement} {summary_sentence}".strip()
        if not in_use:
            needs.append({"kind": "service-level-rule", "text": f"The export holds {n} service-level rule(s) that no step points to. Please confirm whether the case type applies one by default."})
    for c in case_block:
        if c["camunda"]["state"] == "none":
            continue
        if c["camunda"]["state"] != "built" and has_models:
            needs.append({"kind": "case-deadline", "text": f"The deadline for the whole case ({c['deadline'] or 'time not stated'}) is not built into the Camunda process yet. It becomes {CASE_CAMUNDA_PLAN}."})
        if c["confirmed"] is None:
            needs.append({"kind": "case-deadline-confirm", "text": f"Please confirm that the deadline of {c['deadline'] or 'the service level'} applies to the whole case, as read from the export. Add it as a message, a document or a screenshot."})
        elif c["confirmed"]["differs"]:
            needs.append({"kind": "case-deadline-differs", "text": "What you supplied for the case deadline differs from the export (" + ", ".join(c["confirmed"]["differs"]) + "). Please say which one is right."})
    block = {"statement": statement, "counts": counts, "items": items, "caseLevel": case_block, "serviceLevels": level_block(graph, case_block), "suppliedFacts": len([f for f in facts if not f.get("invalid")]),
             "serviceLevelRules": rules, "serviceLevelRulesStatement": rules_statement}
    if original and statement != original:
        block["statementOriginal"] = original
    return block, needs


# ------------------------------------------------------------------ performance
def scenario_results(project: Project, models_digest: str | None, family_label: str) -> tuple[dict, list[dict]]:
    bindings = read_json(project.bindings_path) or {}
    declared = [s for s in bindings.get("testScenarios", []) if isinstance(s, dict) and s.get("scenarioId")]
    run = read_json(project.run_path)
    needs: list[dict] = []
    block = {"state": "not_run", "reason": "", "ranAt": None, "ranOn": None, "items": [], "counts": {"passed": 0, "failed": 0, "not_run": 0, "total": len(declared)}}
    if not isinstance(run, dict):
        block["reason"] = f"The business scenarios have not been run on {family_label} yet."
    elif run.get("status") == "not-run":
        block["reason"] = f"The last attempt did not run any scenario: {short(run.get('reason') or 'no reason given', 200)}."
        block["ranAt"] = run.get("ranAt")
    else:
        block["ranAt"] = run.get("ranAt")
        block["ranOn"] = {"runtimeVersion": run.get("runtimeVersion"), "engine": run.get("engine")}
        changed = [k for k, v in (run.get("files") or {}).items() if not (project.root / k).is_file() or gc.sha256_file(project.root / k) != v]
        current = {p.relative_to(project.root).as_posix() for p in project.model_files()}
        added = sorted(current - set((run.get("files") or {}).keys()))
        if changed or added:
            block["state"] = "stale"
            block["reason"] = "The model changed since the last run, so those results no longer count."
        else:
            block["state"] = "ran"
    by_id = {s.get("scenarioId"): s for s in (run or {}).get("scenarios", []) if isinstance(s, dict)} if isinstance(run, dict) else {}
    static = set((run or {}).get("static") or []) if isinstance(run, dict) else set()
    for s in declared:
        sid = s["scenarioId"]
        res = by_id.get(sid) if block["state"] == "ran" else None
        expected = [e for e in s.get("coveredBpmnElementIds", []) if isinstance(e, str)]
        item = {"id": sid, "description": short(s.get("description") or s.get("expectedOutcome") or sid, 200), "kind": s.get("kind"),
                "status": "not_run", "seconds": None, "expectedCount": len(expected), "executedCount": None, "problems": [], "incidents": [], "why": ""}
        if res:
            executed = set(res.get("executedElements") or [])
            item.update(status={"pass": "passed", "not-run": "not_run"}.get(res.get("status"), "failed"), seconds=res.get("seconds"),
                        executedCount=len([e for e in expected if e in executed]), problems=[short(x, 240) for x in (res.get("failures") or [])[:5]],
                        incidents=[short(x, 200) for x in (res.get("incidents") or [])[:3]], finalState=res.get("finalState"))
            if res.get("status") == "not-run":
                item["why"] = short(res.get("notRunReason") or "It could not be run.", 240)
        elif block["state"] == "ran":
            item["why"] = "It has no executable check (it is checked on paper only)." if sid in static or not isinstance(s.get("execution"), dict) else "It was not part of the last run."
        else:
            item["why"] = block["reason"]
        block["items"].append(item)
    for item in block["items"]:
        key = {"passed": "passed", "failed": "failed"}.get(item["status"], "not_run")
        block["counts"][key] += 1
    if declared and block["state"] != "ran":
        extra = f" {block['reason']}" if isinstance(run, dict) else ""
        needs.append({"kind": "run-checks", "text": f"Run the business scenarios on {family_label} to see how the migrated workflow performs.{extra}"})
    if not declared:
        block["reason"] = block["reason"] or "No business scenarios are written yet."
        needs.append({"kind": "scenarios", "text": "No business scenarios are written for this migration yet, so nothing can be shown running."})
    for item in block["items"]:
        if item["status"] == "failed":
            needs.append({"kind": "scenario-failed", "text": f"Scenario {item['id']} failed on {family_label}: {item['problems'][0] if item['problems'] else 'see the details'}"})
    return block, needs


def unit_tests(project: Project, models_digest: str | None) -> dict:
    out = {"state": "not_run", "reason": "The automatic tests have not been run yet.", "passed": 0, "failed": 0, "skipped": 0, "total": 0, "source": ""}
    if project.target == "camunda7":
        files = project.surefire_files()
        if not files:
            return out
        newest = max(p.stat().st_mtime for p in files)
        stale = any(p.stat().st_mtime > newest for p in project.model_files())
        results = cp.junit_results(files)
        counts = {k: sum(1 for v in results.values() if v == k) for k in ("passed", "failed", "skipped")}
        out.update(counts, total=len(results), source="Maven test reports", state="stale" if stale else "ran",
                   reason="The model changed after these tests ran." if stale else "")
        return out
    data = read_json(project.results_path)
    if not isinstance(data, dict):
        return out
    run = data.get("run") if isinstance(data.get("run"), dict) else {}
    results = data.get("results") if isinstance(data.get("results"), dict) else {}
    if not run.get("executedAt") or not results:
        out["reason"] = "The test result file does not come from a finished test run."
        return out
    recorded = next((v for k, v in run.items() if k.startswith("resource") and isinstance(v, dict)), {})  # SHA-256 of each process file the run used
    stale = any(recorded.get(p.name) != gc.sha256_file(p) for p in project.model_files() if p.suffix == ".bpmn")
    statuses = [str((v.get("status") if isinstance(v, dict) else v)).lower() for v in results.values()]
    passed = sum(1 for s in statuses if s in ("passed", "pass", "ok", "success"))
    skipped = sum(1 for s in statuses if s in ("skipped", "skip"))
    out.update(passed=passed, failed=len(statuses) - passed - skipped, skipped=skipped, total=len(statuses), source="Camunda Process Test", ranAt=run.get("executedAt"),
               state="stale" if stale else "ran", reason="The model changed after these tests ran." if stale else "")
    return out


# ------------------------------------------------------------------ what a Pega item becomes (plain words, before and after the model exists)
PEGA_GENERAL = {
    "start": "A start event", "end": "An end event", "assignment": "A user task (a task for a person)", "decision": "A gateway or a decision table",
    "subprocess": "A call to another process", "utility": "An automatic step done by code (service task)",
    "connector": "An automatic step, or a connector, that calls the other system", "integration": "An automatic step, or a connector, that calls the other system",
    "wait": "A timer or wait event", "timer": "A timer or wait event", "split": "A gateway that splits the path", "join": "A gateway that brings the paths back together",
}


def construct_words(construct: str) -> str | None:
    """The Camunda thing the mapping names, in plain words; None when the mapping words do not say."""
    c = re.sub(r"[\s_-]+", "", str(construct or "").lower())
    for keys, words in ((("usertask",), "A user task (a task for a person)"), (("businessrule", "dmn", "decisiontable"), "A decision table that the process calls"),
                        (("callactivity", "subprocess"), "A call to another process"), (("gateway",), "A gateway that chooses the path"),
                        (("startevent",), "A start event"), (("endevent",), "An end event"), (("timer", "boundary", "catchevent"), "A timer or wait event"),
                        (("servicetask", "scripttask", "sendtask", "delegate", "worker", "connector"), "An automatic step done by code (service task)"),
                        (("sequenceflow",), "The path to the next step")):
        if any(k in c for k in keys):
            return words
    return None


def will_become(node: dict, row: dict | None) -> dict:
    """What one Pega step will become, from the mapping when it has an entry and otherwise from what that kind of step generally becomes."""
    ptype = str(node.get("type") or "").lower()
    if row and row.get("status") == "unsupported":
        return {"text": "Not moved automatically: " + (short(plain_reason(row.get("reason") or "")) or "the mapping says it is left out."), "source": "mapping", "moves": False}
    text = construct_words(row.get("c7Construct")) if row else None
    source = "mapping" if text else "general"
    text = text or PEGA_GENERAL.get(ptype, "A step in the Camunda process")
    routing = node.get("routing") if isinstance(node.get("routing"), dict) else {}
    if text.startswith("A user task") and routing.get("work_basket"):
        text = f"A user task for the group “{short(routing['work_basket'], 60)}” (the Pega work queue it goes to)"
    return {"text": text, "source": source, "moves": True}


# ------------------------------------------------------------------ what the export holds but is not converted
CATALOGUE = [
    ("rest", "Calls to other systems over REST", "A REST connector, or code that calls the same service. The real endpoint must be supplied."),
    ("generativeAi", "Generative AI connections", "An AI agent step, or code that calls the same AI service. The provider and the access to it must be supplied."),
    ("email", "Email services and email listeners", "An email connector, or a start event fed by a mailbox. The mailbox details must be supplied."),
    ("correspondence", "Correspondence (letters and emails written from templates)", "An email template that an automatic step (service task) sends."),
    ("workbaskets", "Work queues (workbaskets)", "A Camunda group or queue that tasks are given to."),
    ("accessGroups", "Access groups", "Camunda groups. Who may see and do what must be set up again by a person; Camunda does not copy Pega’s access rules by itself."),
    ("roles", "Access roles", "Camunda groups and permissions, set up again by a person."),
    ("rulesets", "Rulesets and their versions", "Not moved. They show which version of each rule was exported; they do not become anything in Camunda."),
    ("reports", "Report definitions", "Not moved. A person decides which reports are still needed and where their data would come from."),
    ("jobs", "Background jobs and agents", "A timer start event, or a scheduled job."),
]
_MAX_NAMES = 25
_RS_VERSION = re.compile(r"\d{2}-\d{2}-\d{2}")


def _catalogue_key(instance_class: str) -> str | None:
    c = instance_class.upper()
    if c.startswith("HISTORY-"):
        return None
    if c.startswith("RULE-CONNECT-REST"):
        return "rest"
    if c.startswith("RULE-CONNECT-GENERATIVEAI") or "GENERATIVEAI" in c or "GENAI" in c:
        return "generativeAi"
    if c.startswith("RULE-SERVICE-EMAIL") or "EMAILLISTENER" in c or "EMAIL-LISTENER" in c:
        return "email"
    if c.startswith("RULE-OBJ-CORR"):
        return "correspondence"
    if "WORKBASKET" in c or "WORK-BASKET" in c:
        return "workbaskets"
    if "ACCESSGROUP" in c or "ACCESS-GROUP" in c:
        return "accessGroups"
    if c.startswith("RULE-ACCESS-ROLE-NAME") or c.startswith("RULE-ACCESS-ROLE-OBJ"):
        return "roles"
    if c.startswith("RULE-OBJ-REPORT-DEFINITION"):
        return "reports"
    if any(t in c for t in ("AGENT-QUEUE", "AGENT-SCHEDULE", "JOBSCHEDULER", "QUEUEPROCESSOR")):
        return "jobs"
    return None


def export_catalogue(graph: dict) -> dict:
    """What the export holds that is not carried over by itself, counted from the graph's instance list. Names are rule names only. When the list was not read
    nothing is claimed: a group is "none_found" only when the list exists."""
    instances = [i for i in graph.get("instance_inventory") or [] if isinstance(i, dict)]
    available = bool(instances)
    names: dict[str, dict[str, str]] = {k: {} for k, _, _ in CATALOGUE}
    ruleset_versions: dict[str, set[str]] = {}
    for i in instances:
        cls = str(i.get("instance_class") or "")
        if cls.upper().startswith("HISTORY-"):
            continue
        key = _catalogue_key(cls)
        label = short(i.get("rule_name") or i.get("instance_name") or "", 80)
        if key and label:
            names[key].setdefault(label.upper(), label)
        rs = str(i.get("ruleset") or "").strip()
        if rs:
            name, _, inline = rs.partition(":")
            rule_version = str(i.get("rule_version") or "").strip()
            version = inline.strip() or (rule_version if _RS_VERSION.fullmatch(rule_version) else "")
            ruleset_versions.setdefault(short(name, 80), set())
            if version:
                ruleset_versions[short(name, 80)].add(version)
        if cls.upper().startswith("RULE-RULESET-") and label:
            ruleset_versions.setdefault(label, set())
    names["rulesets"] = {n.upper(): n + (" (versions " + ", ".join(sorted(v)) + ")" if v else " (version not stated)") for n, v in sorted(ruleset_versions.items())}
    groups = []
    for key, title, becomes in CATALOGUE:
        found = sorted(names[key].values(), key=str.lower)
        status = "unknown" if not available else "found" if found else "none_found"
        groups.append({"key": key, "title": title, "count": len(found), "names": found[:_MAX_NAMES], "namesMore": max(0, len(found) - _MAX_NAMES), "status": status, "becomes": becomes})
    return {"available": available, "groups": groups}


def catalogue_needs(cat: dict) -> list[dict]:
    """What the export cannot tell us, as questions to the person (never answered here)."""
    by = {g["key"]: g for g in cat["groups"]}
    out = [{"kind": "catalogue-rulesets", "text": "Tell us which ruleset versions are deployed in production, so we know the exported versions are the live ones."},
           {"kind": "catalogue-open-cases", "text": "Tell us what happens to cases that are open now (finish them in Pega, or move them) and roughly how many cases a month there are."}]
    integrations = [by[k]["title"].lower() for k in ("rest", "generativeAi", "email") if by[k]["count"]]
    if integrations:
        out.append({"kind": "catalogue-integrations", "text": "Describe in business words what each of these does and who owns it: " + ", ".join(integrations) + "."})
    jobs = by["jobs"]
    out.append({"kind": "catalogue-jobs", "text": "Confirm that there are no background jobs." if jobs["status"] == "none_found" else
                "Confirm which background jobs exist; the export list could not be read." if jobs["status"] == "unknown" else "Tell us what each background job does and how often it runs."})
    return out


# ------------------------------------------------------------------ assembling
def verdict_text(summary: dict, perf: dict, label: str, version_label: str, ready: bool, problem: str) -> str:
    if not ready:
        return problem
    steps = summary["steps"]
    total = steps["found"]
    first = f"{steps['migrated']} of {total} Pega steps are the same as in Pega"
    if steps["difference"]:
        first += f"; {steps['difference']} {'is' if steps['difference'] == 1 else 'are'} changed (each one says what is different)"
    if steps["yet_to_migrate"]:
        first += f"; {steps['yet_to_migrate']} not done yet"
    if steps["not_migrated"]:
        first += f"; {steps['not_migrated']} not carried over"
    if steps["decision"]:
        first += f"; {steps['decision']} need your decision"
    if summary["workflows"]["yet_to_migrate"]:
        first += f"; {summary['workflows']['yet_to_migrate']} of {summary['workflows']['found']} workflows not done yet"
    if summary["workflows"]["not_migrated"]:
        first += f"; {summary['workflows']['not_migrated']} of {summary['workflows']['found']} workflows not carried over"
    sc = perf["scenarios"]
    if sc["state"] == "ran" and sc["counts"]["total"]:
        ran = sc["counts"]["passed"] + sc["counts"]["failed"]
        second = f"{sc['counts']['passed']} of {sc['counts']['total']} business scenarios pass on {label}" + (f" ({version_label})" if version_label else "")
        if ran < sc["counts"]["total"]:
            second += f"; {sc['counts']['total'] - ran} could not be run"
    elif sc["state"] == "stale":
        second = f"The business scenarios last ran on an older model, so they need running again on {label}"
    else:
        second = f"The business scenarios have not been run on {label} yet"
    return f"{first}. {second}."


def build(root: Path, graph_path: Path | None = None) -> dict:
    p = Project(root, graph_path)
    inputs = p.inputs()
    report: dict = {"schemaVersion": SCHEMA_VERSION, "slug": p.slug, "state": "ready", "target": p.target, "title": f"Migration to {p.label}",
                    "camundaVersionSelected": p.engine_version, "inputs": inputs, "inputsDigest": inputs_digest(inputs)}
    needs: list[dict] = []
    problems: list[str] = []
    graph = read_json(p.graph_path) if pg.is_pega_graph(p.graph_path) else None
    has_models = bool(p.model_files())
    models = Models(p)
    label = p.label or "Camunda"
    version_label = ""
    run = read_json(p.run_path)
    rv = run.get("runtimeVersion") if isinstance(run, dict) else None
    if isinstance(rv, str) and rv:
        version_label = f"Run {rv}"
    elif p.engine_version:
        version_label = f"version {p.engine_version}"
    empty_counts = {"found": 0, "migrated": 0, "difference": 0, "yet_to_migrate": 0, "not_migrated": 0, "decision": 0}
    preview = not has_models
    report["phase"] = "preview" if preview else "results"
    report.update(summary={k: dict(empty_counts) for k in ("workflows", "steps", "decisions", "connectors", "conditions")} | {"dataTables": {"found": 0, "tracked": False}},
                  workflows=[], operational={"statement": "", "counts": {}, "items": [], "suppliedFacts": 0}, needs=[])
    perf_scen, scen_needs = scenario_results(p, inputs["models"]["sha256"], label)
    perf = {"runtime": {"family": p.label, "selectedVersion": p.engine_version, "ranOnVersion": rv if isinstance(rv, str) else None},
            "scenarios": perf_scen, "unitTests": unit_tests(p, inputs["models"]["sha256"])}
    report["performance"] = perf
    if graph is None:
        report["state"] = "no-graph"
        problem = "The Pega project is not available, so there is nothing to compare the Camunda workflow with yet."
        report["verdict"] = problem
        report["needs"] = [{"kind": "graph", "text": "The Pega project file (pega-graph.json) is missing or unreadable. Hand the Pega project over again."}]
        report["technical"] = technical(p, models, [problem])
        report["exportCatalogue"] = {"available": False, "groups": []}
        report["notMoved"] = []
        return report
    mapping = read_json(p.mapping_path)
    rows: dict[str, dict] = {}
    matrix_ok = False
    if mapping is None:
        problems.append("The Pega-to-Camunda mapping has not been written yet, so nothing can be shown as migrated.")
    else:
        issues = gc.validate_schema(mapping, MAPPING_SCHEMA)
        if issues:
            problems.append("The mapping file is not in the expected form, so it was not used: " + short("; ".join(issues[:2]), 200))
        else:
            matrix_ok = True
            rows = {r["pegaId"]: r for r in mapping["rows"]}
            if mapping["meta"].get("pegaGraphSha256") != inputs["pegaGraph"]["sha256"]:
                problems.append("The Pega project changed after the mapping was written, so the mapping may be out of date.")
            if mapping["meta"].get("slug") != p.slug:
                problems.append("The mapping belongs to a different project and was not used.")
                matrix_ok, rows = False, {}
    if not has_models:
        problems.append(f"No {label} workflow model has been built yet.")
    elif models.broken:
        problems.append("A workflow model could not be read: " + ", ".join(models.broken))
    scen_by_id = {i["id"]: i for i in perf_scen["items"]}
    cats = {"workflows": [], "steps": [], "decisions": [], "connectors": [], "conditions": []}
    flows = []
    set_known_names(graph_inventory(graph))
    for w in graph_inventory(graph):
        wid = w.get("id")
        wname = w.get("display_name") or w.get("flow_name") or wid
        wrow = rows.get(wid)
        w_become = will_become({"type": "process"}, wrow) if wrow and wrow.get("status") == "unsupported" else {"text": "A Camunda process", "source": "mapping" if wrow else "general", "moves": True}
        wstatus, wreason = row_status(wrow, models, has_models, "workflow", short(wname, 120), len(graph_inventory(graph)) > 1) if matrix_ok else ("yet_to_migrate", "The mapping has not been written yet.")
        entry = {"pegaId": wid, "name": short(wname, 120), "isSystemFlow": bool(w.get("is_system_flow")), "status": wstatus, "statusWord": STATUS_WORDS[wstatus], "reason": wreason,
                 "camunda": models.describe(wrow.get("bpmnElementId")) if wrow else None, "willBecome": w_become, "steps": [], "connections": []}
        if wrow and original_reason(wrow) and matrix_ok:
            entry["reasonOriginal"] = original_reason(wrow)
        cats["workflows"].append({"status": wstatus})
        for n in w.get("nodes", []):
            pid = f"{wid}/{n.get('id')}"
            row = rows.get(pid)
            st, reason = row_status(row, models, has_models, n.get("type")) if matrix_ok else ("yet_to_migrate", "The mapping has not been written yet.")
            sc = scen_by_id.get(row.get("testId")) if row and row.get("testId") else None
            step = {"pegaId": pid, "name": short(n.get("display_name") or n.get("id"), 120), "label": endpoint_label(w.get("nodes", []), n.get("id")), "pegaType": n.get("type"), "status": st, "statusWord": STATUS_WORDS[st], "reason": reason,
                    "camunda": models.describe(row.get("bpmnElementId")) if row else None, "how": short(row.get("c7Construct") if row else "", 160),
                    "evidence": short(row.get("evidence") if row else "", 200), "scenario": {"id": sc["id"], "status": sc["status"]} if sc else None,
                    "willBecome": will_become(n, row if matrix_ok else None)}
            described_step = step["camunda"]
            note = implementation_note(str(row.get("reason") or ""), (described_step or {}).get("implementation")) if row and matrix_ok else ""
            if note:
                step["implementationNote"] = note
            if matrix_ok and original_reason(row):
                step["reasonOriginal"] = original_reason(row)
            entry["steps"].append(step)
            cats[node_category(n)].append({"status": st})
        for e in w.get("edges", []):
            if not e.get("condition"):
                continue
            pid = f"{wid}/{e.get('id')}"
            row = rows.get(pid)
            st, reason = row_status(row, models, has_models, "condition") if matrix_ok else ("yet_to_migrate", "The mapping has not been written yet.")
            cond = e.get("condition") if isinstance(e.get("condition"), dict) else {}
            when_text = condition_words(cond, w.get("nodes", []), e.get("from"))
            conn_original = original_reason(row) if matrix_ok else ""
            entry["connections"].append({**({"reasonOriginal": conn_original} if conn_original else {}), "pegaId": pid, "from": e.get("from"), "to": e.get("to"), "fromLabel": endpoint_label(w.get("nodes", []), e.get("from")), "toLabel": endpoint_label(w.get("nodes", []), e.get("to")),
                                         "when": short(when_text, 100),
                                         "status": st, "statusWord": STATUS_WORDS[st], "reason": reason, "camunda": models.describe(row.get("bpmnElementId")) if row else None})
            cats["conditions"].append({"status": st})
        flows.append(entry)
    # Steps of one kind are counted together: a decision or a connector is also a step of its workflow, so "steps" holds every node.
    all_nodes = cats["steps"] + cats["decisions"] + cats["connectors"]
    summary = {"workflows": tally(cats["workflows"]), "steps": tally(all_nodes), "decisions": tally(cats["decisions"]), "connectors": tally(cats["connectors"]),
               "conditions": tally(cats["conditions"]), "dataTables": {"found": len(graph.get("schema_objects") or []), "tracked": False}}
    report["summary"] = summary
    report["workflows"] = flows
    ops, ops_needs = operational_block(graph, p.graph_path, rows, models, has_models, matrix_ok)
    report["operational"] = ops
    for w in flows:
        for s in w["steps"] + w["connections"]:
            if s["status"] == "not_migrated":
                needs.append({"kind": "not-migrated", "text": f"{w['name']}: {s['label'] if s.get('label') else 'the path from ' + s.get('fromLabel', 'a step') + ' to ' + s.get('toLabel', 'another step')} is not carried over. {s['reason']}".strip()})
    if summary["dataTables"]["found"]:
        needs.append({"kind": "data", "text": f"The Pega project holds {summary['dataTables']['found']} database table(s). The migration report does not track data; check the database design covers them."})
    cat = export_catalogue(graph)
    report["exportCatalogue"] = cat
    not_moved = []
    for w in flows:
        if w["willBecome"]["moves"] is False:
            not_moved.append({"text": f"{w['name']}: the whole workflow. {w['willBecome']['text']}"})
        for s_ in w["steps"]:
            if s_["willBecome"]["moves"] is False:
                not_moved.append({"text": f"{w['name']}: “{s_['name']}”. {s_['willBecome']['text']}"})
    report["notMoved"] = not_moved[:MAX_NEEDS]
    needs = problems_as_needs(problems) + needs + ops_needs + catalogue_needs(cat) + ([] if preview else scen_needs)
    report["needs"] = needs[:MAX_NEEDS]
    report["needsTruncated"] = max(0, len(needs) - MAX_NEEDS)
    report["problems"] = problems
    ready = matrix_ok
    report["state"] = "ready" if ready else "no-matrix"
    report["verdict"] = verdict_text(summary, perf, label, version_label, True, "")
    if not matrix_ok:
        report["verdict"] = (f"0 of {summary['steps']['found']} Pega steps can be shown as migrated yet. " + (problems[0] if problems else "") ).strip()
    if preview:
        n_flows = summary["workflows"]["found"]
        report["verdict"] = (f"Preview: {summary['steps']['found']} steps in {n_flows} Pega {'workflow' if n_flows == 1 else 'workflows'} were found. Nothing is built in {label} yet, so this shows what each item will become. "
                             + ("" if matrix_ok else "The Pega-to-Camunda mapping has not been written yet, so each item shows what that kind of item generally becomes. ")
                             + (f"{len(not_moved)} {'item cannot' if len(not_moved) == 1 else 'items cannot'} be moved automatically and need a person." if not_moved else "No item is known yet that cannot be moved automatically."))
    report["technical"] = technical(p, models, problems)
    return report


def problems_as_needs(problems: list[str]) -> list[dict]:
    return [{"kind": "input", "text": x} for x in problems]


def technical(p: Project, models: Models, problems: list[str]) -> dict:
    return {"generator": ".claude/skills/pega-camunda8-e2e-pipeline/scripts/pega_migration_report.py", "engine": p.engine, "camundaVersion": p.engine_version,
            "files": {"pegaGraph": str(p.graph_path.name), "mapping": p.mapping_path.name, "bindings": p.bindings_path.name, "scenarioRun": p.run_path.name,
                      "testResults": p.results_path.name if p.target == "camunda8" else "backend/target/surefire-reports"},
            "processes": sorted(i for i, (_, el) in models.index.items() if local(el) == "process"), "modelFiles": [b.path.name for b in models.files], "notes": problems}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Pega migration report: what was migrated and how it performs on the chosen Camunda runtime.")
    ap.add_argument("--project", required=True)
    ap.add_argument("--out")
    ap.add_argument("--pega-graph", help="default: BRD/<slug>/pega-graph.json")
    ap.add_argument("--if-stale", action="store_true", help="write only when an input changed (or no report exists)")
    ap.add_argument("--json", action="store_true", help="print the report")
    a = ap.parse_args(argv)
    root = Path(a.project).resolve()
    state = read_json(root / pp.STATE_DIR / "generation-state.json") or {}
    if state.get("engine") not in TARGETS:
        print("This is not a Pega project built for Camunda 7 or 8, so there is no migration report.", file=sys.stderr)
        return 2
    out = Path(a.out) if a.out else root / report_name(root.name)
    graph_path = Path(a.pega_graph) if a.pega_graph else None
    if a.if_stale:
        old = read_json(out)
        now = Project(root, graph_path).inputs()
        if isinstance(old, dict) and old.get("schemaVersion") == SCHEMA_VERSION and old.get("inputsDigest") == inputs_digest(now):
            print(f"fresh: {out}")
            return 0
    report = build(root, graph_path)
    gc.atomic_write(out, json.dumps(report, indent=2, ensure_ascii=False, sort_keys=True) + "\n")
    print(json.dumps(report, indent=2, ensure_ascii=False) if a.json else f"{report['verdict']}\nReport: {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
