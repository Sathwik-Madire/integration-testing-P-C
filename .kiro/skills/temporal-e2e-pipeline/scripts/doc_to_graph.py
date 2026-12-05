"""
doc_to_graph.py  --  BRD => Source-Traceable Temporal Knowledge Graph (schema v1.0)

Generic for any business domain: node types model Temporal primitives (activities, signals,
queries, updates, timers, sagas, child workflows, persistence), never a specific process.

7-layer pipeline:
  Layer 1 -- PARSE      : ingest PDF/DOCX/MD/image, SHA-256, bounding boxes
  Layer 2 -- EXTRACT    : Claude Code supplies semantic extraction as JSON (no model is called here)
  Layer 3 -- NORMALISE  : validate enums, verify fragments against the source, build nodes
  Layer 4 -- CONNECT    : edges from explicit references declared in the extraction
  Layer 5 -- FLAG       : capabilityFlags computed deterministically from node attributes
  Layer 6 -- MERGE      : multi-source dedup with reference rewriting (no dangling ids)
  Layer 7 -- EMIT       : projects/<slug>/requirements/<slug>-req-graph.json + -design-bindings.json

Usage:
    python .claude/skills/temporal-e2e-pipeline/scripts/doc_to_graph.py --sources BRD/requirements.pdf \
      --project-name "Customer Onboarding" --prepare-extraction
    # Claude Code reads projects/<slug>/requirements/<slug>-extraction-input.json and writes
    # projects/<slug>/requirements/<slug>-semantic-extraction.json
    python .claude/skills/temporal-e2e-pipeline/scripts/doc_to_graph.py --sources BRD/requirements.pdf \
      --project-name "Customer Onboarding" \
      --semantic-extraction customer-onboarding/requirements/customer-onboarding-semantic-extraction.json
    python .claude/skills/temporal-e2e-pipeline/scripts/doc_to_graph.py --sources BRD/requirements.pdf \
      --project-name "Customer Onboarding" --dry-run     # deterministic heuristics, tests only

Output:
    projects/<slug>/requirements/<slug>-req-graph.json          (IMMUTABLE once Stage 1 is approved)
    projects/<slug>/requirements/<slug>-design-bindings.json    (mutable per stage)
"""
from __future__ import annotations

__version__ = "temporal-doc_to_graph-v1.0"

import argparse
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
import graph_common as gc  # noqa: E402
import project_paths as pp  # noqa: E402
import agentic  # noqa: E402

SCHEMA_VERSION = "1.0"
ENGINE = "temporal"
_SCHEMA_PATH = Path(__file__).parent / "graph_schema.json"

ID_PREFIXES = {"actor": "A", "step": "R", "activity": "ACT", "interaction": "INT", "timer": "TMR",
               "compensation": "SAGA", "decision": "D", "entity": "ENT", "open-question": "Q"}
# list-valued fields that hold node ids and must be rewritten on remap / merge / renumber
REF_FIELDS = ("actors", "compensates", "relatedNodes")

ENUMS = {
    "actorKind": ("human", "internal-system", "external-system", "ai-agent"),
    "executionShape": ("single", "sequential", "parallel-fanout", "loop", "child-workflow"),
    "aiTier": ("full-agent", "llm-tool-call", "none"),
    "sideEffect": ("none", "read", "write", "external-call"),
    "executionHint": ("normal", "local"),
    "retryHint": ("retry-transient", "no-retry", "unspecified"),
    "interactionKind": ("signal", "query", "update"),
    "timerKind": ("delay", "deadline", "sla", "reminder", "timeout", "schedule"),
    "order": ("reverse", "parallel", "custom"),
    "classification": ("deterministic-function", "rules-activity", "external-rules-engine", "human-judgment", "blocked"),
    "severity": ("blocking", "informational"),
}
ENUM_DEFAULTS = {
    "actorKind": "internal-system", "executionShape": "single", "aiTier": "none", "sideEffect": "external-call",
    "executionHint": "normal", "retryHint": "unspecified", "interactionKind": "signal", "timerKind": "delay",
    "order": "reverse", "classification": "blocked", "severity": "informational",
}

