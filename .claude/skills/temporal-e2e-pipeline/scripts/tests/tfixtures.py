"""Shared helpers (kept out of conftest.py so Temporal and Kogito tests can run in one pytest process): two unrelated domains and two SDKs."""
import json
import subprocess
import sys
from pathlib import Path
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

TEMPORAL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TEMPORAL))
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

import graph_common as gc  # noqa: E402

FRAG = {"page": None, "line": None, "bbox": None}

# ---------------------------------------------------------------- domain 1: subscription renewal (TypeScript)
RENEWAL_BRD = (
    "The billing service charges the customer card on renewal day. "
    "If the charge fails the billing service refunds the partial payment. "
    "The account manager must approve discounts above the threshold within 3 days. "
    "Renewal records are stored in the database. "
    "Customers can view the renewal status at any time. "
    "The system sends reminder emails every week until renewal. "
    "Contract term rules are TBD."
)


def _f(sentence):
    return {"fragment": sentence, "confidence": 0.9, **FRAG}


def renewal_extraction():
    return {
        "actors": [
            {"id": "A1", "label": "Customer", "actorKind": "human", "sourceTerms": ["customer"], **_f("Customers can view the renewal status at any time.")},
            {"id": "A2", "label": "Billing service", "actorKind": "internal-system", "sourceTerms": ["billing service"], **_f("The billing service charges the customer card on renewal day.")},
            {"id": "A3", "label": "Account manager", "actorKind": "human", "sourceTerms": ["account manager"], **_f("The account manager must approve discounts above the threshold within 3 days.")},
        ],
        "steps": [
            {"id": "R1", "seq": 1, "summary": "Charge the customer card on renewal day", "actors": ["A2"], "dependsOn": [], "rules": [], "openItems": [], "executionShape": "single", "requiresHuman": False, "longRunning": False, "aiTier": "none", "aiTierRationale": "", **_f("The billing service charges the customer card on renewal day.")},
            {"id": "R2", "seq": 2, "summary": "Refund the partial payment when the charge fails", "actors": ["A2"], "dependsOn": ["R1"], "rules": [], "openItems": [], "executionShape": "single", "requiresHuman": False, "longRunning": False, "aiTier": "none", "aiTierRationale": "", **_f("If the charge fails the billing service refunds the partial payment.")},
            {"id": "R3", "seq": 3, "summary": "Account manager approves large discounts within 3 days", "actors": ["A3"], "dependsOn": ["R1"], "rules": [], "openItems": [], "executionShape": "single", "requiresHuman": True, "longRunning": False, "aiTier": "none", "aiTierRationale": "", **_f("The account manager must approve discounts above the threshold within 3 days.")},
            {"id": "R4", "seq": 4, "summary": "Store renewal records", "actors": ["A2"], "dependsOn": ["R1"], "rules": [], "openItems": [], "executionShape": "single", "requiresHuman": False, "longRunning": False, "aiTier": "none", "aiTierRationale": "", **_f("Renewal records are stored in the database.")},
            {"id": "R5", "seq": 5, "summary": "Customer views renewal status", "actors": ["A1"], "dependsOn": [], "rules": [], "openItems": [], "executionShape": "single", "requiresHuman": False, "longRunning": False, "aiTier": "none", "aiTierRationale": "", **_f("Customers can view the renewal status at any time.")},
            {"id": "R6", "seq": 6, "summary": "Send weekly reminder emails until renewal", "actors": ["A2"], "dependsOn": [], "rules": [], "openItems": [], "executionShape": "single", "requiresHuman": False, "longRunning": True, "aiTier": "none", "aiTierRationale": "", **_f("The system sends reminder emails every week until renewal.")},
        ],
        "activities": [
            {"id": "ACT1", "label": "Charge card", "stepIds": ["R1"], "targetSystem": "payment gateway", "sideEffect": "external-call", "executionHint": "normal", "idempotencyRequired": True, "timeoutHint": "30s", "retryHint": "retry-transient", "taskQueueHint": "billing", **_f("The billing service charges the customer card on renewal day.")},
            {"id": "ACT2", "label": "Refund payment", "stepIds": ["R2"], "targetSystem": "payment gateway", "sideEffect": "external-call", "executionHint": "normal", "idempotencyRequired": True, "timeoutHint": "", "retryHint": "retry-transient", "taskQueueHint": "billing", **_f("If the charge fails the billing service refunds the partial payment.")},
            {"id": "ACT3", "label": "Send reminder email", "stepIds": ["R6"], "targetSystem": "email", "sideEffect": "external-call", "executionHint": "normal", "idempotencyRequired": False, "timeoutHint": "", "retryHint": "retry-transient", "taskQueueHint": "", **_f("The system sends reminder emails every week until renewal.")},
            {"id": "ACT4", "label": "Persist renewal record", "stepIds": ["R4"], "targetSystem": "database", "sideEffect": "write", "executionHint": "normal", "idempotencyRequired": True, "timeoutHint": "", "retryHint": "retry-transient", "taskQueueHint": "", **_f("Renewal records are stored in the database.")},
        ],
        "interactions": [
            {"id": "INT1", "label": "Approve discount", "stepIds": ["R3"], "interactionKind": "signal", "actors": ["A3"], "payloadHint": "approved flag", "returnHint": "", "validationRequired": False, **_f("The account manager must approve discounts above the threshold within 3 days.")},
            {"id": "INT2", "label": "View renewal status", "stepIds": ["R5"], "interactionKind": "query", "actors": ["A1"], "payloadHint": "", "returnHint": "status", "validationRequired": False, **_f("Customers can view the renewal status at any time.")},
        ],
        "timers": [
            {"id": "TMR1", "label": "Discount approval SLA", "stepIds": ["R3"], "timerKind": "sla", "durationHint": "3 days", "scheduleHint": "", "onExpiry": "", **_f("The account manager must approve discounts above the threshold within 3 days.")},
            {"id": "TMR2", "label": "Weekly reminder", "stepIds": ["R6"], "timerKind": "schedule", "durationHint": "", "scheduleHint": "weekly", "onExpiry": "", **_f("The system sends reminder emails every week until renewal.")},
        ],
        "compensations": [
            {"id": "SAGA1", "label": "Undo charge", "compensates": ["ACT1"], "trigger": "charge succeeded but later step failed", "order": "reverse", **_f("If the charge fails the billing service refunds the partial payment.")},
        ],
        "decisions": [
            {"id": "D1", "label": "Contract term rules", "stepIds": ["R1"], "classification": "blocked", "classificationReason": "rules not enumerated", "inputs": [], "outputs": [], **_f("Contract term rules are TBD.")},
        ],
        "entities": [
            {"id": "ENT1", "label": "Renewal record", "fields": ["renewalId", "status"], "lifecycle": "", "stepIds": ["R4"], "activityIds": ["ACT4"], **_f("Renewal records are stored in the database.")},
        ],
        "openQuestions": [
            {"id": "Q1", "text": "Contract term rules are TBD.", "severity": "blocking", "stepIds": ["R1"], **_f("Contract term rules are TBD.")},
        ],
    }


