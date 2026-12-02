---
name: pega-service-to-camunda-c7-24
description: Use when migrating Pega inbound integrations (Service-REST, Service-SOAP, Service-Email, service packages, email listeners) to Camunda 7.24, when asked what replaces a Pega service rule or listener on Camunda 7.24, or when you need to know which generator skill converts a given service type of a RAP archive.
compatibility: Python 3.9+ (standard library only) for scripts/service_to_bpmn.py. The generators it names need Java 17 and Maven for the generated Spring Boot projects.
metadata:
  version: "0.2.0"
  target: "Camunda 7.24 only"
---

# Pega services to Camunda 7.24: the router

Camunda 7.24 has no inbound connectors. A Pega service becomes a small Spring Boot application in front of the engine REST API
(start or message correlation), with the Pega activity's logic running as external task workers. Three generator skills exist;
this skill decides which one applies and prints the commands.

## Scope (decided by the user)

| Pega service | Generator skill |
|---|---|
| Service-REST | `pega-service-rest-to-springboot-c7-24` |
| Service-SOAP | `pega-service-soap-to-springboot-c7-24` |
| Service-Email (+ email listener, email account) | `pega-service-email-to-springboot-c7-24` |
| Service-JMS, MQ, File, HTTP, Java, others | **no generator**: reported as not converted, never guessed |

The table lives in `scripts/service_routes.json`; adding a generator means adding a row there.

## Workflow

1. **Parse.** `python -I ../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py <RAP.zip> --out-dir parsed` (read `parse-report.json` first).
2. **Route.** `python -I scripts/service_to_bpmn.py parsed/integration-extract.json --out-dir out` lists every service, the skill that converts it and the two commands (spec, generate). Services of other types appear under `unrouted`.
3. **Run the generators** with the printed commands, then follow that skill's SKILL.md: each reports what it could not resolve from the archive (logic of activities, parameter names, unverified Pega settings). Relay that list to the user; do not fill gaps.
4. **Service package** is not a runtime object: its authentication type and access group are read by the generators. Map the access group to Camunda authorizations with `pega-access-to-camunda-authorizations-c7-24`.
5. **Verify** each generated project against its own live test (Camunda Run 7.24) and with the real consumer's payloads, including authentication failure and malformed input.

## Gotchas

- The archive is the only source of names and values. Nothing in these skills is hard-coded from a particular archive.
- The Pega facts the generators rely on are in `docs/research/Pega_Service_Rules_REST_SOAP_Email.md` (legacy Pega help, versions 7.2 to 8.2; docs.pega.com could not be read). Items marked `[unverified]` need a check on a live Pega.
- Engine REST is generic (typed variables, no business URLs, no authentication by default). The generated facades keep the business contract; secure the engine REST API separately.
- Email: mail credentials come from environment variables, never from BPMN or code.
- Pega JMS and MQ listeners are out of scope for now; ask the owners whether they carry live traffic before deciding anything.

## Files

- `scripts/service_to_bpmn.py` (router; `--help` for flags and exit codes), `scripts/service_routes.json`.
- `references/pega-service-types.md`, `references/camunda-inbound-options.md`: background on Pega service types and Camunda 7 start options.