EXTRACTION_INSTRUCTIONS = """Extract only source-supported requirements for a Temporal workflow application. Be domain-neutral: model what the source says, using the primitives below. For every source return an object with this exact structure (ids unique within each source; every cross-reference uses those ids):
{
  "actors":        [{"id":"A<N>","label":"","actorKind":"human|internal-system|external-system|ai-agent","sourceTerms":[""],"fragment":"","page":null,"line":null,"bbox":null,"confidence":0.0}],
  "steps":         [{"id":"R<N>","seq":1,"summary":"","actors":["A<N>"],"dependsOn":["R<N>"],"rules":[""],"openItems":[{"text":"","severity":"blocking|informational"}],"executionShape":"single|sequential|parallel-fanout|loop|child-workflow","requiresHuman":false,"longRunning":false,"aiTier":"full-agent|llm-tool-call|none","aiTierRationale":"","fragment":"","page":null,"line":null,"bbox":null,"confidence":0.0}],
  "activities":    [{"id":"ACT<N>","label":"","stepIds":["R<N>"],"targetSystem":"","sideEffect":"none|read|write|external-call","executionHint":"normal|local","idempotencyRequired":true,"timeoutHint":"","retryHint":"retry-transient|no-retry|unspecified","taskQueueHint":"","fragment":"","page":null,"line":null,"bbox":null,"confidence":0.0}],
  "interactions":  [{"id":"INT<N>","label":"","stepIds":["R<N>"],"interactionKind":"signal|query|update","actors":["A<N>"],"payloadHint":"","returnHint":"","validationRequired":false,"fragment":"","page":null,"line":null,"bbox":null,"confidence":0.0}],
  "timers":        [{"id":"TMR<N>","label":"","stepIds":["R<N>"],"timerKind":"delay|deadline|sla|reminder|timeout|schedule","durationHint":"","scheduleHint":"","onExpiry":"","fragment":"","page":null,"line":null,"bbox":null,"confidence":0.0}],
  "compensations": [{"id":"SAGA<N>","label":"","compensates":["ACT<N>"],"trigger":"","order":"reverse|parallel|custom","fragment":"","page":null,"line":null,"bbox":null,"confidence":0.0}],
  "decisions":     [{"id":"D<N>","label":"","stepIds":["R<N>"],"classification":"deterministic-function|rules-activity|external-rules-engine|human-judgment|blocked","classificationReason":"","inputs":[""],"outputs":[""],"fragment":"","page":null,"line":null,"bbox":null,"confidence":0.0}],
  "entities":      [{"id":"ENT<N>","label":"","fields":[""],"lifecycle":"","stepIds":["R<N>"],"activityIds":["ACT<N>"],"fragment":"","page":null,"line":null,"bbox":null,"confidence":0.0}],
  "openQuestions": [{"id":"Q<N>","text":"","severity":"blocking|informational","stepIds":["R<N>"],"fragment":"","page":null,"line":null,"bbox":null,"confidence":1.0}]
}
Classification rules (apply to the source, never to an assumed domain):
- ACTIVITY: any I/O, database/file/network access, message or email, payment, LLM call, or anything non-deterministic. Pure logic is NOT an activity.
- SIGNAL: asynchronous external event or human approval the workflow waits for. QUERY: read-only status inquiry. UPDATE: synchronous change that must be validated and answered.
- TIMER: any stated duration, deadline, SLA, reminder or timeout. timerKind=schedule for recurring work (put the recurrence in scheduleHint).
- COMPENSATION: an explicit undo/rollback/reversal required when a later step fails.
- DECISION classification: deterministic-function (pure rule), rules-activity (needs a data lookup), external-rules-engine (owned by another system), human-judgment (a person decides), blocked (rules not enumerated).
- ENTITY: a business record the source requires to persist beyond workflow history.
Preserve exact supporting fragments. Never invent requirements: when something is missing or ambiguous, create an openQuestion (blocking when design cannot proceed without it). Return valid JSON only."""

# ------------------------------------------------------------------ heuristic extraction (tests / --dry-run only)
_SENT_SPLIT = re.compile(r"(?<=[.!?])\s+")
_ROLE_WORDS = ("user", "customer", "client", "applicant", "agent", "manager", "administrator", "reviewer", "approver",
               "officer", "employee", "operator", "supervisor", "team", "requester", "vendor", "owner")
_SYSTEM_WORDS = ("system", "service", "platform", "gateway", "api", "database", "queue")
_MODAL = re.compile(r"\b(shall|must|will|should|can|may)\b", re.I)
_DURATION = re.compile(r"\b(\d+)\s*(second|minute|hour|day|week|month)s?\b", re.I)
_RECURRING = re.compile(r"\b(every|daily|weekly|monthly|nightly|cron|recurring|periodic)\b", re.I)
_ACTIVITY_WORDS = ("call", "send", "notify", "email", "charge", "debit", "credit", "fetch", "retrieve", "submit to",
                   "publish", "upload", "download", "write to", "persist", "store", "reserve", "book", "invoke")
