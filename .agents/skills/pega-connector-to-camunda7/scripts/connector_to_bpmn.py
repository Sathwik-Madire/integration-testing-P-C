#!/usr/bin/env python3
"""Generate a Camunda 7.24 service-task fragment from a Pega outbound connector spec.

Input: a JSON spec (file or '-' for stdin), for example
  {"type": "rest", "name": "FetchEmployeeDetails", "url": "https://api.example.com/emp/{{secrets.EMP_ID}}",
   "method": "GET", "auth": "bearer", "timeout_seconds": 30,
   "headers": {"Accept": "application/json"}, "result_variable": "employee"}

Supported "type": rest, http, soap, sql, email, kafka, jms, mq, file, genai, other
                  -> External Task service task (camunda:type="external", topic pega.<type>.<name>).
Implement each topic as an External Task worker with the HTTP/SOAP/JMS/JDBC client of your choice.

Usage:
  connector_to_bpmn.py SPEC.json [--format json|bpmn]

Exit codes: 0 ok | 2 bad arguments or invalid spec (message names the field)
Standard library only. Python 3.9+. Secrets are never read or written: reference
them by environment-variable name.
"""
import argparse
import json
import re
import sys
from xml.sax.saxutils import escape

AUTH = {"none": "noAuth", "basic": "basic", "bearer": "bearer", "oauth2": "oauth-client-credentials-flow"}
TYPES = {"rest", "http", "soap", "sql", "email", "kafka", "jms", "mq", "file", "genai", "other"}


def fail(msg):
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(2)


def ident(name):
    return re.sub(r"[^A-Za-z0-9_]", "_", name)


def validate(spec):
    if not isinstance(spec, dict):
        fail("spec must be a JSON object")
    for k in ("type", "name"):
        if not spec.get(k):
            fail(f"missing required field '{k}'")
    t = spec["type"].lower()
    if t not in TYPES:
        fail(f"unknown type '{t}'. Valid: rest, http, " + ", ".join(sorted(TYPES - {"rest", "http"})))
    if t in ("rest", "http"):
        if not spec.get("url"):
            fail("rest/http spec needs 'url'")
        m = spec.get("method", "GET").upper()
        if m not in {"GET", "POST", "PUT", "PATCH", "DELETE"}:
            fail(f"method must be GET, POST, PUT, PATCH or DELETE. Received: {m}")
        a = spec.get("auth", "none").lower()
        if a not in AUTH:
            fail(f"auth must be one of {sorted(AUTH)}. Received: {a}")
    return t


def external_task_fragment(spec, t):
    sid = ident(spec["name"])
    return (f'<bpmn:serviceTask id="Task_{sid}" name="{escape(spec["name"])}" '
            f'camunda:type="external" camunda:topic="pega.{t}.{sid}" />')


def build(spec):
    t = validate(spec)
    notes, todo = [], []
    frag = external_task_fragment(spec, t)
    notes.append("Camunda 7: implement the topic as an External Task worker with the HTTP/SOAP/JMS client of your choice.")
    for k in ("url", "headers", "body"):
        v = json.dumps(spec.get(k, ""))
        if "secrets." in v:
            todo.append("Create the referenced secret(s) in the target secret store; never commit values.")
            break
    if spec.get("auth", "none").lower() != "none":
        todo.append("Provide the credentials to the worker (environment variables or your secret store; Camunda 7 has no "
                    "built-in secrets store). Map the Pega authentication profile values into them; never commit values.")
    if spec.get("request_transform") or spec.get("response_transform"):
        todo.append("Re-express Pega request/response data transforms in the worker or as JUEL/script input-output mappings.")
    return {"type": t, "target": "c7", "bpmn_fragment": frag, "notes": [n for n in notes if n], "todo": todo}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("spec", help="spec JSON file, or '-' for stdin")
    ap.add_argument("--format", choices=["json", "bpmn"], default="json", help="json (default) or just the BPMN fragment")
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
    print(out["bpmn_fragment"] if args.format == "bpmn" else json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
