# Spring Boot facade on Camunda 7.24: versions, engine calls, measured behaviour

## Versions

- Spring Boot 3.5.5 (the line Camunda 7.24 is built for), Java 17. No Camunda engine library: the app calls the engine REST API with the JDK HTTP client and Jackson.
- External task handlers (workers): `org.camunda.bpm.springboot:camunda-bpm-spring-boot-starter-external-task-client:7.24.0` (official starter; its poms build against Spring Boot 3.5.5 and require Java 17; the compatibility-matrix page lists only the NodeJS client) plus `jakarta.xml.bind:jakarta.xml.bind-api` and `org.glassfish.jaxb:jaxb-runtime`. The client fails at
  run time without the JAXB pair (same as the queue-processor skill). Camunda 7.24.3 moves Camunda Run to Spring Boot 4 [doc, summary]: pin `--camunda-version` and `--boot-version`.

## Engine REST calls used (all measured on Camunda Run 7.24.0)

| Purpose | Call |
|---|---|
| deploy the BPMN | `POST /deployment/create` multipart, `enable-duplicate-filtering`, `deploy-changed-only` |
| start | `POST /process-definition/key/{key}/start`, body `{"variables": {"n": {"value": 5, "type": "Long"}}}`; Json values are serialized JSON text with type `Json` (Spin) |
| wait | `GET /history/process-instance/{id}` (`state`), `GET /incident?processInstanceId={id}` |
| result | `GET /history/variable-instance?deserializeValues=false&processInstanceId={id}` |
| external task handlers | starter: `@ExternalTaskSubscription` `ExternalTaskHandler` beans; fetchAndLock / complete / handleFailure with retries and retryTimeout |
| authentication | optional HTTP Basic from `ENGINE_REST_USER` and `ENGINE_REST_PASSWORD` (no credentials in files; unset = no `Authorization` header) |

## Behaviour to know

- The engine never decrements external task retries; the handler calls `handleFailure(task, message, details, retries-1, retryTimeout)`. Latency of a task being picked up is the client's long poll
  (`camunda.bpm.client.async-response-timeout`, `PEGA_WORKER_LONG_POLL_MS`) plus its backoff (a `BackoffStrategy` bean, 50 ms .. 250 ms here).
  Default `PEGA_WORKER_LONG_POLL_MS` is 1000 ms. Why: the engine does not wake a pending long poll when a task is created or when a retry timer expires, so a task is
  seen only when the poll times out and the client fetches again; a synchronous caller waits on exactly that. A lower value cuts that wait but raises the engine's
  polling load (one fetchAndLock per timeout per worker); raise it for many workers or asynchronous-only use.
- A restart of an engine with an in-memory database loses the deployments: the facade deploys again on the next call (404 on start triggers a deploy and one retry) and
  the handlers reconnect by themselves.
- The result is read after the instance ended: history level must keep variables (audit or full) and `historyTimeToLive` must not be zero.
- Embedded alternative (`camunda-bpm-spring-boot-starter`, RuntimeService) needs a Spring Boot engine instead of Camunda Run; not generated.
- Start by message / correlate to a waiting instance: not generated for Service-REST (the service activity runs one process per call).
