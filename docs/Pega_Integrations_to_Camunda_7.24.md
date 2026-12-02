# Pega Integrations (Connectors and Services) to Camunda 7.24

Written for: the migration team that must reproduce Pega outbound connectors and inbound services on a Camunda 7.24 engine and prove the behaviour is the same. This is a design for approval: nothing in sections 10-11 is built until you approve it.

Status of the evidence. Every statement is tagged:
- **[doc]** read in a Camunda 7.24 manual page, the engine's OpenAPI description (`camunda-engine-rest-openapi` 7.24.0) or a Pega page (links in section 12).
- **[rule]** decoded from a Pega RAP by `parser_integration.py` (stored properties of the rule).
- **[impl]** implemented and tested in this repository.
- **[verify]** not found in a source I could read, only in a summary of a long page, or sources disagree. Measure it before relying on it.

About "the same behaviour": a conversion can be exact for what the rule states (endpoint, method, headers, timeout, retry, mail fields, URI template, methods, package authentication, access group). It cannot be exact for what the Pega platform does implicitly (token caching in the authentication profile, requestor pooling, the exact transaction around an activity, how an uncaught error becomes an HTTP status). Section 8 lists each such property, what Camunda does instead, and the test that shows the difference is harmless. Anything not in that list is a defect.

Every Camunda 7 page carries a banner that Camunda 7 is reaching end of life **[doc]**. 7.24 is the last minor; the design below targets it and uses only what the 7.24 manual and source document.

---

## 0. Status and final scope (supersedes the proposals below where they differ)

Decided by the user after the first draft of this document:
- **Connectors: one-to-one only.** Only connectors that exist for Camunda 7.24 are used: `http-connector` (REST, HTTP, GenAI over HTTP), `soap-http-connector` (SOAP) and the community `mail-send` (e-mail). Every other Pega connector type (SQL, Kafka, MCP, JMS, MQ, File, Java, ...) is listed under `not_mapped` in `c7-connector-mapping.json`; no worker or BPMN task is made up (`--include-placeholders` adds empty external tasks). The Camunda marketplace has no Camunda 7 connector listings.
- **Services: REST, SOAP and e-mail only.** JMS, MQ and File listeners from section 5.4 are out of scope for now.
- **The HSBC archive is a reference only.** Nothing is hard-coded from it and no test needs it; fixtures are synthetic and built from documented Pega fields; lookup facts live in JSON tables tagged `[doc]` or `[unverified]`.
- **Pega documentation caveat.** docs.pega.com is a JavaScript app that the fetcher cannot read. The Pega facts come from Pega's legacy help (versions 7.2 to 8.2) in `docs/research/Pega_Service_Rules_REST_SOAP_Email.md`; current Infinity forms may differ.
- **Camunda 7.24 only.** All C7 skills are labelled and checked against 7.24.

Built and tested (offline tests pass; live tests on Camunda Run 7.24.0 reported PASS by the implementing agents):
- `pega-service-rest-to-springboot-c7-24`, `pega-service-soap-to-springboot-c7-24`, `pega-service-email-to-springboot-c7-24`, routed by `pega-service-to-camunda-c7-24`.
- `scripts/c7_24/c7_24_connector_test.py`: live test of the connector output (http-connector, soap-http-connector, mail-send, GenAI over HTTP). Findings: stock Run 7.24.0 ships neither the Connect connectors nor the mail extension, and its Groovy 4.0.22 fails on Java 25; the test adds the jars and Groovy 4.0.33 to a copy of Run.
- **Java code in the generated apps = external task handlers ("workers"), not Java delegates.** Camunda 7.24 supports both: a `JavaDelegate` runs inside the engine (class on the engine classpath, not documented for Camunda Run), an external task handler runs in a separate app and polls the engine REST API. The four generated apps (queue processor, REST, SOAP, e-mail) use the official starter `camunda-bpm-spring-boot-starter-external-task-client:7.24.0` with `@ExternalTaskSubscription` and `ExternalTaskHandler`, settings under `camunda.bpm.client.*`, Spring Boot 3.5.5, Java 17.
- Access authorizations and job scheduler skills re-verified against the 7.24 manual and a live engine.

## 1. What is implemented today for integrations on Camunda 7.24

Audit of the repository as it is now (after the folder restructure: scripts live inside each skill, shared tests in `scripts/c7_24/`).

