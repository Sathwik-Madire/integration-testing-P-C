#!/usr/bin/env python3
"""Generate a Camunda 7 start-point design from a Pega inbound service spec.

Input: JSON spec (file or '-'), for example
  {"type": "rest", "name": "CaseStatusCount", "uri": "/cases/status-count", "methods": ["GET"],
   "package": "DEMOPKG", "auth": "basic", "process_id": "case-status-count"}

"type": rest, http, email, soap, jms, mq, file, other.
Output (JSON): chosen strategy, a BPMN start-event fragment where one exists, a
ready-to-edit API call example, and open questions.

Camunda 7 has no inbound connectors: starts go through the engine REST API
(/engine-rest) or RuntimeService. No BPMN fragment is generated; the output is the
strategy, an API call example, notes and open questions.

Usage:
  service_to_bpmn.py SPEC.json [--format json|bpmn]

Exit codes: 0 ok | 2 bad arguments or invalid spec
Standard library only. Python 3.9+.
"""
import argparse
import json
import re
import sys

TARGET = "c7"
TYPES = ["rest", "http", "email", "soap", "jms", "mq", "file", "other"]
WEBHOOK_AUTH = {"none": "NONE", "basic": "BASIC", "apikey": "APIKEY", "jwt": "JWT", "hmac": "NONE"}


def fail(msg):
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(2)


def ident(s):
    return re.sub(r"[^A-Za-z0-9_]", "_", s)


def build(spec):
    if not isinstance(spec, dict):
        fail("spec must be a JSON object")
    for k in ("type", "name"):
        if not spec.get(k):
            fail(f"missing required field '{k}'")
    t = spec["type"].lower()
    if t not in TYPES:
        fail(f"unknown type '{t}'. Valid: {', '.join(TYPES)}")
    sid = ident(spec["name"])
    pid = spec.get("process_id", ident(spec["name"]).lower())
    auth = spec.get("auth", "none").lower()
    if auth not in WEBHOOK_AUTH:
        fail(f"auth must be one of {sorted(WEBHOOK_AUTH)}. Received: {auth}")
    methods = [m.upper() for m in spec.get("methods", ["POST"])]
    out = {"type": t, "target": TARGET, "strategy": "", "bpmn_fragment": None, "api_example": None,
           "notes": [], "open_questions": []}

    if t in ("rest", "http"):
        out["strategy"] = "Camunda 7 REST API start or message correlation"
        out["api_example"] = f'POST /engine-rest/process-definition/key/{pid}/start  {{"variables":{{}}}}'
        out["notes"].append("Or a Spring REST controller that maps the Pega request and calls RuntimeService.")
        out["open_questions"] += ["Request/response data transforms?", "Is the response synchronous (needs result)?"]
    elif t == "email":
        out["strategy"] = "Mail poller / Camel route starting a process through the REST API"
        out["open_questions"] += ["Mailbox, folder, filter rules?", "Attachments needed in the process?",
                                  "What did the Pega service activity do (create case, route)?"]
    elif t == "soap":
        out["strategy"] = "SOAP facade calling the Camunda 7 REST API or RuntimeService"
        out["notes"] += ["Build a thin facade (Spring WS / CXF) that validates the SOAP request and starts the process via the engine REST API or RuntimeService.",
                         "If consumers can change, migrate them to REST and retire the SOAP contract."]
        out["open_questions"] += ["Which consumers need the WSDL unchanged?", "WS-Security requirements?"]
    elif t in ("jms", "mq"):
        out["strategy"] = "JMS / MQ listener (Spring JMS or Camel route) calling RuntimeService or the REST API"
        out["notes"] += ["Spring JMS listener or Apache Camel route that starts the process (POST /engine-rest/process-definition/key/{key}/start) "
                         "or correlates a message (POST /engine-rest/message) or calls RuntimeService directly.",
                         "If the producer can change, a Kafka/RabbitMQ consumer calling the same API is an alternative."]
        out["open_questions"] += ["Can the producer change broker?", "Ack/transaction semantics (at-least-once vs once)?",
                                  "Message format and correlation key?"]
    elif t == "file":
        out["strategy"] = "File/SFTP poller (Camel or Spring Integration) starting a process through the REST API or RuntimeService"
        out["open_questions"] += ["Source protocol and directory?", "File format/parsing?", "Post-processing (move/delete)?"]
    else:
        out["strategy"] = "REST facade that starts the process through the REST API or RuntimeService"
    if spec.get("package"):
        out["notes"].append(f"Pega service package '{spec['package']}' is not a runtime artifact: carry its authentication and "
                            "access group into the authorization of the calling user (see pega-access-to-camunda-authorizations).")
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("spec", help="spec JSON file, or '-' for stdin")
    ap.add_argument("--format", choices=["json", "bpmn"], default="json")
    args = ap.parse_args(argv)
    try:
        raw = sys.stdin.read() if args.spec == "-" else open(args.spec, encoding="utf-8").read()
        spec = json.loads(raw)
    except (OSError, ValueError) as e:
        fail(f"cannot read spec: {e}")
    if isinstance(spec, list):  # list written by parser_integration.py
        outs = [build(x) for x in spec]
        if args.format == "bpmn":
            print("\n\n".join(o["bpmn_fragment"] for o in outs if o.get("bpmn_fragment")))
        else:
            print(json.dumps(outs, indent=2))
        return 0
    out = build(spec)
    if args.format == "bpmn":
        if not out["bpmn_fragment"]:
            fail(f"no BPMN fragment for type '{out['type']}'; use --format json for the design notes")
        print(out["bpmn_fragment"])
    else:
        print(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
