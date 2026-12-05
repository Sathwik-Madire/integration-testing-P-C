# Camunda 7 backend: Spring Boot host, REST API and test-first loop

Read at Stage 3 (plan) and Stage 4 (build). It replaces the Camunda 8 scaffold, API and testing skills for Camunda 7: nothing here uses `io.camunda`, `camunda.client`, `@JobWorker`, Zeebe or Camunda 8 Run. The host skeleton, pom and run commands are in [spring-boot-setup.md](spring-boot-setup.md); versions and layout are in `.claude/standards/camunda7-implementation.md`.

## Connect and mail dependencies

The Spring Boot starter declares `camunda-engine-plugin-connect` only as an optional dependency and ships no connector library. A step bound as Camunda Connect needs BOTH `org.camunda.connect:camunda-connect-connectors-all` and `org.camunda.bpm:camunda-engine-plugin-connect` in the app's `pom.xml` (Camunda Run preconfigures them, the app does not). The community mail connector needs `org.camunda.bpm.extension:camunda-bpm-mail-core`. `graph_check.py` check [3] fails a bound step whose dependency is missing.

## REST API for a separate UI

Controller -> service -> engine service (`RuntimeService`, `TaskService`, `FormService`), never the engine from the controller. DTOs for every request and response (no engine entities over the wire), Bean Validation on input, one `@RestControllerAdvice` returning `ProblemDetail` (400 validation, 404 unknown task or instance, 409 already completed, 502 engine or downstream failure). A user task is completed with `taskService.complete(id, variables)` after the domain row is saved; the process starts through the application's service as the standard says. CORS for another origin: [cors.md](cors.md).

## Test-first loop

Per layer pick the seam, write a failing test, run it to see it fail for the right reason, make the smallest change, refactor:

| Layer | Seam |
|---|---|
| Delegate or handler | plain JUnit 5, mock the system boundary, assert variables and `BpmnError` codes |
| Process | `ProcessEngineExtension` with `@Deployment` of the real BPMN, drive user, external and message steps, `execute(job())` for timers |
| Controller | `@WebMvcTest`, assert `ProblemDetail` bodies |
| Repository | Testcontainers PostgreSQL, or H2 with Flyway when the database design decided it |

The backend plan names the seams and an ordered test list per delegate and endpoint. Run `mvn test` and fix until green; never write a results file by hand.