_SIGNAL_WORDS = ("approve", "approval", "wait for", "waits for", "confirm", "cancel request", "on receipt", "when notified")
_QUERY_WORDS = ("view status", "check status", "track", "inquire", "get status", "look up status")
_COMPENSATE_WORDS = ("rollback", "roll back", "undo", "refund", "revert", "compensate", "reverse the")
_PERSIST_WORDS = ("persist", "store", "record in", "save", "database", "audit trail")
_QUESTION_WORDS = ("tbd", "to be determined", "unclear", "unknown", "todo", "open question")


def _frag(sent):
    return {"fragment": sent, "page": None, "line": None, "bbox": None}


def _heuristic_extract(full_text: str) -> dict:
    sentences = [s.strip() for s in _SENT_SPLIT.split(re.sub(r"\s+", " ", full_text or "")) if s.strip()]
    out = {k: [] for k in ("actors", "steps", "activities", "interactions", "timers", "compensations", "decisions",
                           "entities", "openQuestions")}
    seen_actors: dict[str, str] = {}
    n = {k: 0 for k in out}

    def nid(kind, prefix):
        n[kind] += 1
        return f"{prefix}{n[kind]}"

    for sent in sentences:
        low = sent.lower()
        if any(k in low for k in _QUESTION_WORDS) or low.endswith("?"):
            out["openQuestions"].append({"id": nid("openQuestions", "Q"), "text": sent, "severity": "blocking" if any(k in low for k in ("tbd", "unclear", "unknown")) else "informational",
                                         "stepIds": [], "confidence": 0.6, **_frag(sent)})
            continue
        actor_ids = []
        for role in _ROLE_WORDS + _SYSTEM_WORDS:
            if re.search(rf"\b{role}s?\b", low):
                if role not in seen_actors:
                    aid = nid("actors", "A")
                    seen_actors[role] = aid
                    out["actors"].append({"id": aid, "label": role.capitalize(), "sourceTerms": [role], "confidence": 0.5,
                                          "actorKind": "internal-system" if role in _SYSTEM_WORDS else "human", **_frag(sent)})
                actor_ids.append(seen_actors[role])
        if not (_MODAL.search(sent) or actor_ids or re.match(r"^\s*\d+[.)]\s", sent)):
            continue
        sid = nid("steps", "R")
        step = {"id": sid, "seq": n["steps"], "summary": sent[:280], "actors": actor_ids[:2], "dependsOn": [], "rules": [],
                "openItems": [], "executionShape": "single", "requiresHuman": any(k in low for k in _SIGNAL_WORDS),
                "longRunning": False, "aiTier": "none", "aiTierRationale": "", "confidence": 0.5, **_frag(sent)}
        out["steps"].append(step)
        if n["steps"] > 1:
            step["dependsOn"] = [f"R{n['steps'] - 1}"]
        if any(k in low for k in _ACTIVITY_WORDS):
            out["activities"].append({"id": nid("activities", "ACT"), "label": sent[:60], "stepIds": [sid], "targetSystem": "",
                                      "sideEffect": "external-call", "executionHint": "normal", "idempotencyRequired": True,
                                      "timeoutHint": "", "retryHint": "unspecified", "taskQueueHint": "", "confidence": 0.5, **_frag(sent)})
        if any(k in low for k in _SIGNAL_WORDS):
            out["interactions"].append({"id": nid("interactions", "INT"), "label": sent[:60], "stepIds": [sid], "interactionKind": "signal",
                                        "actors": actor_ids[:1], "payloadHint": "", "returnHint": "", "validationRequired": False,
                                        "confidence": 0.5, **_frag(sent)})
        elif any(k in low for k in _QUERY_WORDS):
            out["interactions"].append({"id": nid("interactions", "INT"), "label": sent[:60], "stepIds": [sid], "interactionKind": "query",
                                        "actors": actor_ids[:1], "payloadHint": "", "returnHint": "", "validationRequired": False,
                                        "confidence": 0.5, **_frag(sent)})
        dur = _DURATION.search(sent)
        if dur or _RECURRING.search(sent):
            recurring = bool(_RECURRING.search(sent)) and not dur
            out["timers"].append({"id": nid("timers", "TMR"), "label": sent[:60], "stepIds": [sid],
                                  "timerKind": "schedule" if recurring else "delay",
                                  "durationHint": dur.group(0) if dur else "", "scheduleHint": _RECURRING.search(sent).group(0) if recurring else "",
                                  "onExpiry": "", "confidence": 0.5, **_frag(sent)})
        if any(k in low for k in _COMPENSATE_WORDS):
            prior = [a["id"] for a in out["activities"][:-1]][-1:] or []
            out["compensations"].append({"id": nid("compensations", "SAGA"), "label": sent[:60], "compensates": prior, "trigger": "",
                                         "order": "reverse", "confidence": 0.5, **_frag(sent)})
        if any(k in low for k in _PERSIST_WORDS):
            out["entities"].append({"id": nid("entities", "ENT"), "label": sent[:60], "fields": [], "lifecycle": "", "stepIds": [sid],
                                    "activityIds": [], "confidence": 0.5, **_frag(sent)})
    return out


