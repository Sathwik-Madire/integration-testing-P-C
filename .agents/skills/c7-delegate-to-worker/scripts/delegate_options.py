#!/usr/bin/env python3
"""
delegate_options.py -- decide, per Camunda 7 Java delegate, HOW it is implemented on Camunda 8: a job worker, a ready-made connector
(Camunda built-in, Orkest library, Camunda Hub or Marketplace) or a custom connector. The person decides in Orkest AI Studio; this tool
only prepares the question and records the answer.

    python .claude/skills/c7-delegate-to-worker/scripts/delegate_options.py --project projects/<slug> analyze    classify every delegate and external-task handler
    python .claude/skills/c7-delegate-to-worker/scripts/delegate_options.py --project projects/<slug> pending    gate: exit 0 when every delegate has an answer
    python .claude/skills/c7-delegate-to-worker/scripts/delegate_options.py --project projects/<slug> apply      write the verified answers into the bindings
    python .claude/skills/c7-delegate-to-worker/scripts/delegate_options.py --project projects/<slug> show       print the table
    python .claude/skills/c7-delegate-to-worker/scripts/delegate_options.py --project projects/<slug> record --class <fqcn> --decision <worker|connector|custom|adapter|agent> --note "<the person's words>"

analyze   reads the Java source in c7-source/ (read-only) and writes migration/<slug>-delegate-analysis.json: for each delegate the class
          (clean / needs-refactor / needs-redesign), the reasons, the systems it talks to (REST, e-mail, Kafka, database ...) and a
          recommendation. Studio reads that file and asks the person one question per delegate.
pending   exit 0: every delegate was answered (a pick, "worker", "custom connector" or "left to the agent"). Exit 3 (AWAITING-CHOICE):
          Studio has not recorded all answers yet; wait for the person. Exit 1: the record was changed outside Studio, or the analysis
          is missing. The answers are Studio's signed choices file; an agent cannot write one.
record    for a run without Studio: records an answer the person gave in the chat (their own words are required). It is marked
          decidedBy=person-chat in the bindings and the report, so a reader can tell it from a signed Studio answer.
apply     copies the verified answers into bindings delegateDecisions[] and prints what each decision means for Stage 5.

Deterministic: no network call, no AI text. Static source reading is a hint, not proof: the reasons name what was seen so a person can check.
Listeners are always job workers (a connector cannot be a listener), so they are listed but never asked.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

sys.path.insert(0, str(_SKILLS / "c7-test-to-cpt" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-assessment" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-outcome-report" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-api-to-camundaclient" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-delegate-to-worker" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-forms-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-bpmn-conversion" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-data-migration" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-deploy" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-worker-app" / "scripts"))
sys.path.insert(0, str(_SKILLS / "migrate-pipeline" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-intake" / "scripts"))
sys.path.insert(0, str(_SKILLS / "juel-to-feel" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c8-optimize" / "scripts"))
sys.path.insert(0, str(_SKILLS / "c7-remediation" / "scripts"))
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))
from c7c8.common import Project, configure_stdio, now_iso, read_json, write_json  # noqa: E402
from c7c8.connect import connector_question  # noqa: E402
import graph_common as gc  # noqa: E402
import project_paths as pp  # noqa: E402

ASKED_ROLES = ("java-delegate", "external-task-handler")
LISTENER_ROLES = ("execution-listener", "task-listener")

# What makes a class hard to move. Each entry: (regex, reason). The first list means a redesign, the second a refactor.
REDESIGN = [
    (r"\bHistoryService\b", "reads history from inside the delegate; C8 has no shared transaction or in-flight history"),
    (r"\bManagementService\b", "uses the management API; there is no 1:1 equivalent"),
    (r"\bThreadLocal\b", "relies on thread-local state; C8 workers run on their own threads"),
    (r"@Transactional\b|\b(PlatformTransactionManager|TransactionTemplate|UserTransaction)\b", "relies on a transaction shared with the engine; every C8 job commits on its own"),
    (r"\b(getProcessEngine(Services)?|ProcessEngines\b|CommandContext|Context\.get)", "reaches into engine internals"),
    (r"\b(IdentityService|AuthorizationService)\b", "uses identity or authorization services"),
]
REFACTOR = [
    (r"\b(getVariableTyped|getVariableLocal|setVariableLocal|getVariablesTyped|getVariableNames)\b", "uses typed or local variable helpers; C8 variables are plain JSON"),
    (r"\b(TypedValue|ObjectValue|SpinValues|Spin\.|Variables\.objectValue|VariableMap)\b", "uses Spin, typed or serialized variables; C8 accepts primitives and JSON only"),
    (r"\bExpression\s+\w+\s*;", "field injection (camunda:field); the values move into input mappings"),
    (r"execution\.(getParent|getProcessInstance|getCurrentActivity|getEventName|createIncident|setProcessBusinessKey|getSuperExecution|signal)\b", "uses engine helpers on the execution object"),
    (r"\b(RuntimeService|TaskService|RepositoryService)\b", "calls the engine API from inside the delegate"),
]

# What a delegate talks to. Each entry: (name used in the question, protocol word, template hint, strong regex, weak regex or None).
# Only the strong regex, matched in code (comments removed), counts as evidence of an integration. The weak one is a word that often
# appears without any call (a variable called applicantEmail is not a mail server): it is reported as "comment or name only".
SYSTEMS = [
    ("REST API call", "REST", "io.camunda:http-json:1", r"\b(RestTemplate|WebClient|HttpClient|HttpURLConnection|OkHttp|RestClient|FeignClient|HttpRequest)\b", None),
    ("email notification", "email", "email", r"\b(JavaMailSender|MimeMessage|SimpleMailMessage|javax\.mail|jakarta\.mail|sendMail|sendEmail)\b", r"(?i)e-?mail"),
    ("Kafka messaging", "kafka", "kafka", r"\b(KafkaTemplate|KafkaProducer|org\.apache\.kafka)\b", None),
    ("RabbitMQ messaging", "amqp", "rabbitmq", r"\b(RabbitTemplate|com\.rabbitmq|org\.springframework\.amqp)\b", None),
    ("AWS service", "aws", "aws", r"\b(software\.amazon\.awssdk|com\.amazonaws|S3Client|SqsClient|SnsClient|LambdaClient)\b", None),
    ("Slack message", "slack", "slack", r"(?i)\bslack\b", None),
    ("SMS or voice message", "twilio", "twilio", r"(?i)\b(twilio|sendSms)\b", None),
    ("database access", "sql", "jdbc", r"\b(JdbcTemplate|EntityManager|java\.sql|jakarta\.persistence|javax\.persistence|JpaRepository|CrudRepository)\b", None),
    ("file transfer", "sftp", "sftp", r"(?i)\b(jsch|sftp|FTPClient)\b", None),
    ("Google cloud service", "google", "google", r"\bcom\.google\.(cloud|api)\b", None),
    ("Azure service", "azure", "azure", r"\bcom\.azure\b", None),
    ("GraphQL call", "graphql", "graphql", r"(?i)\bgraphql\b", None),
]


def classify(text: str) -> tuple[str, list[str]]:
    """(class, reasons) of one delegate's source. Comments are left out so a word in a javadoc does not count."""
    code = _strip_comments(text)
    redesign = [why for rx, why in REDESIGN if re.search(rx, code)]
    if redesign:
        return "needs-redesign", redesign
    refactor = [why for rx, why in REFACTOR if re.search(rx, code)]
    if refactor:
        return "needs-refactor", refactor
    return "clean", ["reads and writes process variables only; no engine internals seen"]


