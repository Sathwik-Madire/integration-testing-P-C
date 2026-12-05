---
name: tdd
license: Proprietary
description: "Drives Camunda 8 job workers, Spring Boot endpoints and React code test-first: failing test, smallest change, refactor. Use when building or fixing a feature test-first, or asked how to test a worker, controller, hook or form payload. Not for Spring test mechanics (spring-boot-testing)."
argument-hint: "[feature, bug, or test seam to drive]"
---

# Test-Driven Development for Camunda 8

$ARGUMENTS

`tdd` decides what to test and in what order. How to write the Spring tests (slice annotations, Testcontainers, assertion rules, Spring Boot 3 vs 4 mocking) is `spring-boot-testing`; process-level scenarios are `camunda-process-test`. Where they differ from a generic TDD habit, they win.

## Seams: where a test lives

| Layer | Seam | Test | Fake |
|---|---|---|---|
| Job worker | The `@JobWorker` handler method | Plain unit test: call the handler with typed arguments (`@Variable` parameters); no cluster | The service or client behind it |
| Service logic | Public service methods | Plain unit test | Only system boundaries (database, HTTP, clock) |
| REST boundary | Controller endpoints | `@WebMvcTest` slice | The service and the Camunda client facade |
| Process | A start-to-end path through the BPMN | `camunda-process-test` scenario | Connector tasks and the systems behind workers |
| Frontend | Hooks and form payloads | Vitest + Testing Library | The backend REST API |

## Loop

Copy this checklist per slice (one job type or one endpoint or one hook at a time):

```
- [ ] 1 Name the behaviour and trace it to a BPMN element ID or requirement ID of the approved plan
- [ ] 2 Write one failing test for it at the seam above
- [ ] 3 Run it; confirm it fails for the expected reason
- [ ] 4 Implement the smallest change
- [ ] 5 Run it again; confirm green
- [ ] 6 Add the next case (failure, retry, BPMN error), repeat 2 to 5
- [ ] 7 Refactor with the tests green; run the whole suite
```

Run commands:

- Backend one class: `mvn -q test -Dtest=<ClassName>` in `projects/<slug>/backend`; the whole suite `mvn -q test`.
- Frontend: `npm test` in `projects/<slug>/frontend` (the `test` script runs `vitest run`). If the project has none yet, add it once with `npm install --save-dev vitest @testing-library/react @testing-library/jest-dom jsdom`, set `"test": "vitest run"` and the jsdom environment in `vite.config.ts`.

Step 3 is a real check. A test that fails with a compile error, a missing bean or a wrong import has not shown the behaviour missing: fix the test until it fails on the assertion. A test that passes at once proves nothing: make it fail by breaking the code, or rewrite it.

## Rules

1. Test before code, always: the failing test comes first, including for bug fixes (a test that reproduces the bug).
2. Expectations come from the approved plan and BPMN. Never invent a variable name, task type or outcome; if the plan does not say, record an open question.
3. A job can be retried: every worker test also calls the handler twice with the same input and expects the same outcome.
4. Assert the outcome that matters (output-variable map, BPMN error code, status and body, rendered payload) with independent literal expected values, never values computed the way the code computes them.
5. Test through the public seam of the table; do not reach into private methods or the database to verify.

## Further reading

- [references/mocking.md](references/mocking.md): read when deciding what to fake in a worker, service, controller or hook test.
- [references/tests.md](references/tests.md): read when judging whether a test is good or reviewing one that is brittle.
