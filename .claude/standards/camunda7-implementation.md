# Camunda 7 Implementation Standard

Authoritative backend, database, frontend and test conventions for `/build-camunda7-e2e` and `/build-pega-camunda7-e2e`. `.claude/standards/camunda-implementation.md` still governs the engine-neutral parts (service layer, REST API pattern and error handling, Flyway, JPA, React hooks and forms, React performance); this file replaces what is Camunda 8 specific.

## Versions

Camunda, starter, Spring Boot and Java versions: the row of `camunda7.versions` in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` whose `id` is the project's `engineVersion`. A fact the table does not show is verified in docs.camunda.org, never from memory. Declare `camunda-bom` in `dependencyManagement` and the starters `camunda-bpm-spring-boot-starter-rest` and `-webapp` (Cockpit, Tasklist, Admin). External-task workers add `camunda-bpm-spring-boot-starter-external-task-client`.

## Layout

The Java package is the slug without hyphens, directly under `src/main/java`, never under a `com` or organization segment. Sub-packages: `delegate/`, `worker/` (external-task handlers), `service/`, `domain/`, `web/` (controllers and DTOs), `repository/`. Resources: `src/main/resources/processes`, `dmn`, `forms`, `db/migration`. A plan shows the tree as `camunda-artifacts.md` says.

## Delegates and workers

- Integration options: delegate, external task, Camunda Connect, community mail; never a Camunda 8 connector (`camunda7-development`).

- A `JavaDelegate` is a `@Component("beanName")` whose name equals the `${beanName}` in the BPMN. It reads and writes variables by the names of the approved variable list, throws `BpmnError("CODE", "message")` for an outcome the model catches, and any other exception for a technical failure (the job retries per `failedJobRetryTimeCycle`).
- An external-task handler subscribes to the exact topic with a lock duration, completes with variables, calls `handleBpmnError` for a modelled error and `handleFailure` with a bounded retry count for a technical one.
- Business logic stays in `@Service` classes; delegates and handlers only map variables. A step that can be retried is idempotent.
- A process is started through the application's service, which creates the domain row first and then calls `startProcessInstanceByKey(key, businessKey, variables)`; never by hand when a delegate loads a row by a variable.

## Engine configuration

`camunda.bpm.history-level`, `admin-user` and `generic-properties.properties.historyTimeToLive` in `application.yaml`; the default profile is local only. Auto-deployment stays on. The embedded engine and a standalone Camunda Run are separate engines with separate databases: never deploy the app's BPMN to a bare Run (the beans live in the app). Stage 9 uses the app's embedded engine with its Cockpit and Tasklist, or a C7 Run a person installed and Studio names.

## Tests

| Layer | Rule |
|---|---|
| Process | JUnit 5 with `camunda-bpm-junit5` (`ProcessEngineExtension`) and `camunda-bpm-assert`, `@Deployment` of the real BPMN and DMN, in-memory H2, in the default `mvn test` (no excluded group). Delegates are mocked or the real beans run; user, external and message steps are driven by the test; `execute(job())` fires timers and async jobs |
| Scenario | One `testScenarios[]` entry per test as in `camunda-implementation.md`, section "Process tests and test scenarios"; the scenario id and R-ids are in the display name |
| Delegates, services | Plain JUnit 5, mock only system boundaries |
| Controllers | `@WebMvcTest` and `ProblemDetail` assertions |
| Repositories | Testcontainers PostgreSQL when the project uses PostgreSQL; an H2 choice (with Flyway) is a decision recorded in the database design |

Coverage is measured (`camunda-process-test-coverage`, or the executed scenario list: every end event, flow and gateway branch) and the number reported is the measured one. Never write a results file by hand.

## Security

`.claude/standards/security-preflight.md` applies with these changes: FEEL is replaced by JUEL; no script task unless the plan decides it; no `camunda:class` from a variable; `/engine-rest` is not exposed beyond localhost without the plan's decision; the Camunda admin password of a non-local profile comes from the environment; the JW rows are read as delegate and worker rules.
