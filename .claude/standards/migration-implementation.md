# Camunda 8 Target Application Standard

Authoritative rules for the Camunda 8 application that Orkest-Migrate writes to `projects/<slug>/app/`, its job workers, configuration, resource deployment, and tests. Layout, stages, and tool contracts are defined in `docs/migration-architecture.md`; conversion rules (job types, element support, code semantics) are defined in `.claude/standards/migration.md`. This standard does not restate either. When this standard and `docs/migration-architecture.md` disagree, the architecture wins; fix this file.

Skills that implement this standard: `c8-worker-app` (scaffold), `c7-delegate-to-worker` (workers), `c7-api-to-camundaclient` (client code, config, dependencies), `c7-test-to-cpt` (tests). Operational skills (`start`, `migrate-status`, `fix-error`) run what this standard produces.

---

## 1. Stack (from the version table)

Versions are written in one place: the `migration` block of the target version's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (read by `.claude/skills/migrate-pipeline/scripts/c7c8/common.py` `app_stack`, by `.claude/skills/c8-worker-app/scripts/generate_app.py` and by `engine.js`). This standard never states one. The block holds `springBoot`, `java`, `starterVersion`, `processTestVersion`, `httpclient5`, `httpcore5`, `diagramConverter` and `c8ctl`. A value the row does not record (8.8 and 8.10 record only the converter) is taken from the default version's row, and the stage records an INFO finding that the client may be a minor behind the cluster. Every value carries `verified: false` until it is confirmed against docs.camunda.io (see the row's `evidence`).

| Component | Where the version comes from | Notes |
|---|---|---|
| Java | `java` | `<java.version>` of the pom |
| Spring Boot | `springBoot` | via `spring-boot-starter-parent` |
| `io.camunda:camunda-spring-boot-starter` | `starterVersion` | the Spring Boot 4 starter; replaces `spring-zeebe` / Spring Zeebe SDK |
| `io.camunda:camunda-process-test-spring` | `processTestVersion` | test scope; CPT in remote mode against the local Camunda 8 Run (no Docker) |
| c8ctl (`@camunda8/cli`) | `c8ctl` | local cluster, deploy, operate |
| Camunda 8 target | `--target` (8.8, 8.9 or 8.10; the engine records it as `engineVersion`) | `executionPlatformVersion` rule: docs/migration-architecture.md section 1 |
| Maven | wrapper (`./mvnw`, `mvnw.cmd`), Maven 3.9.x | section 9 |

Rules:

1. All artifacts above are on Maven Central. Do not add a Camunda repository and do not import a Camunda BOM. Declare the Camunda version once as `<camunda.version>` and use it on both Camunda artifacts (`generate_app.py` writes it from `starterVersion`).
2. Do not mix `camunda-spring-boot-starter` (Spring Boot 4) with `camunda-spring-boot-3-starter` (Spring Boot 3.5) on one classpath. Spring Boot 3.x is not a supported target of this tool.
3. Never downgrade Spring Boot to 3.x to "make it work"; a Spring Boot 3 pin is a known defect of older Orkest skills. The generic `spring-boot-testing` skill advises `@MockBean`, which does not exist in Spring Boot 4: a migrated app uses `@MockitoBean`.
4. `--target 8.8`: test migration is report-only (section 8.6) and every feature above 8.8 named in this file (business id, `@TestDeployment`, CPT conditional behavior) is unavailable. `--target 8.10`: the row records no application stack, so the default row's stack is used and an INFO finding records that the client is one minor behind the cluster.
5. **Dependency pin (verified at runtime on one sample)**: the Spring Boot version of the row manages an older httpclient5 / httpcore5 than the Camunda client needs (`NoSuchMethodError HttpAsyncClientBuilder.disableContentCompression()`). The pom MUST set the properties `httpclient5.version`, `httpcore5.version` and `httpcore5-h2.version` from `httpclient5` and `httpcore5` of the row.
6. Verified on Maven Central and compiled against the pack's stack: the annotations `io.camunda.client.annotation.{JobWorker, Variable, VariablesAsType, CustomHeaders, Deployment, JobKey, ProcessInstanceKey}`, `io.camunda.client.exception.{CamundaError, BpmnError, JobError}`, `io.camunda.client.event.CamundaPostDeploymentEvent`, and the CPT classes used in section 8. The legacy package `io.camunda.zeebe.spring.client.annotation.*` still ships but is deprecated; never use it.

---

## 2. Location and module layout

The application lives in `projects/<slug>/app/` (docs/migration-architecture.md section 3). It is a single Maven module.

```
<slug>/
  resources/                       converted models (single source of truth, see section 6)
  app/
    pom.xml
    mvnw, mvnw.cmd, .mvn/wrapper/maven-wrapper.properties
    src/main/java/<basePackage>/
      Application.java             @SpringBootApplication + @Deployment
      worker/                      one class per job type, or one dispatcher class per collapsed job type
      service/                     business logic ported from C7 (no Camunda types)
      client/                      code that calls CamundaClient (migrated RuntimeService/TaskService/... call sites)
      config/                      Spring configuration, only when needed
      web/                         controllers, only when the C7 app exposed HTTP endpoints
    src/main/resources/
      application.yaml
    src/test/java/<basePackage>/
      process/                     CPT process tests (one class per process)
      worker/                      plain JUnit 5 unit tests per worker
      decision/                    CPT decision tests (one class per DRD), when DMN exists
```

| Item | Rule |
|---|---|
| `<basePackage>` (migrated project) | Keep the C7 project's root package. Migrated classes keep their package unless they move into `worker/`, `client/`, or `service/` as above. |
| `<basePackage>` (generated, BPMN-only input) | the slug with every non-alphanumeric character removed, directly under `src/main/java` and `src/test/java` (no `org` or `com` folders); prefix `p` if it would start with a digit. Example: `invoice-approval` -> `invoiceapproval`. |
| groupId / artifactId | Migrated: keep the C7 groupId; artifactId `<slug>-app`. Generated: the base package above / `<slug>-app`. |
| Worker class name | `<JobTypeInPascalCase>Worker` (e.g. job type `chargeCard` -> `ChargeCardWorker`); dispatcher: `<JobTypeInPascalCase>DispatcherWorker`. |
| Never | Put `@JobWorker` on an existing C7 domain/service class. Create a thin `*Worker` adapter in `worker/` that delegates to the kept service bean. |
| Never | Edit `projects/<slug>/c7-source/` or the original C7 input (migration standard section 1). |

---

## 3. Job worker pattern

Every `zeebe:taskDefinition type`, `zeebe:executionListener type`, and `zeebe:taskListener type` in `projects/<slug>/resources/` has exactly one `@JobWorker` in `projects/<slug>/app/` (or is an OOTB connector type), and every `@JobWorker` matches a type in `resources/` (parity directions 5 and 6, docs/migration-architecture.md section 7).

### 3.1 Shape

```java
package <basePackage>.worker;

import io.camunda.client.annotation.JobWorker;
import io.camunda.client.annotation.Variable;
import io.camunda.client.exception.CamundaError;
import java.math.BigDecimal;
import java.time.Duration;
import java.util.Map;
import org.springframework.stereotype.Component;

/** Migrated from the Camunda 7 ChargeCardDelegate (camunda:class). */
@Component
public class ChargeCardWorker {

  private final PaymentService paymentService;

  public ChargeCardWorker(PaymentService paymentService) {
    this.paymentService = paymentService;
  }

  @JobWorker(type = "chargeCard")
  public Map<String, Object> chargeCard(
      @Variable(name = "invoiceId") String invoiceId,
      @Variable(name = "amount") BigDecimal amount,
      @Variable(name = "comment", optional = true) String comment) {
    final PaymentService.Result result;
    try {
      result = paymentService.charge(invoiceId, amount);          // idempotent on invoiceId
    } catch (PaymentService.GatewayUnavailableException e) {
      throw CamundaError.jobError("Payment gateway unavailable", Map.of(), null, Duration.ofSeconds(30), e);
    }
    if (result.declined()) {
      throw CamundaError.bpmnError("PAYMENT_DECLINED", "Card declined for " + invoiceId,
          Map.of("declineReason", result.reason()));
    }
    return Map.of("paymentRef", result.reference());
  }
}
```

| Rule | Detail |
|---|---|
| One `@Component` per job type | Or one dispatcher class per collapsed job type (migration standard section 3; `c7-delegate-to-worker/references/dispatcher-pattern.md`). Never register the same job type twice. |
| `type` is explicit and exact | `@JobWorker(type = "...")` equals the BPMN job type character for character (case-sensitive). Never rely on the method-name default. |
| Inputs | One `@Variable(name = "<exact process variable>")` parameter per input. Always set `name`; never rely on compiler parameter names. Use `optional = true` (nullable Java type) when the C7 code tolerated an absent variable: a non-optional `@Variable` or `job.getVariable("x")` fails the job when `x` is missing, while C7 `getVariable` returned `null`. |
| Grouped inputs | `@VariablesAsType SomeRecord vars` only when the C7 contract was that object. |
| Whole variable map | Keep an `ActivatedJob job` parameter, set `fetchAllVariables = true`, read `job.getVariablesAsMap()`. Never use `@Variable` for the whole map. An `ActivatedJob` parameter alone does not fetch variables implicitly: declare `fetchVariables = {...}` or `fetchAllVariables = true`. |
| Metadata | `@JobKey long`, `@ProcessInstanceKey long`, `@CustomHeaders Map<String,String>`, or `ActivatedJob` (`getKey()`, `getElementId()`, `getProcessInstanceKey()`, `getBpmnProcessId()`, `getRetries()`, `getCustomHeaders()`). |
| Outputs | Return `Map<String, Object>` (or `void` when nothing is produced). Keys are the exact C7 variable names. `Map.of` rejects `null`; use a `HashMap` when a value can be null. Default `autoComplete` is true; do not write `autoComplete = true`. |
| Manual completion | `autoComplete = false` plus `JobClient`/`ActivatedJob` parameters only when required (user task listener job results, asynchronous completion). Then every code path ends in exactly one complete, fail, or throw-error command. |
| Provenance | One-line Javadoc naming the C7 source (class, bean, expression, topic, or "BPMN-only stub"). |
| Business logic | Stays in `service/` classes without Camunda types. Workers translate variables in and out. |

### 3.2 Idempotency (mandatory)

Jobs are delivered at least once: activation timeouts, lost completions, and retries re-run a handler for the same job. Every worker must be safe to run twice:

- Use a deterministic idempotency key in the downstream system: the job key (`@JobKey`), or a business identifier already in the variables (order id, invoice id).
- Or check-before-write against the downstream system.
- Never store "already processed" flags in worker memory.
- A C7 delegate that relied on the engine transaction to roll back a database write is not idempotent by construction; the per-delegate transaction gate in `c7-delegate-to-worker` records it as a `transaction-boundary` TASK (migration standard section 6).

### 3.3 Errors, failures, retries

| Situation | Code | Engine behavior |
|---|---|---|
| Modelled business outcome (C7 `throw new BpmnError("CODE")`) | `throw CamundaError.bpmnError("CODE", "message")` or `bpmnError("CODE", "message", variablesMap)` | Error boundary / error end event with that static code; no retry. Unhandled code -> incident. |
| Transient failure (C7 `RuntimeException` + `failedJobRetryTimeCycle`) | `throw CamundaError.jobError("message", variables, retries, Duration backoff[, cause])` | Retries with back-off; incident at 0. |
| Give up now (C7 `createIncident`) | `throw CamundaError.jobError("message", variables, 0)` | Incident immediately. |
| Programming error | uncaught exception | Starter fails the job with `retries - 1` and no back-off. Do not use as control flow. |

Verified overload rules for `CamundaError.jobError` (checked on the 8.9 client of the pack's run): `jobError(String)`, `(String, Object vars)`, `(String, Object, Integer retries)`, `(String, Object, Integer, Duration)`, `(String, Object, Integer, Duration, Throwable)`, and `Function<Integer,Duration>` back-off variants. A `null` retries value means "remaining retries minus one". Never pass a bare `null` as the back-off argument: the `Duration` and `Function` overloads make the call ambiguous and it does not compile. Omit the argument (3-arg form) or pass a `Duration`.

`camunda:failedJobRetryTimeCycle="R3/PT30S"` becomes `retries="3"` on `zeebe:taskDefinition` (migration standard section 5.1) plus a `Duration.ofSeconds(30)` back-off in the worker's `jobError` call.

Execution listener jobs cannot throw BPMN errors (migration standard section 5.11); a listener worker uses `jobError` only.

---

## 4. Dependencies

| Case | Dependencies |
|---|---|
| Always | `camunda-spring-boot-starter` ${camunda.version}; test: `spring-boot-starter-test`, `camunda-process-test-spring` ${camunda.version} |
| Generated app (BPMN-only input) | also `spring-boot-starter-web` + `spring-boot-starter-actuator` (health endpoint for `/migrate-status` and `/start`) |
| Migrated app | keep the C7 project's footprint: web, JPA, messaging, etc. stay only if the C7 app used them. Never add `spring-boot-starter-web` to an app that exposed no HTTP endpoint. Remove C7 artifacts per `c7-api-to-camundaclient` (dependency table). |
| Mockito | comes with `spring-boot-starter-test`; use `@MockitoBean` (`org.springframework.test.context.bean.override.mockito.MockitoBean`). `@MockBean` does not exist in Spring Boot 4. |

Templates: `.claude/skills/c8-worker-app/references/pom-template.xml`.

---

## 5. Configuration (`application.yaml`)

The only connection keys Orkest-Migrate writes for a local, self-managed C8 Run (REST `http://localhost:8080`, gRPC `26500`, no authentication):

```yaml
server:
  port: 8090                          # C8 Run owns 8080

camunda:
  client:
    mode: self-managed
    auth:
      method: none
    grpc-address: http://localhost:26500
    rest-address: http://localhost:8080   # base address; the Orchestration Cluster API is under /v2
```

| Key | Use |
|---|---|
| `camunda.client.mode` | `self-managed` (kebab-case value) for C8 Run. `saas` for SaaS (then `camunda.client.cloud.*` and `camunda.client.auth.*` from the user; never committed). |
| `camunda.client.auth.method` | `none` for an unsecured C8 Run. Secured clusters: values provided by the user, credentials via environment variables only. |
| `camunda.client.grpc-address` / `camunda.client.rest-address` | Direct children of `camunda.client`. The `camunda.client.zeebe.grpc-address` / `camunda.client.zeebe.rest-address` spellings shown in some older skill references are legacy aliases that the official configuration-validation recipe flags as deprecated; do not write them. |
| `camunda.client.deployment.enabled` | `false` only in tests that deploy with `@TestDeployment` instead of the application `@Deployment`. |
| `camunda.client.worker.defaults.<property>` | Applies to every worker (e.g. `enabled`, `max-jobs-active`, `timeout`). Do not set `enabled: false` globally in the app. |
| `camunda.client.worker.override.<jobType>.<property>` | Per job type; wins over annotation and defaults. Tests use `camunda.client.worker.override.<jobType>.enabled=false` to replace one real worker with a CPT mock. |
| `camunda.process-test.*` | Test-only CPT settings (section 8). |

Sources: the code-conversion recipe `MigrateApplicationPropertiesRecipe` (writes `mode`, `grpc-address`, `rest-address`), the pattern catalog's starter fixtures (`auth.method=none`), the Data Migrator install guide (same three connection keys), and `camunda-job-workers/references/worker-sdk-spring.md` (worker defaults/override tree). Environment overrides follow Spring relaxed binding (`CAMUNDA_CLIENT_REST_ADDRESS`, ...). `camunda.bpm.*` keys never appear in the C8 app (mapping in `c7-api-to-camundaclient`).

Template: `.claude/skills/c8-worker-app/references/application-template.yaml`.

---

## 6. Deployment of `projects/<slug>/resources/*`

Decision: the application deploys the converted models itself at startup with the starter's `@Deployment` annotation, and `/start` also deploys the same directory with c8ctl before the app starts (so instances can be started and inspected without the app). Re-deploying byte-identical resources does not change the deployed definition, so the two paths are compatible.

1. **Single source of truth.** `projects/<slug>/resources/` is never copied into `src/main/resources`. The pom adds it as a Maven resource directory with `<targetPath>bpmn</targetPath>`, so `projects/<slug>/resources/x.bpmn` is on the classpath as `bpmn/x.bpmn` (template in `c8-worker-app`).
2. **Annotation.** `io.camunda.client.annotation.Deployment` (verified in the 8.9 `camunda-spring-boot-starter`; it is the import the pattern catalog prescribes for 8.9 with Spring Boot 4) on the `@SpringBootApplication` class:

   ```java
   import io.camunda.client.annotation.Deployment;

   @SpringBootApplication
   @Deployment(resources = {
       "classpath*:/bpmn/**/*.bpmn",
       "classpath*:/bpmn/**/*.dmn",
       "classpath*:/bpmn/**/*.form"
   })
   public class Application { ... }
   ```

3. **One array entry per resource type, and only for types that exist** in `projects/<slug>/resources/` (omit `*.dmn` when there is no DMN, `*.form` when there are no accepted forms). Never join two patterns with a comma inside one string: that entry resolves to nothing.
4. **Only deployable artifacts.** `projects/<slug>/resources/` contains converted BPMN, DMN, and accepted forms only (form linking rule: migration standard section 5.9). Never point `@Deployment` at `c7-source/`.
5. **No implicit auto-deployment.** Camunda 8 has no classpath auto-deployment; without `@Deployment` (or an explicit deploy) nothing is deployed. Any skill text claiming otherwise is wrong.
6. **Startup hooks.** Code that starts instances at startup listens to `@EventListener(CamundaPostDeploymentEvent.class)`, never `@PostConstruct` (deployment may not be finished).
7. **c8ctl path** (used by `/start`, runtime smoke, and when the app is not running): `c8ctl deploy projects/<slug>/resources --extensions=.bpmn,.dmn,.form --profile=local`. Restricting extensions prevents c8ctl's default directory scan (which also picks up `.json`, `.md`, `.yaml`, ...) from deploying stray files.

---

## 7. HTTP topology

- The app never serves or proxies the C7 `/engine-rest` API. C7 Engine REST callers move to `CamundaClient` or the Orchestration Cluster REST API (`/v2`), per `c7-api-to-camundaclient`.
- App and C8 Run share a host: the app uses `server.port: 8090` (management on the same port unless the C7 app separated it).
- Health: with actuator present, `GET http://localhost:8090/actuator/health` is the app health check used by `/migrate-status` and `/start`. Cluster health is `GET http://localhost:8080/v2/topology`.

---

## 8. Tests

### 8.1 Kinds and placement

| Kind | Location | Harness | Runs in |
|---|---|---|---|
| Worker unit test | `src/test/java/<basePackage>/worker/<Worker>Test.java` | plain JUnit 5 + Mockito; call the handler method directly | Stage 5 gate (`./mvnw test`) |
| Process test | `src/test/java/<basePackage>/process/<ProcessPascal>ProcessTest.java` | `@SpringBootTest` + `@CamundaSpringProcessTest` | Stage 6 gate |
| Decision test | `src/test/java/<basePackage>/decision/<Drd>DecisionTest.java` | same as process test; `newEvaluateDecisionCommand` + `assertThatDecision` | Stage 6 gate |

### 8.2 Worker unit tests

- Assert output map keys and values exactly (keys = BPMN contract).
- Business errors: `assertThatThrownBy(...).isInstanceOf(io.camunda.client.exception.BpmnError.class)` and check `getErrorCode()`.
- Transient failures: `isInstanceOf(io.camunda.client.exception.JobError.class)`.
- Absent optional inputs: call with `null` and assert the C7-equivalent behavior.
- No Spring context, no cluster.

### 8.3 Process tests (CPT 8.9)

Compilable reference: `.claude/skills/c7-test-to-cpt/references/cpt-test-template.md`. Rules:

- Inject `CamundaClient` and `CamundaProcessTestContext` with `@Autowired`.
- Deployment: by default the application `@Deployment` deploys `bpmn/**` into the CPT runtime. A test that needs a different set uses `@TestDeployment(resources = {"bpmn/x.bpmn", ...})` (classpath-relative, no `classpath:` prefix) together with `@SpringBootTest(properties = "camunda.client.deployment.enabled=false")`, and proves the deployment by starting the process or evaluating the decision.
- Assertions: `CamundaAssert.assertThat(instance)` (`isActive`, `isCompleted`, `hasActiveElements`, `hasCompletedElements`, `hasTerminatedElements`, `hasVariable`, `hasActiveIncidents`, `hasNoActiveIncidents`, `isWaitingForMessage`), `CamundaAssert.assertThatUserTask(UserTaskSelectors.byElementId(id, processInstanceKey))`, `CamundaAssert.assertThatDecision(DecisionSelectors.byResponse(response))`.
- Drive the process with `processTestContext.completeUserTask(...)`, `completeJob(...)`, `throwBpmnErrorFromJob(...)`, `increaseTime(Duration)`, `client.newCorrelateMessageCommand()`, `client.newBroadcastSignalCommand()`.
- Mocking a worker: `processTestContext.mockJobWorker("<jobType>")` plus `@SpringBootTest(properties = "camunda.client.worker.override.<jobType>.enabled=false")` so the real worker does not race the mock. Mocking a collaborator of a real worker: `@MockitoBean` on the service, real worker stays enabled.
- Use AssertJ through `org.assertj.core.api.Assertions.assertThat` qualified (or `Assertions.assertThat`) to avoid clashing with `CamundaAssert.assertThat`.
- Never `Thread.sleep`; CPT assertions wait (default 10 s, raise with `CamundaAssert.setAssertionTimeout` or `camunda.process-test.assertion.timeout`).

### 8.4 Coverage obligation

Every executable process has CPT tests that together cover every end event and every sequence flow listed in the bindings `testScenarios[]` (parity direction 9). CPT writes its coverage report to `target/coverage-report/`.

### 8.5 Runtime

CPT runs against the local Camunda 8 Run cluster in remote mode (`camunda.process-test.runtime-mode=remote` in `src/test/resources/application-cpt.yaml`, activated by surefire through the `cpt` profile in the pom). No container is started and Docker is never checked. Preflight: the cluster answers `/v2/topology`. It needs the management API on port 9600 and a controlled clock (`zeebe.clock.controlled: true`); CPT deletes data between tests, so never point it at a shared cluster. Details: `c7-test-to-cpt`.

### 8.6 Target 8.8

C7 tests are inventoried and reported, not migrated (docs/migration-architecture.md section 1). Worker unit tests are still written.

---

## 9. Build and Maven wrapper

- Every `projects/<slug>/app/` ships the Maven wrapper (`mvnw`, `mvnw.cmd`, `.mvn/wrapper/maven-wrapper.properties`). Generate it once with an installed Maven: `mvn -N org.apache.maven.plugins:maven-wrapper-plugin:3.3.4:wrapper -Dmaven=3.9.9` (run inside `projects/<slug>/app/`). If no Maven is installed, ask the user to install one or to approve downloading the Maven distribution from Maven Central; do not hand-write wrapper scripts.
- Commands (run in `projects/<slug>/app/`; on Windows use `.\mvnw.cmd`):

| Purpose | Command |
|---|---|
| Compile everything (Stage 5 gate) | `./mvnw -B test-compile` |
| Worker unit tests only | `./mvnw -B test -Dtest='*WorkerTest'` |
| Full suite incl. CPT (Stage 6 gate, local Camunda 8 Run) | `./mvnw -B test` |
| Run the app against local C8 Run | `./mvnw spring-boot:run` |

- The stage gates in docs/migration-architecture.md section 2 use these commands. A main-only compile never counts as a passing gate.
