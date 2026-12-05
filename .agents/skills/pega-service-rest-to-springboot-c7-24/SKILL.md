---
name: pega-service-rest-to-springboot-c7-24
description: Use when a Pega Service-REST rule (an inbound REST service with a service package, URI template or resource path, methods, request and response mapping, response conditions and a service activity) has to be migrated to a Spring Boot facade that runs its logic on Camunda 7.24 through the engine REST API, or when asked to generate, extend or debug that facade. Reads the parser output of any RAP archive, so every Service-REST rule found in it is covered.
compatibility: Python 3.9+ (scripts, standard library only). To build the generated project - Java 17+, Maven 3.9+, network to Maven Central. To run it - Camunda 7.24 with the REST API (for example Camunda Run, `start.bat --rest`; Json variables need Spin, which Run has).
metadata:
  version: "0.1.0"
  target: "Camunda 7.24.x"
license: Proprietary
---

# Pega Service-REST to Spring Boot on Camunda 7.24

A Pega Service-REST rule is an HTTP endpoint (`/PRRestService/<package>/<class>/<URI template>`) whose methods each run a service
activity and map request and response data. The migration is a Spring Boot 3.5 / Java 17 app that **keeps the URLs**, and per method
validates the request, starts a Camunda 7 process through the **engine REST API** (no embedded engine, so it works with Camunda Run,
a shared engine or an embedded one), waits for the result (or acknowledges), and answers like the rule's response condition.
The activity becomes a Java external task handler (worker): an `@ExternalTaskSubscription` bean (`ExternalTaskHandler`) of the official Camunda 7.24 Spring Boot starter. Facts about the rule come from `../../../docs/research/Pega_Service_Rules_REST_SOAP_Email.md`.

## What is deterministic and what you write

| Deterministic (scripts, do not improvise) | Dynamic (you write, with the user) |
|---|---|
| URL forms, which methods exist (only those with a service activity) | What each Pega activity does when the archive lacks it: the handler bodies |
| Path / query / header / body parameters, types, process variable names, request validation | Validation or business rules the activity hid |
| Response status, content type, headers, JSON names (default condition); Mapping / Service Error statuses when stated | When / Queue When conditions (their logic is not in an export) |
| Authentication from the service package, execution mode (sync / async) | Error response bodies (not in a rule export) |
| BPMN, process keys, topics, project, tests, security config | Which URL forms consumers really use |

Lookup tables (Java types, methods, execution-mode words, condition types, default statuses, authentication types, message-data
Map To values) are data in `scripts/c7_24_service_rest_tables.json`, each with its source; extend the table, not the code.

## Workflow

1. **Spec.** Get `integration-extract.json` from `../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py`, then
   `python scripts/c7_24_service_rest_spec.py parsed/integration-extract.json --out service-rest-spec.json`.
   Read `unresolved` and `notes` of every service first: they list what the archive does not contain.
2. **Decide with the user** (ask): Java package / group id, authentication (`--auth`), URL forms (`--url-forms`), execution mode
   (`--execution-mode`, default from the rule), engine address and credentials, who supplies activity logic the archive lacks.
3. **Generate.** `python scripts/c7_24_gen_springboot.py service-rest-spec.json --out-dir <project> --java-package <pkg> --activities parsed/integration-extract.json`.
   Exit 4: a package's authentication cannot be derived (for example Custom authentication): ask, then pass `--auth`.
4. **Write the missing activities.** Stubs in `worker/<Class>Workers.java` throw `UnsupportedOperationException`: until implemented the
   endpoint answers 500 (the task fails, retries, becomes an incident). Name the activity and the variables it must return; do not invent steps.
5. **Verify.** `mvn verify` (its unit tests: MockMvc per method, a fake-engine test of the REST client), start Camunda Run, then
   `java -jar target/pega-service-rest-0.1.0.jar` and call every endpoint (missing credentials, malformed body, wrong type, unknown path).

## What the facade does per request

1. Spring Security (Basic from `PEGA_BASIC_USER` / `PEGA_BASIC_PASSWORD`, or OAuth 2.0 resource server `PEGA_JWT_ISSUER_URI`, or open) -> 401.
2. Validation before anything starts: malformed JSON, a value of the wrong declared type, a missing required parameter, a path variable of the
   wrong type -> 400 (no process instance exists afterwards). Pega's own default Mapping Error is 500; the 400 is a migration choice,
   overridden per service by a Mapping Error response condition that states a status.
3. `POST /engine-rest/process-definition/key/{key}/start` with typed variables (String, Long, Double, Boolean, Json). The app deploys its BPMN
   itself (`POST /deployment/create`, duplicate filtering) at the first call and again if the engine lost it.
