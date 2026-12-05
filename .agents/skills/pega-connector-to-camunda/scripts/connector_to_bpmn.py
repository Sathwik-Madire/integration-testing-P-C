#!/usr/bin/env python3
"""Generate a Camunda service-task fragment from a Pega outbound connector spec.

Input: a JSON spec (file or '-' for stdin), for example
  {"type": "rest", "name": "FetchEmployeeDetails", "url": "https://api.example.com/emp/{{secrets.EMP_ID}}",
   "method": "GET", "auth": "bearer", "timeout_seconds": 30,
   "headers": {"Accept": "application/json"}, "result_variable": "employee"}

Supported "type": rest, http  -> Camunda 8 REST outbound connector task
                  soap, sql, email, kafka, jms, mq, file, genai, other -> job-worker task + advice.
Only the REST connector task is generated with its real element-template id
(io.camunda:http-json:1). For every other protocol the tool emits a job-worker
task with a clearly marked type and tells you which connector to pick from the
element-template catalog of YOUR Camunda version (ids differ per release).

Usage:
  connector_to_bpmn.py SPEC.json [--target c8|c7] [--format json|bpmn]

Exit codes: 0 ok | 2 bad arguments or invalid spec (message names the field)
Standard library only. Python 3.9+. Secrets are never read or written: pass
placeholders such as {{secrets.NAME}} (C8 legacy) or reference them by name.
"""
import argparse
import json
import re
import sys
from xml.sax.saxutils import escape

AUTH = {"none": "noAuth", "basic": "basic", "bearer": "bearer", "oauth2": "oauth-client-credentials-flow"}
ADVICE = {
    "soap": "Pick the SOAP outbound connector. Provide WSDL URL, operation and message; map WS-Security to its auth options.",
    "sql": "Pick the SQL (JDBC) outbound connector for PostgreSQL/MySQL/MSSQL; use a job worker for other databases or procedures.",
    "email": "Pick the Email outbound connector (SMTP). Move the Pega correspondence body into the connector body as a FEEL template.",
    "kafka": "Pick the Kafka Producer connector; map Data-Admin-Kafka security to its authentication fields.",
    "jms": "No out-of-the-box JMS connector found. Options: custom outbound connector (Connector SDK), job worker with a JMS client, or move the destination to Kafka/RabbitMQ/SQS.",
    "mq": "No out-of-the-box IBM MQ connector found. Options: custom connector / job worker with the IBM MQ JMS client, or Kafka Connect IBM MQ + Kafka connector.",
    "file": "No generic file/SFTP connector found in the catalog. Use a job worker, or cloud-storage connectors if storage moves.",
    "genai": "Use the AI Agent connector or a provider connector (Bedrock/OpenAI/Azure OpenAI/Gemini), or the REST connector to the provider API.",
    "other": "Wrap the client library in a job worker or custom connector.",
}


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
    if t not in {"rest", "http"} | set(ADVICE):
        fail(f"unknown type '{t}'. Valid: rest, http, " + ", ".join(sorted(ADVICE)))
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