| Area | Camunda 7.24 status | Camunda 8.9 status (for comparison) |
|---|---|---|
| Parser: connectors, e-mail accounts, correspondence, notifications, services, service packages, listeners, authentication profiles | `parser_integration.py` [impl] (shared by both versions) | same |
| Outbound REST / HTTP | `c7_24_map_rest.py` [impl]: Connect `http-connector`, Groovy for URL, headers, payload, `request-config`; one_to_one (REST), partial (HTTP) | `map_connectors.py` + connector index/match [impl] |
| Outbound SOAP | `c7_24_map_soap.py` [impl]: `soap-http-connector`, envelope copied by hand | `connector_map_soap.py` [impl] |
| Outbound e-mail, correspondence, notification | `c7_24_map_email.py` [impl]: `mail-send` (community extension camunda-platform-7-mail) + generated `mail-config.properties`; notification = partial | `connector_map_email.py`, `notify_c8_9_*` (digest, preferences) [impl] |
| Outbound GenAI | `c7_24_map_genai.py` [impl]: `http-connector` to Azure OpenAI / OpenAI, other providers external task | `connector_map_genai.py` [impl] |
| Outbound SQL, Kafka, MCP, JMS, MQ, File, Java, others | `c7_24_map_worker.py` [impl]: an **external task** `pega.<kind>.<name>` with the Pega settings as inputs. **No worker code is generated** | SQL schema generator, Kafka producer connector [impl] |
| BPMN validation on a real engine | `scripts/c7_24/validate_bpmn_camunda7.py` + `camunda7/C7RuntimeValidator.java` [impl]: embedded 7.24, both Connect packagings, HTTP and SMTP stubs | `validate_bpmn_camunda.py`, `c8run_runtime_test.py` [impl] |
| Tests after the restructure | **Broken, not only for integrations.** `scripts/c7_24/test_c7_24_map_connectors.py`, `coverage_c7_24_map_connectors.py`, `test_queueproc_c7_24.py`, `c7_24_queueproc_test.py`, `scripts/c8_9/test_queueproc_c8_9.py` (and the other `scripts/c8_9/` tests that import modules) and `scripts/smoke_test.py` fail at import or at the path `tools/parser_integration.py`, because the code moved from `tools/` into the skills' `scripts/` folders and the tests still look in `tools/`. The mappers themselves still run (checked: `c7_24_map_connectors.py` on the HSBC archive maps 9 items, 7 one_to_one, 2 partial) | same breakage on the C8 side |
| Inbound services (Service-REST, SOAP, Email, File, JMS, MQ) | **No converter.** `service_to_bpmn.py` prints a strategy and an API call example per hand-written spec. It does not read the parser output and generates no code [impl, design text only] | `service_to_bpmn.py` plus three code generators: `gen_springboot.py` (REST), `gen_springboot_soap.py`, `gen_springboot_email.py`; live tests `c8run_springboot_*_test.py` [impl] |
| Listeners (e-mail, file, JMS, MQ) | none | e-mail listener to Spring Boot poller [impl] |
| Service package (authentication, access group) | text only; hand-over to the authorization skill | handled in the Spring Boot generators |
| Activity logic (what the service activity does) | converted code exists only inside the C7 queue-processor skill (`activity_java.py`, `ActivityWorkers`) [impl]; not available to services | `pega-activity-to-code` [impl] |
| Live end-to-end test on Camunda Run 7.24 | queue processors only (`c7_24_queueproc_test.py`) [impl]; **none for connectors or services** | c8run tests for connectors, services, notifications |
| Skills | `pega-connector-to-camunda-c7-24` (mapper + hand-written fallback), `pega-service-to-camunda-c7-24` (design text, `Camunda 7.21` in its metadata) | five more skills |

So on 7.24 outbound integration is largely done, with two weak points (no worker code for the "external task" fallbacks; no live test on a real engine run through Camunda Run), and inbound integration is a design note only.

Things in the current C7 skills that this research found out of date or unverified:
1. `pega-service-to-camunda-c7-24` and `pega-job-scheduler-to-camunda-c7-24` say "Camunda 7.21" in their text/metadata.
2. The connector mapper emits `failedJobRetryTimeCycle` `R3/PT30S` and relies on it. The 7.24 migration page describes a flag `legacyJobRetryBehaviorEnabled` that can make the engine ignore the model's cycle, and its default is stated ambiguously **[verify]**; the job executor page also says "intervals are at least 5 minutes" while its own example is `R3/PT5S` **[verify]**. **Measured (step 1, `scripts/c7_24/c7_24_retry_probe.py` on Camunda Run 7.24.0): the model's cycle is honoured. `R3/PT5S` gave 3 attempts in total, 5.1 s and 5.0 s apart; `R3/PT30S` gave 30.2 s and 35.0 s; the list `PT4S,PT8S` gave 5.1 s and 10.1 s; with no cycle there are 3 immediate attempts; every case ends in a `failedJob` incident. So there is no 5-minute minimum and `R3` means 3 attempts including the first [impl]. A gap can exceed the setting by a few seconds (job executor acquisition), never fall short.**
3. The Connect HTTP client changed to Apache HttpClient 5 in 7.24 (timeouts are `Timeout` objects, six options removed) [doc, impl]. Already handled by the mapper.

---

## 2. How integrations work in Pega (every way)

### 2.1 Outbound (Pega calls another system)

