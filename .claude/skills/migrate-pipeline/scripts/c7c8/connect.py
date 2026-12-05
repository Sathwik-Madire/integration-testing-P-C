"""What a Camunda 7 `camunda:connector` (Camunda Connect or the community mail connector) becomes on Camunda 8.

Only template ids that already appear in this repository are used (http-json:1 in the connector docs and skills,
io.camunda.connectors.email.v1 in the lint fixtures). SOAP has no Camunda 8 template here, so it is a worker or a
custom template, never a made-up id. Anything not listed is left to the person: it is never silently mapped.
"""
from __future__ import annotations

# connectorId -> (kind, Camunda 8 template id or None, needs a person's decision, plain-language sentence)
CONNECT_DISPOSITIONS = {
    "http-connector": ("http", "io.camunda:http-json:1", False,
                       "becomes the Camunda 8 REST outbound connector (io.camunda:http-json:1)"),
    "soap-http-connector": ("soap", None, True,
                            "has no ready-made SOAP connector in this toolkit: choose a job worker that makes the SOAP call, "
                            "or a custom connector template on the REST connector"),
    "mail-send": ("mail", "io.camunda.connectors.email.v1", True,
                  "can use the Camunda 8 email connector (io.camunda.connectors.email.v1) or a job worker; please confirm which"),
    "mail-poll": ("mail", None, True,
                  "reads mail; decide between the Camunda 8 email connector (check that it can read mail on your version) and a job worker"),
    "mail-delete": ("mail", None, True,
                    "deletes mail; decide between the Camunda 8 email connector (check that it can delete mail on your version) and a job worker"),
}


# The ways a person can settle a connector task, in plain words. ONE list: the analysis file carries it to Studio, which shows it as written here.
CONNECTOR_TASK_OPTIONS = {
    "connector": ("Use a ready-made Camunda 8 connector",
                  "No code to write: you pick the connector in Studio and the task is bound to it."),
    "worker": ("Write a job worker",
               "A small program you own makes the call. It is the safe choice when no ready-made connector fits."),
    "custom": ("Build a custom connector",
               "The agent builds a connector template for this one task, so it stays configuration, not code."),
}
KIND_WORDS = {"http": "a web service (REST)", "soap": "a SOAP web service", "mail": "a mail server"}


def connector_question(disp: dict, task_name: str) -> dict:
    """The question put to the person for one connector task that needs a decision: a plain sentence, the options and the recommendation."""
    cid = disp["connectorId"]
    kind = disp["kind"]
    # SOAP and unknown connectors have no ready-made Camunda 8 connector here, so the list leaves that option out and recommends a worker.
    ids = ["connector", "worker", "custom"] if kind in ("http", "mail") else ["worker", "custom"]
    recommended = "connector" if kind in ("http", "mail") and disp.get("templateId") else "worker"
    ids.sort(key=lambda i: i != recommended)
    thing = KIND_WORDS.get(kind, f"a system through the connector '{cid}'")
    return {
        "summary": f"Task '{task_name}' calls {thing} through Camunda 7's built-in connector.",
        "recommended": recommended,
        "options": [{"id": i, "label": CONNECTOR_TASK_OPTIONS[i][0] + (" (recommended)" if i == recommended else ""),
                     "explanation": CONNECTOR_TASK_OPTIONS[i][1]} for i in ids],
    }


def connector_disposition(connector_id: str) -> dict:
    """The recorded disposition of one connector id. `needsDecision` is True for every id that is not a direct replacement."""
    cid = (connector_id or "").strip()
    known = CONNECT_DISPOSITIONS.get(cid)
    if known:
        kind, template, decide, why = known
        return {"connectorId": cid, "kind": kind, "templateId": template, "needsDecision": decide, "why": why}
    return {"connectorId": cid, "kind": "unknown", "templateId": None, "needsDecision": True,
            "why": "is not a connector this toolkit knows: the person decides between a job worker and a custom connector"}
