#!/usr/bin/env python3
"""Generate a Camunda start-point design from a Pega inbound service spec.

Input: JSON spec (file or '-'), for example
  {"type": "rest", "name": "CaseStatusCount", "uri": "/cases/status-count", "methods": ["GET"],
   "package": "DEMOPKG", "auth": "basic", "process_id": "case-status-count"}

"type": rest, http, email, soap, jms, mq, file, other.
Output (JSON): chosen strategy, a BPMN start-event fragment where one exists, a
ready-to-edit API call example, and open questions.

Fragments use the HTTP Webhook / start-instance API shapes. Property names of
connector templates change between releases: confirm them against the element
template of your target version (marked in notes).

Usage:
  service_to_bpmn.py SPEC.json [--target c8|c7] [--format json|bpmn]

Exit codes: 0 ok | 2 bad arguments or invalid spec
Standard library only. Python 3.9+.
"""
import argparse
import json
import re
import sys

TYPES = ["rest", "http", "email", "soap", "jms", "mq", "file", "other"]
WEBHOOK_AUTH = {"none": "NONE", "basic": "BASIC", "apikey": "APIKEY", "jwt": "JWT", "hmac": "NONE"}


def fail(msg):
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(2)


def ident(s):
    return re.sub(r"[^A-Za-z0-9_]", "_", s)


def build(spec, target):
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
    out = {"type": t, "target": target, "strategy": "", "bpmn_fragment": None, "api_example": None,
           "notes": [], "open_questions": []}

    if t in ("rest", "http"):
        if target == "c8":
            out["strategy"] = "HTTP Webhook inbound connector on a start (or message start) event"
            out["bpmn_fragment"] = (
                f'<bpmn:startEvent id="Start_{sid}" name="{spec["name"]}">\n'
                f'  <bpmn:extensionElements>\n'
                f'    <zeebe:properties>\n'
                f'      <zeebe:property name="inbound.type" value="io.camunda:webhook:1" />\n'
                f'      <zeebe:property name="inbound.context" value="{ident(spec.get("uri", sid).strip("/")).lower()}" />\n'
                f'      <zeebe:property name="inbound.method" value="{methods[0] if len(methods) == 1 else "any"}" />\n'
                f'      <zeebe:property name="inbound.auth.type" value="{WEBHOOK_AUTH[auth]}" />\n'
                f'    </zeebe:properties>\n'
                f'  </bpmn:extensionElements>\n'
                f'  <bpmn:messageEventDefinition id="Msg_{sid}" />\n'
                f'</bpmn:startEvent>'
            )
            out["notes"].append("URL becomes <connectors-base>/inbound/<context>. Property names vary by release: confirm against "
                                "the Webhook element template. Use a FEEL response expression for status/body, and "
                                "sync response mode if the Pega caller expects the result in the HTTP response.")
            out["api_example"] = (f'curl -X POST "$CAMUNDA_REST/v2/process-instances" -H "Authorization: Bearer $TOKEN" '
                                  f'-H "Content-Type: application/json" -d \'{{"processDefinitionId":"{pid}","variables":{{}}}}\'')
            out["notes"].append("Alternative: callers hit POST /v2/process-instances directly with a client-credentials token "
                                "(requires CREATE_PROCESS_INSTANCE authorization). Prefer the webhook when you must keep a business URL.")
        else:
            out["strategy"] = "Camunda 7 REST API start or message correlation"
            out["api_example"] = f'POST /engine-rest/process-definition/key/{pid}/start  {{"variables":{{}}}}'
            out["notes"].append("Or a Spring REST controller that maps the Pega request and calls RuntimeService.")
        out["open_questions"] += ["Request/response data transforms?", "Is the response synchronous (needs result)?"]
    elif t == "email":
        out["strategy"] = "Inbound Email connector (IMAP/POP3) on a start / message start event" if target == "c8" \
            else "Mail poller / Camel route starting a process through the REST API"
        if target == "c8":
            out["bpmn_fragment"] = (
                f'<bpmn:startEvent id="Start_{sid}" name="{spec["name"]}">\n'
                f'  <bpmn:extensionElements>\n'
                f'    <zeebe:properties>\n'
                f'      <zeebe:property name="inbound.type" value="{{{{ADD-EMAIL-INBOUND-TEMPLATE-ID}}}}" />\n'
                f'    </zeebe:properties>\n'
                f'  </bpmn:extensionElements>\n'
                f'  <bpmn:messageEventDefinition id="Msg_{sid}" />\n'
                f'</bpmn:startEvent>'
            )
            out["notes"].append("Replace the placeholder with the Email inbound element template from your version. "
                                "Map listener polling interval, folder and post-processing (read/delete/move) explicitly.")
        out["open_questions"] += ["Mailbox, folder, filter rules?", "Attachments needed in the process?",
                                  "What did the Pega service activity do (create case, route)?"]
    elif t == "soap":
        out["strategy"] = "SOAP facade (no inbound SOAP connector; the SOAP connector is outbound only)"
        out["notes"] += ["Build a thin facade (Spring WS / CXF) that validates the SOAP request and starts the process via REST.",
                         "If consumers can change, migrate them to REST + webhook and retire the SOAP contract."]
        out["open_questions"] += ["Which consumers need the WSDL unchanged?", "WS-Security requirements?"]
    elif t in ("jms", "mq"):
        out["strategy"] = "Broker bridge: no JMS / IBM MQ inbound connector found"
        out["notes"] += ["Preferred: change the producer to Kafka/RabbitMQ/SQS and use the matching inbound consumer connector.",
                         "Otherwise: Spring JMS listener or Apache Camel route that calls POST /v2/messages/publication "
                         "(correlate to a message start event) or POST /v2/process-instances.",
                         "Or build a custom inbound connector with the Connector SDK (InboundConnectorExecutable)."]
        out["open_questions"] += ["Can the producer change broker?", "Ack/transaction semantics (at-least-once vs once)?",
                                  "Message format and correlation key?"]
    elif t == "file":
        out["strategy"] = "File/SFTP poller (Camel or Spring Integration) starting a process; no file inbound connector found"
        out["open_questions"] += ["Source protocol and directory?", "File format/parsing?", "Post-processing (move/delete)?"]
    else:
        out["strategy"] = "REST facade that starts the process, or custom inbound connector"
    if spec.get("package"):
        out["notes"].append(f"Pega service package '{spec['package']}' is not a runtime artifact: carry its authentication and "
                            "access group into webhook auth and the caller's authorizations (see pega-access-to-camunda-authorizations).")
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("spec", help="spec JSON file, or '-' for stdin")
    ap.add_argument("--target", choices=["c8", "c7"], default="c8")
    ap.add_argument("--format", choices=["json", "bpmn"], default="json")
    args = ap.parse_args(argv)
    try:
        raw = sys.stdin.read() if args.spec == "-" else open(args.spec, encoding="utf-8").read()
        spec = json.loads(raw)
    except (OSError, ValueError) as e:
        fail(f"cannot read spec: {e}")
    if isinstance(spec, list):  # list written by parser_integration.py
        outs = [build(x, args.target) for x in spec]
        if args.format == "bpmn":
            print("\n\n".join(o["bpmn_fragment"] for o in outs if o.get("bpmn_fragment")))
        else:
            print(json.dumps(outs, indent=2))
        return 0
    out = build(spec, args.target)
    if args.format == "bpmn":
        if not out["bpmn_fragment"]:
            fail(f"no BPMN fragment for type '{out['type']}' / target {args.target}; use --format json for the design notes")
        print(out["bpmn_fragment"])
    else:
        print(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