| Pega artifact | What it is | Notes |
|---|---|---|
| `Rule-Connect-REST` | endpoint URL (often a Global Resource Setting), methods, headers, request/response data transforms, authentication profile, timeouts | [doc] Pega integration-connectors page; fields decoded [rule] |
| `Rule-Connect-HTTP` | raw HTTP request, no JSON mapping | [doc] |
| `Rule-Connect-SOAP` | WSDL-driven operation, SOAP envelope, WS-Security | [doc] |
| `Rule-Connect-SQL` | SQL in the rule's Open / Browse / Save / Delete tabs, run through the `RDB-` method | [doc, rule]; `Connect-SQL` has no `Connect-` method |
| `Rule-Connect-JMS`, `-MQ`, `-File`, `-Java`, `-EJB`, `-dotNet`, `-CMIS`, `-SAP`, `-SAPJCo`, `-JCA`, `-Cassandra`, `-HBase` | the 17 connector types the Pega integration page lists [doc] | |
| E-mail: `Data-EmailAccount`, correspondence (`Rule-Obj-Corr`), `SendEmailNotification` and similar standard activities | send an e-mail from an account; correspondence holds subject/body with JSP tags | [doc, rule] |
| Notification (`Rule-Notification`) | channels (e-mail, push, gadget), recipients, per-recipient preference and digest | [doc, rule] |
| Kafka: `Data-Admin-Kafka` + Kafka data set rule per topic | produce/consume; there is no "Connect-Kafka" rule | [doc] |
| `Rule-Connect-GenerativeAI`, Connect MCP | prompt, model parameters, response structure | [doc, rule] |
| Authentication profile (`Data-Admin-Security-AuthenticationProfile`) | basic, NTLM, OAuth 2.0 (token stored in `pr_data_token`), JWT, API key, AWS | [doc]; OAuth token state lives in the platform |
| Where a connector is called from | an activity step (`Connect-REST` method with a connector name), a data page source, an integrator shape in a flow, a data transform via data page | [doc] |

### 2.2 Inbound (another system calls Pega)

| Pega artifact | What it is | Notes |
|---|---|---|
| `Rule-Service-REST` | URL `/PRRestService/<package>/<class>/<URI template>` (and `/prweb/api/...` for API versions), one service activity per method (GET, POST, PUT, PATCH, DELETE), request/response data transforms, response condition | [doc, rule]: parser decodes type, package, class, URI, declared methods, which methods have an activity, execution mode |
| `Rule-Service-SOAP` | WSDL generated from the rule; one method per operation | [doc] |
| `Rule-Service-HTTP` | raw HTTP, activity parses the request | [doc] |
| `Rule-Service-Email` + `Data-Admin-Connect-EmailListener` | listener polls a mailbox folder and calls the service, whose activity creates or routes work | [doc, rule]: parser decodes folder, account, service method, threads, max messages, max processing time, startup, blocked |
| `Rule-Service-File` + file listener | character files from a directory, one call per file | [doc] |
| `Rule-Service-JMS` / `-MQ` + JMS / MQ listener | message from a queue; JMS MDB listeners removed in 8.7, MQ works only in web-app deployments | [doc] |
| `Rule-Service-Java`, `-EJB`, `-Custom`, `-dotNet`, `-COM` (deprecated) | code-based inbound | [doc] / [verify] |
| Service package (`Data-Admin-ServicePackage`) | authentication (basic, OAuth 2.0, custom), "requires authentication", access group, processing mode (stateless / pooled), pool sizes | [doc, rule] |
| Kafka consumer (data set + real-time data flow) | inbound stream | [doc] |

An inbound service is almost always "start or advance a case": the service activity creates a work object, finds one, or updates it, then the response data transform builds the answer.

---

## 3. What "the same behaviour" means: the contract to reproduce

### 3.1 Outbound call (connector)
1. Same request: URL, method, headers, query/path values, body, content type.
2. Same authentication (the token is obtained the same way, secrets not in the model).
3. Same timeout (connect and response).
4. Same success test: which status codes are success, what a 4xx / 5xx / timeout means.
5. Same response mapping: status, headers, body fields land in the same process data.
6. Failure goes where Pega sent it: retry, error path, or stop (incident).
7. Retry count and delay as configured on the call, not more.
8. The call is made once per attempt, with no duplicate when the step is retried **unless the target is idempotent** (section 8.3).
9. Mail: same account, from, recipients, subject, body, attachments.
10. Secrets and endpoints come from environment configuration, not the BPMN.

### 3.2 Inbound call (service)
1. Same URL, methods and content types, so existing consumers do not change.
2. Same authentication (package) and the same identity (access group) running the work.
3. Same effect: a case/instance is created, or an existing one advanced, from the same input fields.
4. Same response: status code, body shape, and what the caller learns (case id, status, data).
5. Same sync / async behaviour: the caller waits for the activity result, or gets an acknowledgement.
6. Errors map to the same status codes and body as the service rule's response conditions.
7. A message is not lost when the engine is down or the call fails (listeners: durable until accepted).
8. A message is not processed twice (duplicates, redelivery).
9. Listener controls: enabled/blocked flag, threads, max messages, max processing time.
10. Mapping/validation of the payload happens before anything is started.

---

## 4. Camunda 7.24 outbound: every way to call an external system

All facts below are about 7.24 unless marked.