# ------------------------------------------------------------------ Layer 2: EXTRACT
_REQUIRED_KEYS = {"actors", "steps", "activities", "interactions", "timers", "compensations", "decisions", "entities", "openQuestions"}


def extract_from_source(source_id, full_text, dry_run=False, semantic_result=None):
    if dry_run:
        print("  [heuristic] --dry-run: deterministic keyword extraction (tests only)")
        return _heuristic_extract(full_text), "heuristic", "n/a"
    if semantic_result is None:
        raise RuntimeError("Semantic extraction is required. Run --prepare-extraction, have Claude Code write the "
                           "semantic extraction JSON, then pass --semantic-extraction <file>.")
    raw = semantic_result.get("extraction", semantic_result)
    missing = _REQUIRED_KEYS - set(raw)
    if missing:
        raise ValueError(f"Semantic extraction for {source_id} is missing: {sorted(missing)}")
    return raw, semantic_result.get("extractionModel", "claude-code"), semantic_result.get("extractionModelVersion", "current-session")


def prepare_extraction_bundle(source_paths, slug, project_name):
    out = gc.project_dir(slug) / pp.REQUIREMENTS_DIR / f"{slug}-extraction-input.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    sources = []
    for idx, src in enumerate(source_paths):
        text, pages = gc.parse_source(src)
        sources.append({"id": f"S{idx + 1}", "file": str(src), "sha256": gc.sha256_file(src), "text": text, "pages": pages})
    empty = {k: [] for k in sorted(_REQUIRED_KEYS)}
    bundle = {
        "schemaVersion": SCHEMA_VERSION, "engine": ENGINE, "slug": slug, "projectName": project_name,
        "promptVersion": __version__, "instructions": EXTRACTION_INSTRUCTIONS,
        "outputContract": {"extractionModel": "claude-code", "extractionModelVersion": "current-session",
                           "sources": {"S1": {"sourceSha256": "copy sha256 from the input source", "extraction": empty}}},
        "sources": sources,
    }
    gc.atomic_write(out, json.dumps(bundle, indent=2, ensure_ascii=False))
    print(f"Claude Code extraction bundle written: {out}")
    return out


def load_semantic_extraction(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data.get("sources"), dict):
        raise ValueError("Semantic extraction must contain a sources object keyed by S1, S2, ...")
    return data


# ------------------------------------------------------------------ Layer 3: NORMALISE
def _enum(value, name, warnings, where):
    if value in ENUMS[name]:
        return value
    if value not in (None, ""):
        warnings.append(f"{where}: invalid {name}={value!r}; using {ENUM_DEFAULTS[name]!r}")
    return ENUM_DEFAULTS[name]


