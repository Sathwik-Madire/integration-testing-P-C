---
name: pega-service-to-camunda-c7-24
description: Maps Pega inbound integrations - Service-REST, Service-SOAP, Service-HTTP, Service-Email, Service-File, Service-JMS, Service-MQ, service packages and listeners - to Camunda 7 starts through the engine REST API (process start, message correlation), RuntimeService callers, mail/JMS/file pollers (Spring, Camel) and external task workers, and generates a design with API call examples. Use when migrating or designing how external systems, emails, files or messages start or advance a process on Camunda 7, or when asked what replaces a Pega service rule, service package or listener in Camunda 7.
compatibility: Python 3.9+ for scripts/service_to_bpmn.py (standard library only).
metadata:
  version: "0.1.0"
  target: "Camunda 7.21"
---

# Pega services and listeners to Camunda 7

## Input and output

- **Input:** plan items with `category: service`, plus a JSON spec per service: `type` (`rest|http|email|soap|jms|mq|file|other`), `name`, `uri`, `methods`, `package`, `auth` (`none|basic|apikey|jwt|hmac`), `process_id`. `parser_integration.py` writes `parsed/specs/services.json` (type, URI path, package) plus decoded service packages and listeners in `parsed/integration-extract.json`; methods and the service activity are not decoded, read them from the rule form.
- **Output per service:** the chosen start strategy, an API call example, notes and open questions. Camunda 7 has no inbound connectors, so no BPMN start-event fragment is generated: starts are done by the REST API or RuntimeService, and the BPMN start event is a plain (or message) start event.

## Get the input from a Pega archive

If you have a RAP zip and no spec yet, use the shared tool (one copy for all skills, in the package-level `tools/` folder).
Locate it: `python ../pega-to-camunda-integration-migration/scripts/locate_tools.py --rap <RAP.zip> --out-dir parsed`
(prints a ready-to-run `command`; if it cannot find `tools/`, ask the user to copy it next to `skills/` or set `PEGA_CAMUNDA_TOOLS`).
Run `parser_integration.py <RAP.zip> --out-dir parsed --strict`, read `parsed/parse-report.json` first, then use `parsed/specs/services.json`.

## Mapping

| Pega | Camunda 7 | Confidence |
|---|---|---|
| Service-REST / Service-HTTP | `POST /engine-rest/process-definition/key/{key}/start`, or `POST /engine-rest/message` for a message start or correlation; or a Spring REST controller calling RuntimeService | high |
| Service-Email + Email Listener + Email Account | Mail poller / Camel route starting a process through the REST API | high |
| Service-SOAP | SOAP facade (Spring WS/CXF) calling the REST API or RuntimeService | low |
| Service-JMS, Service-MQ (+ listeners) | Spring JMS listener or Camel route calling RuntimeService or the REST API | low |
| Service-File + File Listener | File/SFTP poller (Camel/Spring Integration) starting a process | low |
| Service Package | Not a runtime object: carries authentication and the **access group**, which becomes the authorization of the calling user | medium |
| Service-Java / EJB / Custom | REST facade calling RuntimeService | low |

Engine REST start and message endpoints, authentication choices and how to choose: read
`references/camunda-inbound-options.md` when picking between REST start, message correlation and an in-process listener.
Pega service types, packages, listeners and their settings: read `references/pega-service-types.md`
when interpreting a rule form.

## Workflow

1. Group services by package: the package defines shared auth and access group.
2. Pick the start strategy per service with the table. Prefer message correlation (`/message`) when the call may need to join an existing instance; use the process start endpoint for case creation.
3. Generate: `python scripts/service_to_bpmn.py parsed/specs/services.json` (a single object or a list) (`--format bpmn` is accepted but Camunda 7 produces no fragment, so it exits 2 and says so; `-` reads stdin). The JSON output holds the strategy, API example, notes and open questions.
4. Decide sync vs async: if the Pega caller read the response (case id, status), return it from a REST controller (start the instance, return the id or the result variables) or return an acknowledgement and add a status endpoint.
5. Map the service package to authentication in front of the REST API (engine REST authentication filter, gateway or Spring Security) plus the calling user's Camunda authorizations (hand over to `pega-access-to-camunda-authorizations`).
6. Replace the service activity: its logic becomes the first tasks of the process (create/route work) handled by external task workers or Java delegates.
7. Contract test with the real consumer payloads, including auth failure and malformed input.

## Gotchas

- Pega Service-REST URLs follow `/PRRestService/<package>/<class>/<URI template>`; consumers may hard-code them. Keep a compatibility URL (API gateway rewrite or a controller mapped to the old path).
- The engine REST API is generic: it exposes engine variables as typed objects (`{"value": ..., "type": ...}`) and has no business URLs or custom responses. Put a Spring REST controller or gateway in front when the Pega contract must be kept.
- The engine REST API has no authentication by default; secure it before exposing it to the old consumers.
- Pega JMS MDB listeners were deprecated with EAR (8.6) and removed in 8.7; MQ listeners work only in web-app deployments. Do not assume a running listener equals live traffic; check the Blocked flag and ask owners.
- Email services often do classification or extraction after intake: migrate intake and extraction as separate steps.
- Never put mailbox credentials in BPMN or code; use externalized configuration or a secrets store.

## Files

- `scripts/service_to_bpmn.py`: start-point design generator (`--help` for flags and exit codes).
- `references/pega-service-types.md`, `references/camunda-inbound-options.md`.