### 4.1 Connect connectors in a service task: `camunda:connector` [doc, impl]
- Ids: `http-connector` (REST/HTTP) and `soap-http-connector` (SOAP; extends the HTTP connector). Parameters in `camunda:inputOutput`: `method`, `url`, `headers`, `payload`; `soap-http-connector` also `soapAction`, `contentType`. Response: `statusCode`, `headers`, `response`. Maven: `org.camunda.connect:camunda-connect-core`, `camunda-connect-http-client`, `camunda-connect-soap-http-client`, `camunda-connect-connectors-all` (single jar, dependencies relocated); engine plugin `org.camunda.bpm:camunda-engine-plugin-connect` (`ConnectProcessEnginePlugin`), preinstalled in the distributions.
- From 7.24 Connect uses **Apache HttpClient 5.x**. Custom code uses `org.apache.hc.client5.*`. Removed options: `decompression-enabled`, `local-address`, `normalize-uri`, `relative-redirects-allowed`, `socket-timeout`, `stale-connection-check-enabled`. `connection-timeout`, `connection-request-timeout`, `response-timeout` are `Timeout` objects (a plain number fails with a `ClassCastException`). New: `connection-keep-alive`, `hard-cancellation-enabled`, `redirects-enabled` **[verify: migration page read as a summary; the mapper already follows the source]**.
- **4xx/5xx do not fail by default**; `throw-http-error=TRUE` makes 400-599 throw [doc].
- Runs in the engine's transaction, in the thread of the caller or the job executor: a slow endpoint holds an engine thread and a database transaction. Use `camunda:asyncBefore` so the call runs in a job [doc: async continuations are transaction boundaries run by the job executor].
- Credentials: Camunda 7 has no secret store. Values come from environment variables read by the Groovy that builds the headers [impl]. The Spin/Groovy dependency is needed for the script parts; Camunda Run has it [doc].
- Fits: simple REST and SOAP calls with no loop or complex mapping.

### 4.2 External task + worker: `camunda:type="external"` + `camunda:topic` [doc, impl for queues]
- The engine creates an external task; a worker long-polls `POST /external-task/fetchAndLock` (`workerId`, `maxTasks`, `usePriority`, `asyncResponseTimeout`, `topics` with `lockDuration` and `variables`), then `POST /external-task/{id}/complete` (204), `/failure` (`errorMessage`, `errorDetails`, `retries`, `retryTimeout`), `/bpmnError` (`errorCode`), `/extendLock` [doc: OpenAPI].
- **The engine never decrements retries**; the worker sends `task.getRetries() - 1`. At 0 an incident `failedExternalTask` is created and the task is not fetchable until `setRetries` [doc]. `errorMessage` is limited to 666 characters [doc, summary]. Locks are timestamp-based; after expiry another worker may take the task, so a worker may run twice [doc + inference].
- Clients: Java `camunda-external-task-client` (7.24.0), Spring Boot starter `org.camunda.bpm.springboot:camunda-bpm-spring-boot-starter-external-task-client` with `@ExternalTaskSubscription` and `camunda.bpm.client.*` (`base-url`, `lock-duration` default 20000, `max-tasks` default 10, `async-response-timeout`, `basic-auth.*`, backoff default 500 ms ×2 up to 60 s), Node.js client, or plain REST [doc]. The queue-processor skill already uses the Java client and a Python REST worker [impl].
- Fits: everything with no Connect connector (SQL, Kafka, JMS, MQ, files, Java), long calls, calls needing retries with backoff, workers in another language or network zone.

### 4.3 In-process Java: `camunda:class`, `camunda:delegateExpression`, `camunda:expression` [doc]
- `JavaDelegate.execute(DelegateExecution)` (a new instance per execution), a Spring bean via `${bean}` or `${bean.method()}` with `camunda:resultVariable`, `camunda:field` injection. `BpmnError` from a delegate is caught by an error boundary event [doc].
- Needs the code on the engine's classpath: an embedded (Spring Boot) engine or a process application; **not possible on a remote Camunda Run engine** without dropping a jar into `userlib` [doc: Run layout]. Failure is a transaction rollback to the last wait state; with `asyncBefore` it becomes a job with retries [doc].
- Fits: Spring Boot embedded engine projects where the team wants one deployable.

### 4.4 Script task and listeners [doc]
- Script task, execution listeners (`start`/`end`/`take`) and task listeners can run Groovy/JavaScript (JSR-223) and call HTTP. Host access is on by default for GraalVM JS and there is no sandbox section. Use only for tiny glue, not integrations.

### 4.5 E-mail: community `camunda-platform-7-mail` [impl; **verify** version support]
- `mail-send` connector, one SMTP configuration per engine (`MAIL_CONFIG`), `mail-config.properties` generated [impl]. The camunda-community-hub is not supported by Camunda [doc]. 7.24 compatibility of the extension was **not** verifiable from the pages read; the repository's mapper and validator run it against 7.24 [impl].

### 4.6 Other community routes [verify]
Apache Camel (`camunda-bpm-camel`), Kafka, JMS/RabbitMQ extensions: none is described in the 7.24 manual **[doc]**. They may exist in the camunda-community-hub for older versions; I could not confirm 7.24 support, so the design does not depend on them. Kafka, JMS, MQ, SFTP go through external task workers (4.2).

### 4.7 Callback after the call: receive task / message catch event [doc]
- A receive task or intermediate message catch event waits (a wait state, committed); `POST /message` (or `runtimeService.createMessageCorrelation`) resumes it. Correlation is by message name, business key, correlation keys; exactly one match is required unless `all=true` [doc]. Used when the called system answers later (async APIs, webhooks).

