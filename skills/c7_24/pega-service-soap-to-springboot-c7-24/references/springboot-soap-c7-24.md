# Spring Boot + Spring Web Services + Camunda 7.24 REST: design notes (verified live on Camunda Run 7.24.0)

## Contents
1. Versions and build
2. Design
3. Measured behaviour
4. Alternatives

## 1. Versions and build
- Spring Boot 3.5.5 (Camunda 7.24 is built for Spring Boot 3.5 / Java 17); `spring-boot-starter-web-services` brings Spring Web Services 4.1.x. No Camunda engine library: the app talks to `/engine-rest`.
- `org.camunda.bpm.springboot:camunda-bpm-spring-boot-starter-external-task-client:7.24.0` (official Camunda 7.24 starter, Java 17) runs the converted activities as external task handlers (workers); the client needs `jakarta.xml.bind-api` and `org.glassfish.jaxb:jaxb-runtime` at run time.
- Compatibility (verified): the starter 7.24.0-7.24.2 is built for Spring Boot 3.5.x (Camunda's Spring Boot version-compatibility table; its parent pom imports `spring-boot-dependencies` via `${version.spring-boot}`, enforcer requires Java 17+). Boot 3.5.5 with `spring-boot-starter-web-services` (Spring WS 4.1.x) matches. From 7.24.17 Boot 3.5 is no longer supported (4.0.x/4.1.x): moving there needs the Boot 4 line of Spring WS and a new `--boot-version`.
- Surefire gets `-Dnet.bytebuddy.experimental=true` so Mockito works on the newest JDKs.

## 2. Design
- `WebServiceConfig`: `@EnableWs`, `MessageDispatcherServlet` at `/prweb/PRSOAPServlet/*`, `transformWsdlLocations`, one `SimpleWsdl11Definition` per package and service class.
- `<Operation>Endpoint`: DOM `Element` payloads, `SoapSupport.value` converts a parameter (bad value: `MappingFaultException`, Client fault), `ProcessInvoker.invoke` runs the process.
- `EngineProcessInvoker` (JDK HttpClient + Jackson): start with typed variables, poll `/history/process-instance/{id}` and `/incident?processInstanceId=`, read `/history/variable-instance`,
  cancel on timeout, deploy `bpmn/*.bpmn` through `/deployment/create` at start-up and on a 404. **Each file of the multipart deployment needs its own part name** (one file per name is kept).
- `SoapWorkers` (`@Configuration`): one `@Bean @ExternalTaskSubscription("pega.activity.<Activity>") ExternalTaskHandler` per activity; the handler is made by `ActivityTaskRunner.handler(this::run<Activity>)`
  (variables in, result variables out, `complete`). A throwing handler (activity not migrated, step not converted, failing step) calls `externalTaskService.handleFailure(task, message, details, retries - 1, retryTimeout)`:
  the engine never decrements the retries of an external task, the handler does (first fetch: `retries` is null, so `pega.worker.max-attempts`, default 1, applies); at 0 retries the engine raises an incident and the facade answers a Server fault.
- Settings are the official `camunda.bpm.client.*` properties (`base-url`, `worker-id`, `lock-duration`, `max-tasks`, `async-response-timeout`). `pega.worker.long-poll-ms` (default 1000) feeds `async-response-timeout`: with the client's default long poll (10 s) the first call after start-up timed out in a live run. Why 1000 and not longer: the engine does not wake a pending long poll when an external task is created or when a retry timeout expires; the poll returns only when its timeout ends. A synchronous SOAP caller therefore waits, on top of the work itself, up to one long-poll period for the worker to pick the task up. 1 s bounds that added latency at a modest cost of one empty request per second per worker.
  `WorkerConfig` adds what has no property: a short `ExponentialBackoffStrategy` bean and, for `ENGINE_REST_USER` / `ENGINE_REST_PASSWORD` (no credentials in files; unset = no Authorization header), a `BasicAuthProvider` request interceptor (both are picked up by the starter).

## 3. Measured behaviour (live: Camunda Run 7.24.0, h2 in-memory, synthetic rules)
| Case | Result |
|---|---|
| WSDL | served, SOAP address follows the request URL |
| No / bad credentials | HTTP 401, no process started |
| Typed request + SOAP header + activity parameter | 200, response wrapper and response header built from the history variables |
| Malformed envelope | HTTP 400 from Spring Web Services, no process started |
| Non-numeric value for a Long | HTTP 500 Client fault, no process started |
| When fault condition | HTTP 500 Server fault, the rule's constant text |
| One-way | HTTP 202, empty body |
| Activity not migrated (stub throws) | Server fault in well under a second, one incident (failedExternalTask) on the engine |
| Activity slower than the timeout | Server fault after the timeout, instance `EXTERNALLY_TERMINATED` |
| Engine down | Server fault at once ("not reachable"), no hang |
| Engine restarted (in-memory DB) | next calls redeploy the BPMN, workers re-subscribe, calls succeed |
| Unknown first Body element | HTTP 404 |
Decimals come back as doubles (`19.90` -> `19.9`).

## 4. Alternatives
- An embedded engine (`camunda-bpm-spring-boot-starter`) is one deployable but cannot use Camunda Run; the REST facade works with Run, a shared engine and Tomcat/WildFly.
- A message start plus `POST /message` with `resultEnabled` is an option when the process should be correlated rather than started by key.
- WS-Security: add Spring WS `Wss4jSecurityInterceptor` with the profile the user gives; the Username-token semantics of Pega's profile are [unverified] in the help read.
