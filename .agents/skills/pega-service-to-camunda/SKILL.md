---
name: pega-service-to-camunda
license: Proprietary
description: Maps Pega inbound integrations - Service-REST, Service-SOAP, Service-HTTP, Service-Email, Service-File, Service-JMS, Service-MQ, service packages and listeners (email, file, JMS, MQ) - to Camunda 8 inbound connectors (webhook, email, Kafka, RabbitMQ), the Orchestration Cluster REST API, brokers bridges or Camunda 7 REST, and generates start-event fragments. Use when migrating or designing how external systems, emails, files or messages start or advance a process, or when asked what replaces a Pega service rule, service package or listener.
compatibility: Python 3.9+ for scripts/service_to_bpmn.py (standard library only).
metadata:
  version: "0.1.0"
  target: "Camunda 8.8 primary, Camunda 7.21 secondary"
---

# Pega services and listeners to Camunda

## Input and output

- **Input:** plan items with `category: service`, plus a JSON spec per service: `type` (`rest|http|email|soap|jms|mq|file|other`), `name`, `uri`, `methods`, `package`, `auth` (`none|basic|apikey|jwt|hmac`), `process_id`. `parser_integration.py` writes `parsed/specs/services.json` (type, URI path, package) plus decoded service packages and listeners in `parsed/integration-extract.json`; methods and the service activity are not decoded, read them from the rule form.
- **Output per service:** the chosen start strategy, a BPMN start-event fragment where one exists, an API call example, and open questions.

## Get the input from a Pega archive

If you have a RAP zip and no spec yet, use the shared tool (one copy for all skills, in the package-level `tools/` folder).
Locate it: `python ../pega-to-camunda-integration-migration/scripts/locate_tools.py --rap <RAP.zip> --out-dir parsed`
(prints a ready-to-run `command`; if it cannot find `tools/`, ask the user to copy it next to `skills/` or set `PEGA_CAMUNDA_TOOLS`).
Run `parser_integration.py <RAP.zip> --out-dir parsed --strict`, read `parsed/parse-report.json` first, then use `parsed/specs/services.json`.

## Mapping (Camunda 8 first)

| Pega | Camunda 8 | Camunda 7 | Confidence |
|---|---|---|---|
| Service-REST / Service-HTTP | **HTTP Webhook** inbound connector on a start/message start event, or call `POST /v2/process-instances` directly | `POST /engine-rest/process-definition/key/{key}/start` or message | high |
| Service-Email + Email Listener + Email Account | **Inbound Email** connector (IMAP/POP3); Microsoft 365 Email inbound as alternative | mail poller / Camel starting via REST | high |
| Service-SOAP | **No inbound SOAP connector.** SOAP facade (Spring WS/CXF) that calls the REST API, or migrate consumers to REST | facade calling RuntimeService | low |
| Service-JMS, Service-MQ (+ listeners) | **No JMS/IBM MQ inbound connector.** Kafka/RabbitMQ/SQS consumer if the producer can change; else Camel route or Spring JMS listener calling `POST /v2/messages/publication` or the start API; or custom inbound connector | JMS listener calling RuntimeService | low |
| Service-File + File Listener | File/SFTP poller (Camel/Spring Integration) starting a process; or object-storage event to SQS inbound | same poller | low |
| Service Package | Not a runtime object: carries **authentication** (webhook auth type) and **access group** (caller's authorizations) | authorization for the calling user | medium |
| Service-Java / EJB / Custom | REST facade or custom inbound connector | REST facade | low |

Webhook options, message correlation, authentication choices and the REST API entry points: read
`references/camunda-inbound-options.md` when picking between webhook, direct API and message correlation.
Pega service types, packages, listeners and their settings: read `references/pega-service-types.md`
when interpreting a rule form.

## Workflow

1. Group services by package: the package defines shared auth and access group.
2. Pick the start strategy per service with the table. Prefer a **message start event** when the call may need to correlate to an existing instance; use a plain start for case creation.
3. Generate: `python scripts/service_to_bpmn.py parsed/specs/services.json --target c8` (a single object or a list) (`--format bpmn` prints only the fragment; `-` reads stdin). Types without a BPMN fragment (SOAP, JMS, MQ, file) return the design and open questions; `--format bpmn` then exits 2 and says so.
4. Decide sync vs async: if the Pega caller read the response (case id, status), configure the webhook response expression / sync mode, or return an acknowledgement and add a status endpoint.
5. Map the service package to webhook auth plus a technical client's authorizations (hand over to `pega-access-to-camunda-authorizations`).
6. Replace the service activity: its logic becomes the first tasks of the process (create/route work) handled by workers.
7. Contract test with the real consumer payloads, including auth failure and malformed input.

## Gotchas

- Pega Service-REST URLs follow `/PRRestService/<package>/<class>/<URI template>`; consumers may hard-code them. Keep a compatibility URL (API gateway rewrite) or the webhook `context` equal to the old path segment.
- Webhook property names differ between Camunda releases; the generated `inbound.*` properties are a starting point to confirm against the element template.
- Direct `POST /v2/process-instances` needs CREATE_PROCESS_INSTANCE authorization and a client-credentials token; the message endpoint needs CREATE on MESSAGE and returns 503 `RESOURCE_EXHAUSTED` under backpressure: callers must retry.
- Pega JMS MDB listeners were deprecated with EAR (8.6) and removed in 8.7; MQ listeners work only in web-app deployments. Do not assume a running listener equals live traffic; check the Blocked flag and ask owners.
- Email services often do classification or extraction after intake (here a GenAI connector exists): migrate intake and extraction as separate steps.
- Never put mailbox credentials in BPMN; use connector secrets.

## Files

- `scripts/service_to_bpmn.py`: start-point generator (`--help` for flags and exit codes).
- `references/pega-service-types.md`, `references/camunda-inbound-options.md`.