def systems_of(text: str) -> list[dict]:
    """The outside systems a delegate appears to talk to, from imports and code (comments, which often say 'e-mail' while the code only logs, count less)."""
    code = _strip_comments(text)
    found: list[dict] = []
    for name, protocol, hint, rx, weak in SYSTEMS:
        in_code = re.search(rx, code)
        in_text = re.search(rx, text) or (re.search(weak, text) if weak else None) if not in_code else None
        if in_code or in_text:
            found.append({"system": name, "protocol": protocol, "templateHint": hint, "evidence": "code" if in_code else "comment or name only"})
    return found


def _strip_comments(text: str) -> str:
    text = re.sub(r"/\*.*?\*/", " ", text, flags=re.S)
    return re.sub(r"//[^\n]*", " ", text)


def recommend(klass: str, systems: list[dict], roles: list[str]) -> tuple[str, str]:
    """(recommendation, why). A person decides; this only proposes."""
    if any(r in LISTENER_ROLES for r in roles) and not any(r in ASKED_ROLES for r in roles):
        return "worker", "listeners always become job workers"
    code_systems = [s for s in systems if s["evidence"] == "code"]
    if klass == "needs-redesign":
        return "worker", "the logic needs a redesign first, so a job worker keeps your own code in control"
    if code_systems and klass == "clean":
        return "connector", f"a plain call to {code_systems[0]['system']} that a ready-made connector can do without code"
    if code_systems:
        return "worker", f"it calls {code_systems[0]['system']} but also uses engine helpers; extract the call, then a connector may fit"
    if systems:
        return "worker", f"the name or a comment mentions {systems[0]['system']} but no call to one was found in the code; if it really sends one, a connector can replace this logic"
    return "worker", "custom business logic with no outside system seen"