def rest_fragment(spec):
    a = AUTH[spec.get("auth", "none").lower()]
    inputs = [("authentication.type", a), ("method", spec.get("method", "GET").upper()), ("url", spec["url"])]
    key = ident(spec["name"]).upper()
    ak = spec.get("auth", "none").lower()
    if ak == "bearer":
        inputs.append(("authentication.token", "{{secrets.%s_TOKEN}}" % key))
    elif ak == "basic":
        inputs += [("authentication.username", "{{secrets.%s_USER}}" % key),
                   ("authentication.password", "{{secrets.%s_PASSWORD}}" % key)]
    elif ak == "oauth2":
        inputs += [("authentication.oauthTokenEndpoint", spec.get("token_url", "TODO-token-endpoint")),
                   ("authentication.clientId", "{{secrets.%s_CLIENT_ID}}" % key),
                   ("authentication.clientSecret", "{{secrets.%s_CLIENT_SECRET}}" % key)]
    if spec.get("headers"):
        inputs.append(("headers", "= " + json.dumps(spec["headers"])))
    if spec.get("body"):
        inputs.append(("body", spec["body"]))
    if spec.get("timeout_seconds"):
        inputs += [("connectionTimeoutInSeconds", str(spec["timeout_seconds"])),
                   ("readTimeoutInSeconds", str(spec["timeout_seconds"]))]
    sid = ident(spec["name"])
    rv = spec.get("result_variable", sid + "Result")
    io = "\n".join(f'      <zeebe:input source="{escape(v, {chr(34): "&quot;"})}" target="{k}" />' for k, v in inputs)
    return (
        f'<bpmn:serviceTask id="Task_{sid}" name="{escape(spec["name"])}">\n'
        f'  <bpmn:extensionElements>\n'
        f'    <zeebe:taskDefinition type="io.camunda:http-json:1" retries="3" />\n'
        f'    <zeebe:ioMapping>\n{io}\n    </zeebe:ioMapping>\n'
        f'    <zeebe:taskHeaders>\n'
        f'      <zeebe:header key="resultVariable" value="{rv}" />\n'
        f'      <zeebe:header key="retryBackoff" value="PT5S" />\n'
        f'    </zeebe:taskHeaders>\n'
        f'  </bpmn:extensionElements>\n'
        f'</bpmn:serviceTask>'
    )


def worker_fragment(spec, t):
    sid = ident(spec["name"])
    return (
        f'<bpmn:serviceTask id="Task_{sid}" name="{escape(spec["name"])}">\n'
        f'  <bpmn:extensionElements>\n'
        f'    <!-- job type is a placeholder you own; match it in the worker -->\n'
        f'    <zeebe:taskDefinition type="pega.{t}.{sid}" retries="3" />\n'
        f'  </bpmn:extensionElements>\n'
        f'</bpmn:serviceTask>'
    )


def external_task_fragment(spec, t):
    sid = ident(spec["name"])
    return (f'<bpmn:serviceTask id="Task_{sid}" name="{escape(spec["name"])}" '
            f'camunda:type="external" camunda:topic="pega.{t}.{sid}" />')


def build(spec, target):
    t = validate(spec)
    notes, todo = [], []
    if t in ("rest", "http") and target == "c8":
        frag = rest_fragment(spec)
        notes.append("Confirm element-template id io.camunda:http-json:1 and property names against your Camunda 8 "
                     "version's REST connector template before committing.")
    elif target == "c8":
        frag = worker_fragment(spec, t)
        notes.append(ADVICE.get(t, ADVICE["other"]) if t not in ("rest", "http") else "")
    else:
        frag = external_task_fragment(spec, t)
        notes.append("Camunda 7: implement the topic as an External Task worker with the HTTP/SOAP/JMS client of your choice.")
    for k in ("url", "headers", "body"):
        v = json.dumps(spec.get(k, ""))
        if "{{secrets." in v or "secrets." in v:
            todo.append("Create the referenced secret(s) in the target secret store; never commit values.")
            break
    if spec.get("auth", "none").lower() != "none":
        todo.append("Create the generated secret names ({{secrets.<NAME>_TOKEN|_USER|_PASSWORD|_CLIENT_ID|_CLIENT_SECRET}}) in the target "
                    "secret store (Camunda 8.8+ docs also describe camunda.secrets.<name>: use the form your version supports). "
                    "Map the Pega authentication profile values into them; never commit values.")
    if spec.get("request_transform") or spec.get("response_transform"):
        todo.append("Re-express Pega request/response data transforms as FEEL input/output mappings (ioMapping / resultExpression).")
    return {"type": t, "target": target, "bpmn_fragment": frag, "notes": [n for n in notes if n], "todo": todo}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("spec", help="spec JSON file, or '-' for stdin")
    ap.add_argument("--target", choices=["c8", "c7"], default="c8")
    ap.add_argument("--format", choices=["json", "bpmn"], default="json", help="json (default) or just the BPMN fragment")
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
    print(out["bpmn_fragment"] if args.format == "bpmn" else json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