def normalise_extraction(raw, sid, pages, model, model_version, full_text):
    """Build typed nodes from one source's extraction. Returns (nodes, edges, warnings).
    Ids get a `_<sid>` suffix so sources cannot collide; every cross-reference is remapped the same way."""
    warnings: list[str] = []
    nodes: list[dict] = []
    edges: list[dict] = []
    remap = lambda i: i if i.endswith(f"_{sid}") else f"{i}_{sid}"  # noqa: E731

    def common(n):
        pg, ln, bb = gc.find_bbox(n.get("fragment", ""), pages)
        ref = gc.make_source_ref(sid, n.get("fragment", ""), n.get("confidence", 0.8), model, model_version, __version__,
                                 n.get("page", pg), n.get("line", ln), n.get("bbox", bb))
        verified = gc.fragment_verified(n.get("fragment", ""), full_text)
        if not verified:
            warnings.append(f"{n.get('id', '?')}: fragment not found verbatim in source (marked unverified)")
        return {"sources": [ref], "relationship": "clean", "relatedNodes": [],
                "resolutionStatus": "clean" if verified else "unverified"}

    def edge(f, t, rel):
        edges.append({"from": remap(f), "to": remap(t), "rel": rel})

    for n in raw.get("actors", []):
        nodes.append({"id": remap(n["id"]), "type": "actor", "label": n.get("label", ""),
                      "actorKind": _enum(n.get("actorKind"), "actorKind", warnings, n["id"]),
                      "sourceTerms": n.get("sourceTerms", []), **common(n)})
    for n in raw.get("steps", []):
        nodes.append({"id": remap(n["id"]), "type": "step", "seq": n.get("seq", 0), "summary": n.get("summary", ""),
                      "actors": [remap(a) for a in n.get("actors", [])], "rules": n.get("rules", []),
                      "openItems": n.get("openItems", []),
                      "executionShape": _enum(n.get("executionShape"), "executionShape", warnings, n["id"]),
                      "requiresHuman": bool(n.get("requiresHuman", False)), "longRunning": bool(n.get("longRunning", False)),
                      "aiTier": _enum(n.get("aiTier"), "aiTier", warnings, n["id"]),
                      "aiTierRationale": n.get("aiTierRationale", ""), **common(n)})
        for a in n.get("actors", []):
            edge(n["id"], a, "performed-by")
        for d in n.get("dependsOn", []):
            edge(n["id"], d, "depends-on")
    for n in raw.get("activities", []):
        nodes.append({"id": remap(n["id"]), "type": "activity", "label": n.get("label", ""), "targetSystem": n.get("targetSystem", ""),
                      "sideEffect": _enum(n.get("sideEffect"), "sideEffect", warnings, n["id"]),
                      "executionHint": _enum(n.get("executionHint"), "executionHint", warnings, n["id"]),
                      "idempotencyRequired": bool(n.get("idempotencyRequired", True)), "timeoutHint": n.get("timeoutHint", ""),
                      "retryHint": _enum(n.get("retryHint"), "retryHint", warnings, n["id"]),
                      "taskQueueHint": n.get("taskQueueHint", ""), **common(n)})
        for s in n.get("stepIds", []):
            edge(s, n["id"], "executes-activity")
    for n in raw.get("interactions", []):
        nodes.append({"id": remap(n["id"]), "type": "interaction", "label": n.get("label", ""),
                      "interactionKind": _enum(n.get("interactionKind"), "interactionKind", warnings, n["id"]),
                      "actors": [remap(a) for a in n.get("actors", [])], "payloadHint": n.get("payloadHint", ""),
                      "returnHint": n.get("returnHint", ""), "validationRequired": bool(n.get("validationRequired", False)), **common(n)})
        for s in n.get("stepIds", []):
            edge(s, n["id"], "handled-by-interaction")
        for a in n.get("actors", []):
            edge(n["id"], a, "input-from")
    for n in raw.get("timers", []):
        nodes.append({"id": remap(n["id"]), "type": "timer", "label": n.get("label", ""),
                      "timerKind": _enum(n.get("timerKind"), "timerKind", warnings, n["id"]),
                      "durationHint": n.get("durationHint", ""), "scheduleHint": n.get("scheduleHint", ""),
                      "onExpiry": n.get("onExpiry", ""), **common(n)})
        for s in n.get("stepIds", []):
            edge(s, n["id"], "has-timer")
    for n in raw.get("compensations", []):
        nodes.append({"id": remap(n["id"]), "type": "compensation", "label": n.get("label", ""),
                      "compensates": [remap(a) for a in n.get("compensates", [])], "trigger": n.get("trigger", ""),
                      "order": _enum(n.get("order"), "order", warnings, n["id"]), **common(n)})
        for a in n.get("compensates", []):
            edge(a, n["id"], "compensated-by")
    for n in raw.get("decisions", []):
        nodes.append({"id": remap(n["id"]), "type": "decision", "label": n.get("label", ""),
                      "classification": _enum(n.get("classification"), "classification", warnings, n["id"]),
                      "classificationReason": n.get("classificationReason", ""), "inputs": n.get("inputs", []),
                      "outputs": n.get("outputs", []), **common(n)})
        for s in n.get("stepIds", []):
            edge(s, n["id"], "requires-decision")
    for n in raw.get("entities", []):
        nodes.append({"id": remap(n["id"]), "type": "entity", "label": n.get("label", ""), "fields": n.get("fields", []),
                      "lifecycle": n.get("lifecycle", ""), **common(n)})
        for s in n.get("stepIds", []) + n.get("activityIds", []):
            edge(s, n["id"], "persists-entity")
    for n in raw.get("openQuestions", []):
        pg, ln, bb = gc.find_bbox(n.get("fragment", ""), pages)
        ref = gc.make_source_ref(sid, n.get("fragment", ""), n.get("confidence", 1.0), model, model_version, __version__,
                                 n.get("page", pg), n.get("line", ln), n.get("bbox", bb))
        nodes.append({"id": remap(n["id"]), "type": "open-question", "text": n.get("text", ""),
                      "severity": _enum(n.get("severity"), "severity", warnings, n["id"]), "sources": [ref],
                      "resolutionStatus": "unresolved"})
        for s in n.get("stepIds", []):
            edge(s, n["id"], "has-open-question")

    ids = {x["id"] for x in nodes}
    dangling = [e for e in edges if e["from"] not in ids or e["to"] not in ids]
    if dangling:
        warnings.append(f"{len(dangling)} edge(s) reference ids missing from the extraction and were dropped")
    return nodes, [e for e in edges if e["from"] in ids and e["to"] in ids], warnings


