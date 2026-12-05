---
name: pega-service-soap-to-springboot-c7-24
description: Use when a Pega Service-SOAP rule (an inbound SOAP web service with a service package, request and response parameters, SOAP headers and faults) has to be migrated to a Spring Boot SOAP endpoint that runs its logic on Camunda 7.24 through the engine REST API, or when asked to generate, extend or debug that SOAP facade, its WSDL, its BPMN or its external task workers. Reads the parser output of any RAP archive.
compatibility: Python 3.9+ (scripts, standard library only). To build the generated project - Java 17+, Maven 3.9+, network to Maven Central. To run it - Camunda 7.24 with the REST API (for example Camunda Run started with --rest).
metadata:
  version: "0.1.0"
  target: "Camunda 7.24.x"
  stack: "Spring Boot 3.5.5, Spring Web Services 4.1.x, camunda-bpm-spring-boot-starter-external-task-client 7.24.0"
license: Proprietary
---

# Pega Service-SOAP to Spring Boot on Camunda 7.24

A Pega Service-SOAP rule is one SOAP operation (package + class + method) served by the `PRSOAPServlet`: the Request tab maps the SOAP header and body parameters to the
clipboard, the service activity runs, the Response tab builds the reply, the Faults tab defines SOAP faults. The migration is a Spring Boot app with Spring Web Services:
the same URL form, a generated WSDL, one endpoint per operation. The endpoint does **not** embed the engine: it starts a Camunda 7 process through the **engine REST API**,
waits for it and answers. The activity becomes an external task handler (worker) in the same app: an `@ExternalTaskSubscription` `ExternalTaskHandler` of the official Camunda 7.24 external task client Spring Boot starter, configured with `camunda.bpm.client.*`. Camunda 8 twin: `pega-service-soap-to-springboot`.

## What is verified and what is not

Pega's help pages (summarised in `docs/research/Pega_Service_Rules_REST_SOAP_Email.md`, section 2) give the tabs, the execution modes, the fault conditions, the default
namespace and the package authentication types. The rule's **stored property names** are not in them: `scripts/c7_24_service_soap_spec.py` reads the rule by structure and
value (the `Embed-InterfaceParameter` rows Service-REST and Service-Email rules store). **With a real rule, compare `service-soap-spec.json` with the rule form and tell the
user what the extractor reported.** Every fact lives in `scripts/c7_24_soap_tables.json` with its provenance (`[doc]` or `[unverified]`); change behaviour there, not in code.

## What is deterministic and what you write

| Deterministic (scripts) | Dynamic (you write, with the user) |
|---|---|
| Endpoint form `/prweb/PRSOAPServlet/SOAP/<package>/<class>/<method>`, routing by the first Body element, WSDL per package and class (default namespace `urn:PegaRULES:SOAP.<package>:<class>`) | What a Pega activity does when it is not in the archive (the stub throws: fails closed) |
| Typed request/response parameters and headers, Mapping / Service / When faults, constants | The booleans of the Pega When rules (the activity returns them) |
| BPMN per operation, engine REST client, external task handlers (workers) for converted activities, tests | WS-Security, custom authentication, queued execution, XML Page schemas |

## Workflow

1. **Spec.** Get `integration-extract.json` from `../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py`, then
   `python scripts/c7_24_service_soap_spec.py parsed/integration-extract.json --out service-soap-spec.json [--target-namespace URI]`. Read the `unresolved` and `notes` it prints.
2. **Decide with the user:** the target namespace (a custom one is set on the service package), SOAP 1.1 or 1.2 (`--soap-version`), authentication (`--auth`), Java package, `--history-ttl`.
3. **Generate.** `python scripts/c7_24_gen_springboot_soap.py service-soap-spec.json --out-dir <project> --java-package <pkg> [--activities parsed/integration-extract.json]`.
   Exit 4 = authentication cannot be derived (OAuth 2.0 and Custom authentication are not SOAP package types this generator secures): ask, pass `--auth basic|oauth2|none`.