def _element_ids(inv: dict, node_id: str) -> list[str]:
    topics = [n["id"] for n in inv.get("nodes", []) if n.get("type") == "externalTopic" and node_id.removeprefix("java:") in (n.get("workerClasses") or [])]
    wanted = {node_id, *topics}
    return sorted({e["from"] for e in inv.get("edges", []) if e.get("rel") == "implemented-by" and e.get("to") in wanted and str(e.get("from", "")).startswith("el:")})


def analyze(p: Project) -> dict:
    inv = read_json(p.inventory, "inventory")
    delegates = []
    for n in inv.get("nodes", []):
        if n.get("type") != "javaClass":
            continue
        roles = n.get("roles") or []
        if not any(r in ASKED_ROLES + LISTENER_ROLES for r in roles):
            continue
        fqcn = str(n["id"]).removeprefix("java:")
        src = p.root / str(n.get("file", ""))
        try:
            text = src.read_text(encoding="utf-8")
        except OSError:
            text = ""
        klass, reasons = classify(text) if text else ("needs-refactor", ["the source file could not be read"])
        systems = systems_of(text)
        asked = any(r in ASKED_ROLES for r in roles)
        rec, why = recommend(klass, systems, roles)
        top = next((s for s in systems if s["evidence"] == "code"), systems[0] if systems else None)
        simple = fqcn.rsplit(".", 1)[-1]
        delegates.append({
            "nodeId": n["id"], "c7Class": fqcn, "simpleName": simple, "roles": roles, "elements": _element_ids(inv, n["id"]),
            "class": klass, "reasons": reasons, "systems": systems, "choiceRequired": asked,
            "recommended": rec, "recommendedWhy": why,
            # what Studio shows as the question's title and matches marketplace connectors against
            "question": {"title": f"{simple}" + (f": {top['system']}" if top and top["evidence"] == "code" else ""), "protocol": (top or {}).get("protocol", ""), "hint": (top or {}).get("templateHint", "")},
        })
    # Camunda Connect and mail connectors set in the diagram: each gets a recorded disposition; those that are not a direct
    # replacement (and every unknown id) are listed for the person to decide, never mapped silently.
    connector_tasks = [{"nodeId": n["id"], "elementId": n.get("elementId"), "name": n.get("name") or n.get("elementId"), **n["connector"],
                        "question": connector_question(n["connector"], n.get("name") or n.get("elementId") or n["id"])}
                       for n in inv.get("nodes", []) if n.get("connector")]
    out = {"schemaVersion": 1, "generatedAt": now_iso(), "slug": p.slug, "delegates": sorted(delegates, key=lambda d: d["c7Class"]),
           "connectorTasks": sorted(connector_tasks, key=lambda c: c["nodeId"])}
    write_json(p.migration / f"{p.slug}-delegate-analysis.json", out)
    return out


def _analysis(p: Project) -> dict | None:
    path = p.migration / f"{p.slug}-delegate-analysis.json"
    if not path.is_file():
        return None
    try:
        return read_json(path, "delegate analysis")
    except SystemExit:
        return None


def _choices(p: Project) -> tuple[dict | None, str]:
    return gc.load_connector_choices(p.root / pp.REQUIREMENTS_DIR / f"{p.slug}{gc.CHOICES_SUFFIX}")


def decided(choice: dict | None) -> bool:
    return bool(choice) and choice.get("decision") in ("user", "agent", "worker", "custom", "adapter", "skip")


