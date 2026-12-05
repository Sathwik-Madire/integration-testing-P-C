---
name: spring-boot-testing
license: Proprietary
compatibility: Requires Maven, the JDK of the project's version row and, for Testcontainers, a running container runtime.
description: Spring test mechanics for Camunda 8 backends (WebMvcTest, DataJpaTest with Testcontainers, worker unit tests, MockitoBean). Use when writing or fixing backend tests, or after a Spring Boot upgrade breaks one. Not for the test-first loop (use tdd) or process tests (use camunda-process-test).
metadata:
  adapted-from: HoangNguyen0403/agent-skills-standard (MIT); the Orkest-AI section below is local and wins on any conflict
---

# Spring Boot Testing

`tdd` decides what to test and in what order (red, green, refactor, mock only system boundaries). This skill decides how to write each test in Spring. BPMN paths and DMN decisions are tested with `camunda-process-test`, never in a Spring slice.

## Steps

1. Pick the test type for the layer from the table below.
2. Write it with the examples in [references/implementation.md](references/implementation.md) (worker unit test, `@WebMvcTest`) or [references/testing-template.md](references/testing-template.md) (Testcontainers base class, `@DataJpaTest`).
3. Run `mvn -q test` in `projects/<slug>/backend`, fix the failure, run it again until it passes. Coverage is diagnostic: check the risk-weighted critical paths instead of padding to a percentage.

## Rules (the review checklist)

- `[BE-TEST-01]` Use `@ParameterizedTest` (`@CsvSource`, `@MethodSource`) for equivalent inputs and boundary permutations; distinct scenarios stay separate methods.
- `[BE-TEST-02]` No string-matching mocks of raw SQL. Test pure domain calculations directly, or verify repositories against Testcontainers PostgreSQL. No H2.
- `[BE-TEST-03]` No shallow assertions: never only `assertThat(result).isNotNull()`; assert domain fields, status codes and invariants, with AssertJ.
- `[BE-TEST-04]` No pass-through mocks: a test of a repository or service handler asserts its contract and error mapping.
- `[BE-TEST-05]` A bug fix starts with a test that reproduces the defect and fails before the fix.
- Avoid `@MockBean` / `@MockitoBean` in a shared base class: every distinct set of mocks builds a new application context.
- No real network calls: stub external HTTP with WireMock. No `System.out`.

## Orkest-AI integration

The stack comes from `.claude/standards/camunda-implementation.md` and the project's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`; take the Spring Boot major from the row's `springBoot` field, never from this skill. The database is PostgreSQL with Flyway; use `@ServiceConnection` Testcontainers with the PostgreSQL image tag the project's database design names, not a tag copied from an example.

- **Spring Boot 3**: `@MockBean` (`@MockitoBean` needs Boot 3.4 or later); `MockMvcTester` needs 3.4 or later.
- **Spring Boot 4** ([migration guide](https://github.com/spring-projects/spring-boot/wiki/Spring-Boot-4.0-Migration-Guide)): `@MockBean` and `@SpyBean` are removed; use `@MockitoBean` and `@MockitoSpyBean` on test-class fields, not in `@Configuration` classes. `@SpringBootTest` no longer provides MockMvc: add `@AutoConfigureMockMvc`. Test starters are `spring-boot-starter-<technology>-test`; the `@WebMvcTest` and `@DataJpaTest` packages moved, so check the Spring Boot 4 reference documentation before writing imports.

| Layer (per the approved backend plan) | Test type | Notes |
|---|---|---|
| `@JobWorker` class | Plain JUnit 5 + Mockito | Call the handler method directly with typed `@Variable` arguments; mock the `@Service`. Assert the returned output-variable keys against the approved BPMN and `workerBindings[]`, the BPMN-error code for business errors, `RuntimeException` for technical failures, and run it twice with the same input (a job can be retried). No Zeebe client or cluster. |
| `@Service` | Plain JUnit 5 | No Spring context (services do not use Zeebe types). Mock only system boundaries: repositories, external HTTP via WireMock. |
| `@RestController` | `@WebMvcTest` | Assert status, the RFC 9457 `ProblemDetail` body, `@Valid` rejection and pagination. The controller's collaborator is the slice seam, so mocking it with `@MockBean`/`@MockitoBean` is correct here. Paths are unversioned (`/api/tasks`, `/api/process/start`). |
| JPA repository, Flyway migration | `@DataJpaTest` + Testcontainers PostgreSQL | Migrations apply cleanly on an empty database (`flyway_<appname>_schema_history`). Only when `has.persistence=true`. |
| BPMN path, DMN decision | `camunda-process-test` | Out of scope here (Stage 8). |

Name test classes after the production class (`<Class>Test`, `<Class>IT` with Testcontainers). Variable names, task types, process ids and DMN ids in tests must equal the approved BPMN/DMN identifiers; never invent literals.

## References

- [Examples](references/implementation.md): worker unit test and `@WebMvcTest` slice for the generated API
- [Testcontainers template](references/testing-template.md): shared PostgreSQL base class and a `@DataJpaTest`