4. Sync: poll `/history/process-instance/{id}`; COMPLETED -> read `/history/variable-instance` -> default response condition. An incident
   (retries exhausted) -> 500; wait timeout (`PEGA_WAIT_TIMEOUT`, default PT30S) -> 504; engine not reachable -> 503; engine refused -> 502.
   Async rule: 202 with `processInstanceId`, `pxQueueItemID`, `statusUrl`; `GET /PRRestService/<package>/status/{id}` gives RUNNING, COMPLETED (with the
   `httpStatus` and `result` the sync service would send), FAILED or TERMINATED; unknown id -> 404.
5. External task handlers (workers): `camunda-bpm-spring-boot-starter-external-task-client` 7.24.0 (with `jakarta.xml.bind-api` and `jaxb-runtime`, both required at run time), settings `camunda.bpm.client.*` (`PEGA_WORKER_LONG_POLL_MS` = `async-response-timeout`, `PEGA_WORKER_LOCK_MS` = `lock-duration`); one `@ExternalTaskSubscription("pega.activity.<Activity>")` handler bean per activity;
   failure calls `handleFailure` with retries-1 and `PEGA_WORKER_RETRY_DELAY_MS` (default 1 attempt: `PEGA_WORKER_RETRIES`); a step that cannot be converted
   throws, so the activity fails closed. The incident stays in the engine for a retry (`PUT /external-task/{id}/retries`).

## Gotchas

- **URL forms.** `/PRRestService/<package>/<class>/<URI>` is the documented Service-REST URL. The C8 skill also serves `/prweb/api/<package>/<version>/<uri>`
  (what an export's `pyEndpointURL` carries); the help pages describe `/prweb/api/` as the platform Pega API, not Service REST [unverified for service rules],
  so both are served by default and `--url-forms classic` drops it.
- **Execution mode.** The three documented labels are matched by words (`asynchronous` -> async). Queue-on-error is served synchronously; Pega's queueing
  to a request processor is not reproduced (the instance stays as an incident) [unverified how the mode is stored].
- **Response conditions.** Default is generated. Mapping Error / Service Error statuses are applied; Security Error stays Spring's 401; When / Queue When are reported.
  Stored spelling of condition types is [unverified]: names are compared without case and spaces.
- **Message data.** Only JSON bodies (Map To Clipboard / JSON). XML / delimited / structured parse rules and HTML PostData are reported as unresolved.
- **Required parameters.** An export does not say which are required: all optional unless the spec sets `required`.
- **Authentication.** `Requires authentication = false` is open. Custom authentication stops the run (exit 4). `UserIdentifier` / `Password` parameters, the
  TLS requirement (Pega answers 403 over HTTP) and the access group are reported, not carried over (give the service identity Camunda authorizations).
- **Statefulness.** The facade is stateless; a Stateful package's `PegaRULES` cookie is not carried over. Pooling and SLA settings are notes.
- **History.** The result is read from the history: keep the engine history level at audit or full and `historyTimeToLive` (BPMN, default P30D) long enough.
- **Late work.** A call that got 504 leaves its instance running; if it completes later the effect happens without a caller. Make activities idempotent.
- **Dates and decimals.** Dates go to the engine as ISO-8601 text; decimals as Double.
- **Single response parameter.** Written as-is (a String unquoted); Pega's handling of a plain value is [unverified].

## Tests

- Offline: `python scripts/c7_24/test_service_rest_springboot_c7_24.py` (`--archive-smoke` also runs over any archive next to the repository; never required).
- Live on Camunda Run 7.24: `python scripts/c7_24/c7_24_springboot_service_test.py --c7run-dir "<Run folder>" --engine-port 8094 --app-port 18094`.

## Files

- `scripts/c7_24_service_rest_spec.py` - parser output to `service-rest-spec.json`. `scripts/c7_24_gen_springboot.py` - spec to project. `scripts/c7_24_service_rest_bpmn.py` - the BPMN per method.
- `scripts/c7_24_service_rest_tables.json` - lookup tables. `scripts/java_templates/` - the fixed Java parts. `scripts/java_runtime/`, `scripts/activity_java.py`, `scripts/activity_gen.py`,
  `scripts/activity_py.py`, `scripts/activity_steps.py`, `scripts/pega_runtime.py` - copy of the activity converter (isolated from the Camunda 8 skills).
- `references/pega-service-rest-model.md` - the rule's fields and how each is handled. `references/springboot-camunda724.md` - versions, engine REST calls, measured behaviour, alternatives.