def cmd_pending(p: Project) -> int:
    a = _analysis(p)
    if a is None:
        print("ERROR: run `analyze` first: migration/<slug>-delegate-analysis.json is missing.", file=sys.stderr)
        return 1
    asked = [d for d in a["delegates"] if d["choiceRequired"]]
    # a Camunda 7 connector task that is not a direct replacement is asked exactly like a delegate (keyed by its node id)
    asked_tasks = _asked_tasks(a)
    if not asked and not asked_tasks:
        print("GATE PASSED: no delegate or connector task needs a decision (only listeners, which are always job workers).")
        return 0
    data, status = _choices(p)
    if status in ("forged", "unreadable"):
        print(f"ERROR: the choices file is {status}: it was not written by Studio. Ask the person to choose again in Studio.", file=sys.stderr)
        return 1
    if status == "unverified":
        print("ERROR: Studio's signing key is not on this computer, so the answers cannot be checked.", file=sys.stderr)
        return 1
    choices = (data or {}).get("choices", {})
    chat = _chat_records(p)
    open_ = [d for d in asked if not decided(choices.get(d["nodeId"])) and d["c7Class"] not in chat]
    open_tasks = [t for t in asked_tasks if not decided(choices.get(t["nodeId"])) and t["nodeId"] not in chat]
    if open_ or open_tasks:
        print(f"AWAITING-CHOICE: {len(open_) + len(open_tasks)} of {len(asked) + len(asked_tasks)} delegates and connector tasks still need the person's answer (in Studio, or in the chat with `record`):")
        for d in open_:
            print(f"  - {d['c7Class']} ({d['class']}; recommended: {d['recommended']})")
        for t in open_tasks:
            print(f"  - {t['nodeId']} (Camunda 7 connector '{t['connectorId']}'; recommended: {t['question']['recommended']})")
        return 3
    print(f"GATE PASSED: all {len(asked)} delegates and {len(asked_tasks)} connector tasks have an answer.")
    return 0


def _asked_tasks(a: dict) -> list[dict]:
    return [t for t in a.get("connectorTasks", []) if t.get("needsDecision")]


DECISIONS = ("worker", "connector", "custom", "adapter", "agent")


def _bindings(p: Project) -> dict:
    return read_json(p.bindings, "bindings")


def _chat_records(p: Project) -> dict[str, dict]:
    """Answers the person gave in the chat of a terminal run (no Studio), recorded with `record`. Keyed by class name."""
    try:
        rows = _bindings(p).get("delegateDecisions", [])
    except SystemExit:
        return {}
    return {r["c7Class"]: r for r in rows if isinstance(r, dict) and r.get("decidedBy") == "person-chat"}


def cmd_record(p: Project, c7_class: str, decision: str, template_id: str | None, note: str) -> int:
    """Record what the person said in the chat. Only for runs without Studio; the note must carry the person's own words."""
    a = _analysis(p)
    tasks = {t["nodeId"]: t for t in _asked_tasks(a)} if a else {}
    if a is None or (c7_class not in {d["c7Class"] for d in a["delegates"] if d["choiceRequired"]} and c7_class not in tasks):
        print(f"ERROR: {c7_class} is not a delegate or connector task that needs a decision (run `analyze`, then use a class name or task id from `show`).", file=sys.stderr)
        return 1
    if decision == "connector" and not template_id:
        print("ERROR: a connector decision needs --template-id.", file=sys.stderr)
        return 1
    if not note.strip():
        print("ERROR: --note must quote the person's answer. Never record a decision the person did not make.", file=sys.stderr)
        return 1
    b = _bindings(p)
    rows = [r for r in b.get("delegateDecisions", []) if r.get("c7Class") != c7_class]
    if c7_class in tasks:
        if decision in ("adapter",):
            print("ERROR: the Camunda 7 Adapter runs delegate code; a connector task can be a connector, a job worker or a custom connector.", file=sys.stderr)
            return 1
        row = {"c7Class": c7_class, "kind": "connector-task", "connectorId": tasks[c7_class]["connectorId"], "decision": decision, "class": "connector-task",
               "decidedBy": "person-chat", "note": note.strip(), "at": now_iso()}
    else:
        row = {"c7Class": c7_class, "decision": decision, "class": next(d["class"] for d in a["delegates"] if d["c7Class"] == c7_class), "decidedBy": "person-chat", "note": note.strip(), "at": now_iso()}
    if template_id:
        row["templateId"] = template_id
    b["delegateDecisions"] = [*rows, row]
    write_json(p.bindings, b)
    print(f"Recorded: {c7_class} -> {decision}")
    return 0


MEANING = {
    "worker": "write a @JobWorker (skill c7-delegate-to-worker)",
    "connector": "bind the chosen connector template in the BPMN and write no worker (skills camunda-connectors, then camunda-development)",
    "custom": "build a custom connector (skill camunda-connectors-development), then bind it",
    "adapter": "interim bridge: run the old delegate behind the Camunda 7 Adapter (job type camunda-7-adapter). Mark it Partial, record a removal plan, do not treat it as migrated",
    "agent": "the agent chooses by best practice: record the reason in the bindings and tell the person",
}