### 4.8 Reliability facts the design rests on [doc]
| Fact | Consequence |
|---|---|
| A transition from wait state to wait state is one transaction; an exception rolls it back | a connector call inside a rolled-back transaction is **not undone**: it can repeat |
| `camunda:asyncBefore` / `asyncAfter` create transaction boundaries run by the job executor | put every outbound call behind `asyncBefore`; failure becomes a job with retries and an incident |
| Job retries: `camunda:failedJobRetryTimeCycle` (`R5/PT5M`, or a comma list `PT10M,PT17M,PT20M`); default 2 retries (3 attempts) **[verify: summary]** | the mapper's `R3/PT30S` must be measured |
| Incidents: `failedJob`, `failedExternalTask`; neither can be resolved with `resolveIncident` | requeue = set retries |
| Job executor: off by default for an embedded engine (`jobExecutorActivate`), on for a shared engine; `maxWait` 60 s | timers and async jobs can start late by up to a minute |
| BPMN error = business outcome; technical failure = incident | a Pega "connector failed, take the fail branch" maps to an error boundary event; a Pega "stop with error" maps to an incident |
| No exactly-once, no built-in idempotency for outbound calls or starts [doc: not described; inference] | idempotency is built in (section 8.3) |

---

## 5. Camunda 7.24 inbound: every way to start or advance a process

### 5.1 Engine REST API [doc: OpenAPI 7.24.0, 305 paths]
| Operation | Path | Body fields | Responses |
|---|---|---|---|
| Start latest version | `POST /process-definition/key/{key}/start` (tenant: `/key/{key}/tenant-id/{id}/start`) | `businessKey`, `variables`, `startInstructions`, `skipCustomListeners`, `skipIoMappings`, `withVariablesInReturn` | 200, 400, 500 |
| Start by message (also correlates to a waiting instance) | `POST /message` | `messageName`, `businessKey`, `tenantId`, `processInstanceId`, `correlationKeys`, `processVariables`, `all`, `resultEnabled`, `variablesInResultEnabled` | 200 (result), 204, 400 |
| Signal (broadcast) | `POST /signal` | `name`, `executionId`, `variables`, `tenantId` | 204, 400, 403, 500 |
| Conditional start | `POST /condition` | `variables`, `businessKey`, `processDefinitionId`, `tenantId` | 200, 400, 403 |
| Submit start form | `POST /process-definition/key/{key}/submit-form` | `variables`, `businessKey` | 200, 400, 404, 500 |
- Variables are typed objects `{"value": ..., "type": ...}`; `Json` needs Spin on the engine [impl: tested live on Camunda Run 7.24].
- Authentication: HTTP Basic through `ProcessEngineAuthenticationFilter` + `HttpBasicAuthenticationProvider`, **off by default**, no encryption without TLS; `GET /engine` is the only unauthenticated call. Camunda Run: `camunda.bpm.run.auth.enabled`, CORS `camunda.bpm.run.cors.*` [doc; some summary]. Authorization is a separate switch (`authorizationEnabled`, false by default); starting needs `CREATE_INSTANCE` on the process definition and `CREATE` on process instances [doc, summary].
- Error body `{"type","message","code"}`; 403 `AuthorizationException`; undocumented errors become 500 [doc].
- The REST API is generic: no business URLs, no custom responses, no payload mapping. It is the engine's API, not a Pega-compatible endpoint.