# ---------------------------------------------------------------- domain 2: ticket triage (Python SDK)
TRIAGE_BRD = "The support agent reviews each ticket. The system escalates a ticket when the agent does not respond."


def triage_extraction():
    return {
        "actors": [{"id": "A1", "label": "Support agent", "actorKind": "human", "sourceTerms": ["support agent"], **_f("The support agent reviews each ticket.")}],
        "steps": [
            {"id": "R1", "seq": 1, "summary": "Agent reviews the ticket", "actors": ["A1"], "dependsOn": [], "rules": [], "openItems": [], "executionShape": "single", "requiresHuman": True, "longRunning": False, "aiTier": "none", "aiTierRationale": "", **_f("The support agent reviews each ticket.")},
            {"id": "R2", "seq": 2, "summary": "Escalate when the agent does not respond", "actors": [], "dependsOn": ["R1"], "rules": [], "openItems": [], "executionShape": "single", "requiresHuman": False, "longRunning": False, "aiTier": "none", "aiTierRationale": "", **_f("The system escalates a ticket when the agent does not respond.")},
        ],
        "activities": [
            {"id": "ACT1", "label": "Escalate ticket", "stepIds": ["R2"], "targetSystem": "ticketing", "sideEffect": "write", "executionHint": "normal", "idempotencyRequired": True, "timeoutHint": "10s", "retryHint": "retry-transient", "taskQueueHint": "", **_f("The system escalates a ticket when the agent does not respond.")},
        ],
        "interactions": [
            {"id": "INT1", "label": "Review ticket", "stepIds": ["R1"], "interactionKind": "update", "actors": ["A1"], "payloadHint": "decision", "returnHint": "accepted", "validationRequired": True, **_f("The support agent reviews each ticket.")},
        ],
        "timers": [], "compensations": [], "decisions": [], "entities": [], "openQuestions": [],
    }


def _write_extraction(project_dir, slug, brd_path, extraction):
    sha = gc.sha256_file(brd_path)
    doc = {"extractionModel": "claude-code", "extractionModelVersion": "test", "sources": {"S1": {"sourceSha256": sha, "extraction": extraction}}}
    path = project_dir / "requirements" / f"{slug}-semantic-extraction.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc), encoding="utf-8")
    return path


def run_tool(script, *args, cwd):
    return subprocess.run([sys.executable, str(TEMPORAL / script), *map(str, args)], cwd=cwd, capture_output=True, text=True)



def load(tmp_path, slug):
    req = tmp_path / "projects" / slug / "requirements"
    return (json.loads((req / f"{slug}-req-graph.json").read_text(encoding="utf-8")),
            json.loads((req / f"{slug}-design-bindings.json").read_text(encoding="utf-8")))


def save_bindings(tmp_path, slug, bindings):
    (tmp_path / "projects" / slug / "requirements" / f"{slug}-design-bindings.json").write_text(json.dumps(bindings), encoding="utf-8")


def write_files(root, files):
    for rel, text in files.items():
        p = Path(root) / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