def cmd_apply(p: Project) -> int:
    code = cmd_pending(p)
    if code != 0:
        return code
    a = _analysis(p) or {"delegates": []}
    data, _ = _choices(p)
    choices = (data or {}).get("choices", {})
    rows = []
    chat = _chat_records(p)
    for d in a["delegates"]:
        if d["choiceRequired"] and not decided(choices.get(d["nodeId"])) and d["c7Class"] in chat:
            rows.append(chat[d["c7Class"]])
            continue
        if not d["choiceRequired"]:
            rows.append({"c7Class": d["c7Class"], "decision": "worker", "class": d["class"], "reason": "listener: always a job worker", "decidedBy": "rule"})
            continue
        c = choices.get(d["nodeId"], {})
        kind = {"user": "connector", "worker": "worker", "custom": "custom", "adapter": "adapter", "agent": "agent", "skip": "worker"}.get(c.get("decision"), "worker")
        row = {"c7Class": d["c7Class"], "decision": kind, "class": d["class"], "decidedBy": "person" if kind != "agent" else "agent", "at": c.get("chosenAt")}
        if kind == "connector":
            row.update({"templateId": c.get("templateId"), "templateVersion": c.get("templateVersion"), "source": c.get("source")})
        rows.append(row)
    for t in _asked_tasks(a):
        if not decided(choices.get(t["nodeId"])) and t["nodeId"] in chat:
            rows.append(chat[t["nodeId"]])
            continue
        c = choices.get(t["nodeId"], {})
        kind = {"user": "connector", "worker": "worker", "custom": "custom", "agent": "agent", "skip": "worker"}.get(c.get("decision"), "worker")
        row = {"c7Class": t["nodeId"], "kind": "connector-task", "connectorId": t["connectorId"], "decision": kind, "class": "connector-task",
               "decidedBy": "person" if kind != "agent" else "agent", "at": c.get("chosenAt")}
        if kind == "connector":
            row.update({"templateId": c.get("templateId"), "templateVersion": c.get("templateVersion"), "source": c.get("source")})
        rows.append(row)
    b = read_json(p.bindings, "bindings")
    b["delegateDecisions"] = rows
    b.setdefault("meta", {})["lastModified"] = now_iso()
    write_json(p.bindings, b)
    print(f"Recorded {len(rows)} delegate decisions in the bindings.")
    for r in rows:
        extra = f" {r['templateId']} v{r.get('templateVersion')}" if r["decision"] == "connector" else ""
        print(f"  {r['c7Class']}: {r['decision']}{extra} -> {MEANING[r['decision']]}")
    return 0


def cmd_show(p: Project) -> int:
    a = _analysis(p)
    if a is None:
        print("No analysis yet: run `analyze`.")
        return 1
    for d in a["delegates"]:
        sy = ", ".join(s["system"] + ("" if s["evidence"] == "code" else " (name or comment only)") for s in d["systems"]) or "no outside system seen"
        print(f"{d['c7Class']}\n  class: {d['class']}; talks to: {sy}\n  recommended: {d['recommended']} ({d['recommendedWhy']})")
    for c in a.get("connectorTasks", []):
        note = " (needs your decision)" if c["needsDecision"] else ""
        print(f"{c['nodeId']}: Camunda 7 connector '{c['connectorId']}' {c['why']}{note}")
    return 0


def main() -> int:
    configure_stdio()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--project", required=True)
    ap.add_argument("command", choices=["analyze", "pending", "apply", "show", "record"])
    ap.add_argument("--class", dest="c7_class", help="record: the C7 class name, as `show` prints it")
    ap.add_argument("--decision", choices=DECISIONS, help="record: what the person chose")
    ap.add_argument("--template-id", help="record: the connector template, for a connector decision")
    ap.add_argument("--note", default="", help="record: the person's own words")
    a = ap.parse_args()
    p = Project(Path(a.project).resolve())
    if a.command == "analyze":
        out = analyze(p)
        asked = [d for d in out["delegates"] if d["choiceRequired"]]
        print(f"Analyzed {len(out['delegates'])} classes: {len(asked)} delegates need a decision, {len(out['delegates']) - len(asked)} are listeners.")
        for d in asked:
            print(f"  {d['c7Class']}: {d['class']}; recommended {d['recommended']}")
        return 0
    if a.command == "record":
        if not a.c7_class or not a.decision:
            print("ERROR: record needs --class and --decision.", file=sys.stderr)
            return 1
        return cmd_record(p, a.c7_class, a.decision, a.template_id, a.note)
    return {"pending": cmd_pending, "apply": cmd_apply, "show": cmd_show}[a.command](p)


if __name__ == "__main__":
    sys.exit(main())