# ------------------------------------------------------------------ Layer 5: FLAG
def compute_capability_flags(nodes):
    by = lambda t: [n for n in nodes if n.get("type") == t]  # noqa: E731
    acts, inter, timers = by("activity"), by("interaction"), by("timer")
    actors = {a["id"]: a for a in by("actor")}
    human_interaction = any(actors.get(a, {}).get("actorKind") == "human" for i in inter for a in i.get("actors", []))
    queues = {a["taskQueueHint"] for a in acts if a.get("taskQueueHint")}
    return {
        "has.activities": bool(acts),
        "has.localActivities": any(a["executionHint"] == "local" for a in acts),
        "has.childWorkflows": any(s["executionShape"] == "child-workflow" for s in by("step")),
        "has.signals": any(i["interactionKind"] == "signal" for i in inter),
        "has.queries": any(i["interactionKind"] == "query" for i in inter),
        "has.updates": any(i["interactionKind"] == "update" for i in inter),
        "has.timers": any(t["timerKind"] != "schedule" for t in timers),
        "has.schedules": any(t["timerKind"] == "schedule" for t in timers),
        "has.sagaCompensation": bool(by("compensation")),
        "has.humanInTheLoop": any(s["requiresHuman"] for s in by("step")) or human_interaction,
        "has.aiAgentSubprocess": any(s["aiTier"] == "full-agent" for s in by("step")) or any(a["actorKind"] == "ai-agent" for a in actors.values()),
        "has.persistence": bool(by("entity")),
        "has.multiTaskQueue": len(queues) >= 2,
        "has.versioning": any(s["longRunning"] for s in by("step")),
    }


def compute_ai_hints(nodes):
    highest, evidence = "none", []
    for n in nodes:
        if n.get("type") == "step":
            if n["aiTier"] == "full-agent":
                highest = "full-agent"
                evidence.append(n["id"])
            elif n["aiTier"] == "llm-tool-call" and highest != "full-agent":
                highest = "llm-tool-call"
                evidence.append(n["id"])
    return {"tier": highest, "rationale": "Derived from step nodes.", "evidenceNodes": evidence}


# ------------------------------------------------------------------ Layer 6/7: MERGE & EMIT
def add_blocked_decision_questions(nodes, edges):
    """A decision whose rules are not enumerated must raise a blocking question, so design cannot skip it."""
    has_q = {e["from"] for e in edges if e["rel"] == "has-open-question"}
    qn = sum(1 for n in nodes if n.get("type") == "open-question") + 1
    new_nodes, new_edges = [], []
    for n in nodes:
        if n.get("type") == "decision" and n["classification"] == "blocked" and n["id"] not in has_q:
            qid = f"Q{qn}_auto"
            qn += 1
            new_nodes.append({"id": qid, "type": "open-question", "severity": "blocking", "resolutionStatus": "unresolved",
                              "text": f"Decision '{n['label']}' ({n['id']}) has no enumerated rules; state the rules or the owning system.",
                              "sources": n["sources"][:1]})
            new_edges.append({"from": n["id"], "to": qid, "rel": "has-open-question"})
    return nodes + new_nodes, edges + new_edges


