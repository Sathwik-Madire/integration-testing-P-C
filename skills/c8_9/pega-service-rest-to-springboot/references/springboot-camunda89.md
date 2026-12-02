# Spring Boot + Camunda 8.9 design notes (verified on c8run 8.9.29)

## Contents
1. Versions and build
2. Client calls used
3. Measured engine behaviour
4. Security mapping
5. Alternatives and when to use them

## 1. Versions and build
- `io.camunda:camunda-spring-boot-starter:8.9.29` (Maven Central; same patch as the c8run used) depends on Spring Boot **4.0.9** / Spring Framework 7.
  Parent `org.springframework.boot:spring-boot-starter-parent:4.0.9`, web starter `spring-boot-starter-webmvc`, tests `spring-boot-starter-webmvc-test`
  (`@WebMvcTest` and `@AutoConfigureMockMvc` in `org.springframework.boot.webmvc.test.autoconfigure`, `@MockitoBean` in
  `org.springframework.test.context.bean.override.mockito`).
- Override `httpclient5.version` 5.6.5 and `httpcore5.version` 5.4.4: without it the app stops at start with
  `NoSuchMethodError`-style failure ("HttpAsyncClientBuilder.disableContentCompression() does not exist").
- Docs: the starter's configuration keys are `camunda.client.mode` (self-managed), `camunda.client.rest-address`, `camunda.client.grpc-address`,
  `camunda.client.auth.method` (none, basic, oidc). The docs say the Spring Zeebe SDK is removed in 8.10 (this project uses the Camunda client, not it).

## 2. Client calls used (read from `camunda-client-java-8.9.29.jar`, compiled and run)
```java
client.newCreateInstanceCommand().bpmnProcessId(id).latestVersion().variables(map)
      .withResult().fetchVariables(names).requestTimeout(Duration.ofSeconds(30)).send().join().getVariablesAsMap();
```
Worker: `@JobWorker(type = "...")` (`io.camunda.client.annotation`), parameter `@VariablesAsType Map<String,Object>`, a returned Map completes the job with those
variables. Deployment at start-up: `@Deployment(resources = "classpath*:bpmn/*.bpmn")`. Errors: `ClientHttpException.code()` (REST status), `ClientException`.
Variables are serialised as JSON without `java.time` support: send dates as ISO-8601 text.

## 3. Measured engine behaviour (REST `POST /v2/process-instances` with `awaitCompletion`, and the Java client)
| Case | Result |
|---|---|
| Worker completes the job | 200, the fetched variables, ~1 s |
| No worker for the job type | 504 `DEADLINE_EXCEEDED` after the request timeout |
| Worker fails the job with no retries (incident) | the same 504 after the timeout |
| Unknown process definition id | 404 `NOT_FOUND` |
The controller turns 504 into 504, 404 into 503 (the endpoint exists, the process is missing) and anything else into 500, with `{"error": ...}`.
Each request creates a process instance: keep the history retention of the cluster in mind for high-volume services.

## 4. Security mapping (from the service package)
| Package | Generated |
|---|---|
| Requires authentication = false | no authentication for `<base>/<package>/**` (as Pega) |
| Basic | HTTP Basic, user and password from `PEGA_BASIC_USER` / `PEGA_BASIC_PASSWORD` (BCrypt-encoded at start), CSRF off for the API |
| OAuth / JWT | OAuth 2.0 resource server, `spring.security.oauth2.resourceserver.jwt.issuer-uri` from `PEGA_JWT_ISSUER_URI` |
| anything else | generation stops (exit 4): ask which scheme the consumers can use |
Mixed schemes across packages in one app also stop (exit 4). Per-package open paths are kept when the others are secured.
The generated MockMvc tests switch filters off (`addFilters = false`); test security by hand or with Spring Security test support.

## 5. Alternatives and when to use them
- **No Spring Boot code:** the HTTP Webhook inbound connector on a start event (see `pega-service-to-camunda`) when the caller needs no synchronous
  response, no path/header mapping beyond what the connector offers, and no custom authentication.
- **Asynchronous:** if the Pega caller did not wait (`pyExecutionMode` other than sync), change the controller to start the instance without
  `withResult()`, answer 202 with the process instance key and add a status endpoint.
- **Many methods or services on one activity:** keep one process per method (the generator does); share worker code, not processes.