### 5.2 Spring Boot facade calling the engine (RuntimeService or REST) [doc for the starters, impl on C8]
- A Spring `@RestController` keeps the Pega URL (`/PRRestService/<package>/<class>/<uri>`), maps the request, starts an instance (`runtimeService.startProcessInstanceByKey` / `createMessageCorrelation`), waits or acknowledges, and builds the response. This is the Camunda 7 equivalent of the Camunda 8 `pega-service-rest-to-springboot` skill.
- Embedded engine: `org.camunda.bpm.springboot:camunda-bpm-spring-boot-starter` (Java 17; the supported scenario is an executable jar with embedded Tomcat and one embedded engine) [doc]. Remote engine: the same controller calls `/engine-rest` (starter `...-rest` is the engine's own API).
- Synchronous answer: the call returns when the engine reaches the next wait state in the caller's thread; with `asyncBefore` on the start event it returns at once and the rest runs in a job [doc]. A service whose caller reads the result needs a result from the process: wait for completion (poll the history, or a message back) or return an acknowledgement and a status endpoint.
- Start by message needs a **message start event with a name unique across all deployed definitions** [doc, impl].

### 5.3 Message correlation to an instance that waits [doc]
Receive task or message catch event + `POST /message` by business key or correlation key. A Pega service that "updates an existing case" maps here. One match required, otherwise 400 [doc: exactly one entity, summary].

### 5.4 Polling listeners (mail, file, JMS/MQ) [design; no Camunda 7 inbound connector exists]
Camunda 7 has no inbound connectors [doc: only Connect, outbound]. A listener is a small Spring Boot app (Spring Integration or plain Jakarta Mail / `WatchService` / JMS) that receives the item, acknowledges **after** the engine accepted it (`POST /message` 200), and starts the process. Same pattern as the generated Kafka consumer of the queue-processor skill [impl]. Mapped by Pega listener fields: folder, polling, threads, max messages per run, blocked flag.

### 5.5 Kafka inbound [impl]
The Spring Boot Kafka consumer generated for queue processors (explicit group id, manual ack after the engine accepted the item, dead-letter topic, duplicate window, engine-down retry) is reusable for a Pega Kafka data set; it is already live-tested on Camunda Run 7.24 [impl].

### 5.6 Signal and conditional events [doc]
`POST /signal` is a broadcast with no correlation and no consumption: use it only where Pega broadcast. Conditional events fire on variable changes; they can lose a trigger when combined with async continuations [doc].

### 5.7 Platform and deployment choices [doc]
| Choice | Notes |
|---|---|
| Camunda Run 7.24 (`start.bat --rest`) | REST, webapps, H2 (testing only), `configuration/resources` auto-deploys BPMN, `userlib` for jars; Spring Boot 4 from 7.24.3 |
| Spring Boot embedded engine | one deployable; delegates in process; starter needs Java 17 |
| Shared engine (Tomcat/WildFly) + process application | `processes.xml`, delegates inside the app |
| Remote engine + external task workers | the design this repository uses for queues and connectors |

---

## 6. Field-by-field mapping

### 6.1 Outbound connectors (existing, kept) [impl]
| Pega | Camunda 7.24 |
|---|---|
| Connect-REST endpoint, resource path, query/path params | `url` (Groovy builds, URL-encodes) |
| method | `method` |
| headers, content type | `headers` |
| request data transform / body | `payload` (Groovy/JSON) |
| authentication profile | headers from environment variables (Groovy); OAuth token fetch is not done by the engine |
| connection / read timeout | `request-config` `connection-timeout`, `response-timeout` as `Timeout` |
| success statuses | `throw-http-error=TRUE` + error boundary event |
| response data transform | `outputParameter` script (JSON via Spin) |
| retries | `asyncBefore` + `failedJobRetryTimeCycle` |
| Connect-SOAP operation/WSDL | `soap-http-connector` `url`, `soapAction`, `payload` envelope |
| e-mail account, correspondence, notification | `mail-send` + `mail-config.properties`; recipients/body that the archive lacks go to `unresolved` |
| Connect-SQL, Kafka, JMS, MQ, File, Java, GenAI other providers | external task (4.2); worker code **missing today** |

### 6.2 Inbound services (proposed)
| Pega | Camunda 7.24 |
|---|---|
| Service package name + class + URI template | Spring `@RequestMapping` path `/PRRestService/<package>/<class>/<uri>` (and `/prweb/api/...` when the rule uses it) |
| REST methods that have a service activity | one handler per method; methods declared but without activity answer 405 |
| service activity | the process's first tasks (external task worker or Java delegate) via `activity_java.py` |
| request data transform | request DTO + mapping into process variables |
| response data transform / response condition | response DTO + status mapping |
| execution mode (sync) | wait for the process result; (async) acknowledgement + status endpoint |
| package authentication (Basic / OAuth 2.0) | Spring Security (basic, OAuth2 resource server); engine REST secured separately |
| access group | service identity with Camunda authorizations (hand-off to the authorization skill) |
| processing mode stateless / pooled, pool sizes | not needed (stateless controller); recorded as a note |
| Email listener (folder, account, threads, max messages, max time, startup, blocked) | mailbox poller app: same folder and account, `blocked` = disabled, threads, batch limit; acknowledge after `POST /message` |
| File listener | directory watcher; move the file after the engine accepted it |
| JMS / MQ listener | JMS listener container; acknowledge after the engine accepted it |
| Service-SOAP operations | SOAP endpoint (Spring WS) per operation calling the same start logic |

---

## 7. Conversion recipe for each Pega way

| Pega | Default Camunda 7.24 design | Alternative | State |
|---|---|---|---|
| Connect-REST | 4.1 `http-connector`, `asyncBefore`, retry cycle | 4.2 worker when the mapping is complex | [impl] |
| Connect-HTTP | 4.1 `http-connector` (partial) | worker | [impl] |
| Connect-SOAP | 4.1 `soap-http-connector` | worker | [impl] |
| E-mail / notification | 4.5 `mail-send` | worker with Jakarta Mail (several accounts) | [impl] |
| Connect-SQL | 4.2 worker with JDBC; schema from the RAP's `*_schema.jar` | JavaDelegate | mapper [impl], worker + schema **to build** |
| Kafka produce | 4.2 worker with Kafka client | JavaDelegate | mapper [impl], worker **to build** |
| JMS / MQ / File / Java / EJB | 4.2 worker (client library you supply) | JavaDelegate | mapper [impl], worker **to build** |
| GenAI | 4.1 `http-connector` to the provider (partial) | worker with the SDK | [impl] |
| Service-REST | 5.2 Spring Boot facade + start/message | engine REST behind a gateway rewrite | **to build** |
| Service-SOAP | 5.2 Spring WS facade | none | **to build** |
| Service-Email + listener | 5.4 mailbox poller + `POST /message` | Camel (community, unverified) | **to build** |
| Service-File + listener | 5.4 directory watcher | external scheduler | **to build** |
| Service-JMS / MQ + listener | 5.4 JMS listener | n/a | **to build** (low priority) |
| Service-Java / custom | REST facade | n/a | design only |
| Service package | Spring Security + authorization hand-off | gateway | design only |
| Kafka data set (consume) | 5.5 consumer (queue-processor skill) | n/a | [impl] |

---

## 8. Things Pega does implicitly (where "the same" needs a decision)

| # | Pega does | Camunda 7.24 does | Decision / test |
|---|---|---|---|
| 8.1 | Authentication profile caches OAuth tokens in `pr_data_token`, refreshes them | nothing; the connector or worker fetches tokens itself | worker/Groovy gets a token per call or caches; test expiry and refresh |
| 8.2 | The activity commit boundary decides when a created work object is visible | one engine transaction per wait-state transition | start with `asyncBefore`; decide what the facade returns before commit |
| 8.3 | A retried connector step may call twice | an outbound call is not undone by a rollback or a retry [doc] | prefer idempotent targets; send an idempotency key (business key + step); the generated worker checks before calling when the target supports it |
| 8.4 | Service response condition / error handling maps to HTTP statuses | REST API returns its own 400/403/404/500 | the facade maps engine exceptions to the rule's statuses; test every response condition |
| 8.5 | Requestor pooling, stateless vs stateful service | no equivalent | stateless facade; record the setting |
| 8.6 | Access group sets rulesets, privileges and context of the run | Camunda authorizations per user/group/tenant | service identity; test one allowed and one forbidden call |
| 8.7 | Listeners do not lose messages while the node is busy | poller must acknowledge only after acceptance | design 5.4; test "engine down" like the queue test |
| 8.8 | Endpoint URL as Global Resource Setting | environment variable | `unresolved` until the value is supplied |
| 8.9 | Secrets in authentication profiles | no secret store in Camunda 7; REST Basic only over TLS [doc] | environment / vault reference; never in the BPMN |
| 8.10 | JSP in correspondence | not supported | exact translation for a whitelisted subset only [impl on C8]; the rest is reported |
| 8.11 | Interrupt/timeout of a running connector | an external task lock expires and another worker may run it again | lock duration > call timeout; idempotency (8.3) |
| 8.12 | Pega service URL layout | engine REST has none | compatibility path in the facade or a gateway rewrite |
| 8.13 | Job executor timing | timers/async jobs can start up to `maxWait` (60 s) late | lower `camunda.bpm.job-execution.max-wait` for latency-sensitive paths |
| 8.14 | Retry delay per connector | the job retry cycle is honoured on Run 7.24.0 (measured, section 1): N attempts in total, delay at least the interval, a few seconds more under load [impl] | keep `failedJobRetryTimeCycle`; Pega's growing delay (initial x factor) needs a comma list (`PT1M,PT2M,PT4M`) or a worker |

---

## 9. Verification (what proves the contract)

Offline: a table-driven test per contract point 3.1 and 3.2 on the generated artifacts (BPMN XML, controller source, poller config), like `test_c7_24_map_connectors.py` and `test_queueproc_c7_24.py` [impl; both need the path repair of section 10 step 0].
Live on Camunda Run 7.24 (`start.bat --rest`, port 8091), the way `c7_24_queueproc_test.py` works [impl]:
- Connectors: deploy `connectors-c7.bpmn`, stub HTTP/SOAP server and SMTP stub; cases: 200, 4xx, 5xx, timeout, slow; retry timing with `failedJobRetryTimeCycle`; incident when retries are exhausted; requeue; the error boundary path; a duplicate-call check against an idempotent stub; workers for SQL (SQLite from the RAP schema), Kafka, file.
- Services: generated Spring Boot facade started against Camunda Run; consumer payloads including malformed input and auth failure; every response condition; sync and async; start by message and correlate to a waiting instance; mailbox poller against a GreenMail-style test server (messages arriving while the engine is down are processed after it returns, each once); file poller; engine-down.
- Retry-cycle behaviour: measured (section 1).
Parity run against Pega: replay the same 20 calls (including 3 failing and 2 duplicates) on both systems and compare outcome per call.

---

## 10. What would be built (recommended order), same folder structure

Every skill keeps the layout `skills/c7_24/<skill>/{SKILL.md, evals/, references/, scripts/}`; deterministic converters live in the skill's `scripts/` with a `c7_24_` prefix; tests and live harnesses in `scripts/c7_24/`; documentation in `docs/`.

0. **Repair what the restructure broke** (C7 tests first; the C8 tests and `smoke_test.py` need the same one-line path fix, confirm you want those touched): point the tests at the skills' `scripts/` folders; add the C7 ones to `smoke_test.py`; fix "7.21" labels. *Verify:* all offline suites and the validator pass.
1. **Measure the retry facts on Camunda Run 7.24** (`R3/PT30S`, `PT5S`, `legacyJobRetryBehaviorEnabled`) with a small live script; update the mapper and the skill text with the result.
2. **Workers for the external-task fallbacks** in `pega-connector-to-camunda-c7-24`: `c7_24_map_worker.py` also writes a Spring Boot external-task worker project per kind (SQL with the RAP schema, Kafka producer, file, JMS/MQ stub with a client you supply), reusing the queue-processor worker's retry logic. *Verify:* live test per kind.
3. **Live connector test** `scripts/c7_24/c7_24_connector_test.py` (Camunda Run + HTTP/SOAP/SMTP stubs): the cases of section 9.
4. **Services, deterministic**: new `pega-service-rest-to-springboot-c7-24` (`c7_24_service_rest_spec.py` + `gen_springboot_c7.py`: facade with the Pega URLs, start/message, sync or async, security), then `pega-service-soap-to-springboot-c7-24` and `pega-service-email-to-springboot-c7-24` (mailbox poller). Same input (the parser output) as the Camunda 8 versions, separate code.
5. **Activity code for services**: `pega-activity-to-code-c7-24` (copy of the activity converter inside the C7 skill folder, to keep versions isolated) so the service activity runs as an external task worker or delegate.
6. **Rewrite `pega-service-to-camunda-c7-24`** to read the parser output and call the generators; update the shared planner to emit both.
7. **Live tests for services** on Camunda Run 7.24, then update README, `tools/README.md` and this document.

---

## 11. Decisions I need from you before building

1. **Service facade runtime**: Spring Boot app that calls the engine's **REST API** (works with Camunda Run, like this repository's queue consumer; recommended) or one that **embeds** the engine and uses RuntimeService (one deployable, needs a Spring Boot engine, not Camunda Run)?
2. **Outbound default for REST/SOAP**: keep Connect connectors (current mapper) or generate external-task workers by default (retries and idempotency under our control, no engine-side HTTP threads)?
3. **Scope of listeners**: e-mail and file first, JMS/MQ later (recommended), or all together?
4. **Community extensions** (mail, Camel): keep `mail-send` (community, 7.24 support not verified by the manual) or generate a worker with Jakarta Mail instead?
5. **Activity code**: copy `activity-to-code` into a C7-isolated skill (recommended, matches the isolation rule) or reference the C8 copy?