4. **Activities.** With `--activities` the converted Pega steps become the external task handlers (workers) (`activity-conversion.json`: converted / need a hook / not converted; a step not converted
   throws at run time, the task becomes an incident, the caller gets a Server fault). Activities missing from the archive are stubs that throw: ask for the steps, do not invent them.
5. **Verify.** `mvn verify` (unit tests run), start Camunda 7.24 and the app (`ENGINE_REST_URL`, `PEGA_BASIC_USER`, `PEGA_BASIC_PASSWORD`), fetch `GET /prweb/PRSOAPServlet/<Package>.wsdl`,
   call each operation with the consumer's real requests (a bad value, a missing header, a failing activity) and compare with the same call to Pega.

## Behaviour (verified live on Camunda Run 7.24)

- Request: parameters become **typed** variables (`Long`, `Integer`, `Double`, `Boolean`, `String`); a value that cannot be converted is a **Client fault** (Pega Mapping Error)
  raised **before anything is started**; a malformed envelope is rejected by Spring Web Services before any endpoint runs.
- Start: `POST /engine-rest/process-definition/key/{key}/start`, then poll `/history/process-instance/{id}` until `COMPLETED`, read `/history/variable-instance`.
  An **incident** (failed activity) is a Server fault at once and the incident stays on the engine; a **timeout** (`PEGA_ENGINE_REQUEST_TIMEOUT`, default PT30S) is a Server fault and the
  instance is cancelled (`pega.engine.cancel-on-timeout`) so it cannot run its effects after the caller was told it failed. Engine unreachable is a Server fault at once (no hang).
- The BPMN (start, external service task `pega.activity.<Activity>`, end, `camunda:historyTimeToLive`) is deployed through `/deployment/create` at start-up **and again on a 404**, so an
  engine that lost its in-memory deployments recovers on the next call; the external task client re-subscribes by itself.
- Security errors are HTTP 401 from Spring Security (Basic from `PEGA_BASIC_USER` / `PEGA_BASIC_PASSWORD`), not SOAP faults. All SOAP faults are HTTP 500 as in Pega. An unknown operation is HTTP 404.
- A When fault is a Server fault with the constant text of the rule or `faultString` from the handler; Service Error / Mapping Error constants replace the standard message.
- One-way operations answer with no body. Decimals travel as JSON doubles (`19.90` comes back as `19.9`); dates are ISO-8601 text.

## Gotchas

- **Spring Boot 3.5, not 4.x**: Camunda 7.24 is built for it. The external task client needs `jakarta.xml.bind-api` and `jaxb-runtime` **at run time** (already in the pom template).
- Process variables of type Json need Camunda Spin on the engine (Run has it); the generated handler sends maps and lists as Json.
- Not generated, reported: WS-Security profile [unverified semantics], MTOM, XML Page schemas, Map To Username/Password (credentials never reach the process), Requestor ID, Queue When,
  asynchronous execution, RPC/encoded, custom authentication.
- The engine REST API has no authentication by default; set `ENGINE_REST_USER` and `ENGINE_REST_PASSWORD` when it does, and use TLS.

## Files

- `scripts/c7_24_service_soap_spec.py`, `scripts/c7_24_gen_springboot_soap.py` (`--help`), `scripts/c7_24_soap_tables.json` (the data tables).
- `scripts/activity_gen.py`, `scripts/activity_java.py`, `scripts/java_runtime/` - the Pega activity converter (a copy kept here so versions stay isolated; only the external task handler side differs from the C8 copy).
- `assets/templates/` - the project parts. `references/pega-service-soap-model.md` (Pega tabs, execution modes, faults), `references/springboot-soap-c7-24.md` (design and measured behaviour).
- Tests, in the repository folder scripts/c7_24 (not part of the skill folder): test_service_soap_springboot_c7_24.py (offline), c7_24_springboot_soap_test.py (live: Maven + Camunda Run 7.24).