def build_req_graph(slug, project_name, source_metas, nodes, edges, graph_version=1):
    nodes, idmap = gc.renumber_nodes(nodes, ID_PREFIXES, REF_FIELDS)
    edges = gc.remap_edges(edges, idmap)
    return {"meta": {"schemaVersion": SCHEMA_VERSION, "engine": ENGINE, "slug": slug, "projectName": project_name,
                     "sources": source_metas, "graphVersion": graph_version,
                     "lastModified": datetime.now(timezone.utc).isoformat()},
            "nodes": nodes, "edges": edges, "aiHints": compute_ai_hints(nodes), "capabilityFlags": compute_capability_flags(nodes)}


def build_empty_bindings(slug, graph_version=1, project_name=None):
    meta = {"schemaVersion": SCHEMA_VERSION, "engine": ENGINE, "slug": slug, "reqGraphVersion": graph_version,
            "targetSDK": "", "lastModified": datetime.now(timezone.utc).isoformat()}
    if project_name:
        meta["projectName"] = project_name
    bindings = {"meta": meta, "workflowBindings": [], "activityBindings": [], "interactionBindings": [], "timerBindings": [],
            "compensationBindings": [], "entityBindings": [], "stepBindings": [], "openQuestionResolutions": [],
            "capabilityOverrides": agentic.agentic_overrides(slug), "testScenarios": []}
    llm = agentic.llm_binding(slug)
    if llm:
        bindings["llm"] = llm
    return bindings


def run_pipeline(source_paths, slug, project_name, dry_run=False, force_refresh=False, output=None, semantic_extraction=None, model_id=None):
    project_root = gc.project_dir(slug)
    req_dir = project_root / pp.REQUIREMENTS_DIR
    req_dir.mkdir(parents=True, exist_ok=True)
    rg_path = Path(output) if output else req_dir / f"{slug}-req-graph.json"
    for label, p in (("Requirements graph output", rg_path), ("Semantic extraction", semantic_extraction)):
        if p:
            try:
                Path(p).resolve().relative_to(project_root.resolve())
            except ValueError:
                raise ValueError(f"{label} must stay inside project directory '{project_root}'")
    rg_path.parent.mkdir(parents=True, exist_ok=True)
    bd_path = req_dir / f"{slug}-design-bindings.json"

    if rg_path.exists() and not force_refresh:
        stale = gc.check_staleness(gc.load_json(rg_path, "req-graph"))
        if stale:
            print(f"ERROR: {rg_path} exists but its recorded sources are STALE:", file=sys.stderr)
            for s in stale:
                print(f"  {s}", file=sys.stderr)
            print("Re-run with --force-refresh to re-extract, or restore the original source files.", file=sys.stderr)
            sys.exit(1)
        print(f"Graph exists at {rg_path} and sources are unchanged (fresh). Use --force-refresh to re-extract.")
        return rg_path, bd_path

    semantic_doc = load_semantic_extraction(semantic_extraction) if semantic_extraction else None
    all_nodes, all_edges, smetas, all_warnings = [], [], [], []
    for idx, src in enumerate(source_paths):
        sid = f"S{idx + 1}"
        print(f"\n[L1] Parsing {src.name} ...")
        text, pages = gc.parse_source(src)
        sha = gc.sha256_file(src)
        semantic_result = semantic_doc["sources"].get(sid) if semantic_doc else None
        if semantic_result is not None and semantic_result.get("sourceSha256") != sha:
            raise ValueError(f"Semantic extraction for {sid} is stale or belongs to another source: "
                             f"expected sourceSha256={sha}, got {semantic_result.get('sourceSha256')}")
        print(f"[L2] Extracting {sid} ...")
        raw, model, model_version = extract_from_source(sid, text, dry_run, semantic_result)
        model, model_version = gc.apply_model_id(model, model_version, model_id)
        meta = {"id": sid, "file": str(src), "sha256": sha, "extractedAt": datetime.now(timezone.utc).isoformat(),
                "extractionModel": model, "extractionModelVersion": model_version, "promptVersion": __version__}
        if src.suffix.lower() == ".pdf" and pages:
            meta["pages"] = f"1-{len(pages)}"
        smetas.append(meta)
        print(f"[L3-4] Normalising {sid} and linking ...")
        nodes, edges, warnings = normalise_extraction(raw, sid, pages, model, model_version, text)
        all_nodes += nodes
        all_edges += edges
        all_warnings += [f"{sid} {w}" for w in warnings]

    print("\n[L6] Merging ...")
    nodes, edges = gc.merge_nodes_and_edges(all_nodes, all_edges, skip_types=("open-question",), ref_fields=REF_FIELDS)
    nodes, edges = add_blocked_decision_questions(nodes, edges)
    print("[L7] Emitting ...")
    rg = build_req_graph(slug, project_name, smetas, nodes, edges)
    errs = gc.validate_schema(rg, _SCHEMA_PATH)
    if errs:
        print(f"ERROR: {len(errs)} schema issue(s) — refusing to write an invalid graph:", file=sys.stderr)
        for e in errs[:20]:
            print(f"  - {e}", file=sys.stderr)
        sys.exit(1)
    print("  Schema: OK")
    bd = None if bd_path.exists() else build_empty_bindings(slug, rg["meta"]["graphVersion"], project_name)
    if bd is not None:
        bd_errs = gc.validate_schema(bd, _SCHEMA_PATH)
        if bd_errs:
            print(f"ERROR: {len(bd_errs)} bindings schema issue(s):", file=sys.stderr)
            for e in bd_errs[:20]:
                print(f"  - {e}", file=sys.stderr)
            sys.exit(1)
    gc.atomic_write(rg_path, json.dumps(rg, indent=2, ensure_ascii=False))
    print(f"  Written: {rg_path}")
    if bd is not None:
        gc.atomic_write(bd_path, json.dumps(bd, indent=2, ensure_ascii=False))
        print(f"  Written: {bd_path}")
    counts: dict[str, int] = {}
    for n in rg["nodes"]:
        counts[n["type"]] = counts.get(n["type"], 0) + 1
    print(f"\n  Nodes: {counts}\n  Edges: {len(rg['edges'])}")
    print(f"  Active capabilities: {[k for k, v in rg['capabilityFlags'].items() if v]}")
    if all_warnings:
        print(f"\n  {len(all_warnings)} extraction warning(s):")
        for w in all_warnings[:25]:
            print(f"    - {w}")
    return rg_path, bd_path