---

## 12. Sources
- Camunda 7.24 service task: https://docs.camunda.org/manual/7.24/reference/bpmn20/tasks/service-task/ ; send, receive, business-rule, script tasks under `.../reference/bpmn20/tasks/`
- Delegation code: https://docs.camunda.org/manual/7.24/user-guide/process-engine/delegation-code/
- External tasks: https://docs.camunda.org/manual/7.24/user-guide/process-engine/external-tasks/ ; client https://docs.camunda.org/manual/7.24/user-guide/ext-client/ and `.../ext-client/spring-boot-starter/`
- Connectors: https://docs.camunda.org/manual/7.24/user-guide/process-engine/connectors/ ; https://docs.camunda.org/manual/7.24/reference/connect/ ; `.../reference/connect/http-connector/` ; `.../reference/connect/soap-connector/`
- Migration 7.23 to 7.24 (HTTP client 5): https://docs.camunda.org/manual/7.24/update/minor/723-to-724/ (read as a summary)
- REST overview and authentication: https://docs.camunda.org/manual/7.24/reference/rest/overview/ , `.../overview/authentication/` ; OpenAPI: https://docs.camunda.org/manual/7.24/reference/rest/openapi/ and the jar `org.camunda.bpm:camunda-engine-rest-openapi:7.24.0` (`openapi.json`, read directly)
- Message, signal, conditional, error, escalation events: `.../reference/bpmn20/events/`
- Transactions and job executor: `.../user-guide/process-engine/transactions-in-processes/` , `.../the-job-executor/` ; incidents `.../incidents/`
- Authorization and identity: `.../user-guide/process-engine/authorization-service/` , `.../identity-service/`
- History, variables, versioning, deployments: `.../user-guide/process-engine/history/` , `.../variables/` , `.../process-versioning/` , `.../deployments/`
- Spring Boot integration: https://docs.camunda.org/manual/7.24/user-guide/spring-boot-integration/ ; Camunda Run: https://docs.camunda.org/manual/7.24/user-guide/camunda-bpm-run/ ; scripting and data formats: `.../process-engine/scripting/` , `.../user-guide/data-formats/`
- Pega: integration connectors, service packages, Service-REST (docs.pega.com / docs-previous.pega.com data-management-and-integration/87), listener pages (as in `pega-connector-types.md` and `pega-service-types.md`)
- Not readable by the fetcher (returned the manual index): the REST pages for start, message, signal, start form, embedded and CORS, and `message-correlation`; their facts come from the OpenAPI description instead. No page for secret management exists. GitHub `camunda-bpm-platform/tree/7.24` and `camunda-bpm-platform-extensions` returned 404.

## 13. Open items to close before claiming equivalence
1. ~~Retry behaviour on Camunda Run 7.24~~ closed by measurement (section 1). Still open: whether the result is the same on a shared engine (Tomcat/WildFly) or with `legacyJobRetryBehaviorEnabled` set explicitly.
2. Whether `camunda-platform-7-mail` and Camel extensions are supported on 7.24 (not in the manual; the repository tests the mail one on 7.24).
3. Exact Pega request/response condition semantics of Service-REST per version (read the rule form or an exported rule; the parser keeps methods and activity but not the response conditions).
4. Pega listener behaviour details for your version (e-mail polling interval, max processing time, what happens to a message whose service fails).
5. Whether the process engine REST API must also be exposed to old consumers (it has no Pega URLs and is open by default).
6. Camunda 7.24.3: Camunda Run moves to Spring Boot 4 and the external-task-client-spring module to Spring Framework 7 [doc, summary]; pin the patch version used for the generated projects.