def main():
    ap = argparse.ArgumentParser(description="BRD => Temporal Knowledge Graph extraction (schema v1.0).")
    ap.add_argument("--sources", nargs="+", required=True, help="BRD files or directory")
    ap.add_argument("--slug", help="Deprecated compatibility hint; the slug is always derived from --project-name")
    ap.add_argument("--project-name", required=True, help="Project title read from BRD content, never a folder or filename")
    ap.add_argument("--output", help="Override graph path; must remain under projects/<slug>/")
    ap.add_argument("--prepare-extraction", action="store_true", help="Parse sources into a bundle for Claude Code and exit")
    ap.add_argument("--semantic-extraction", help="Claude Code-produced semantic extraction JSON")
    ap.add_argument("--dry-run", action="store_true", help="Deterministic heuristic extraction (tests only)")
    ap.add_argument("--model-id", help="The id of the model doing the extraction; recorded in place of the placeholder provenance")
    ap.add_argument("--force-refresh", action="store_true", help="Re-extract even if the graph exists")
    args = ap.parse_args()
    paths = gc.collect_sources(args.sources)
    if not paths:
        print("ERROR: No source files found.", file=sys.stderr)
        sys.exit(1)
    try:
        project_name, slug = gc.resolve_project_identity(args.project_name, args.slug)
        print(f"Sources : {[str(p) for p in paths]}\nProject : {project_name}\nSlug    : {slug}\n")
        if args.prepare_extraction:
            prepare_extraction_bundle(paths, slug, project_name)
            return
        if not args.dry_run and not args.semantic_extraction:
            ap.error("--semantic-extraction is required unless --dry-run or --prepare-extraction is used")
        rg, bd = run_pipeline(paths, slug, project_name, args.dry_run, args.force_refresh, args.output, args.semantic_extraction, args.model_id)
        print(f"\nDone.\n  Req-graph : {rg}\n  Bindings  : {bd}")
    except Exception:  # noqa: BLE001
        import traceback
        traceback.print_exc()
        sys.exit(1)


if __name__ == "__main__":
    main()
