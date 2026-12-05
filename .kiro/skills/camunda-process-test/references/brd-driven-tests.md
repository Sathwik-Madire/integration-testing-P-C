# BRD-driven process tests

Rules for a process test suite that proves the requirements, not just that the engine runs. They apply to both formats (`.test.json` and Java) and to every Camunda version.

## What a real test is

- It runs the **approved BPMN and DMN files as they are**, deployed to a cluster (embedded, managed or the local Camunda 8 Run in remote mode, see `setup.md`). A copy with a renamed process id or a rewritten task type is not the approved process.
- It is part of the **default `mvn test`**. No `excludedGroups`, no profile and no tag may remove it from that run; a green build must mean the process ran.
- It asserts something about the process: elements completed or not activated, the end event reached, the variables that decide a gateway or are a decision's output, the calls made to the system behind a worker. A test that never touches the BPMN or a decision table does not belong here (that is a unit test).
- It never polls with `Thread.sleep` and never builds its own client to read results. CPT assertions wait for the engine by themselves.

## Workers and connectors

| Task | In the test |
|---|---|
| Application job worker (`@JobWorker`) | The real bean runs. Mock only what lies behind it (a port, an HTTP adapter) to force a failure or a slow answer |
| Connector task (email, REST, ...) | `mockJobWorker("<job type>").thenComplete(...)` in Java, `MOCK_JOB_WORKER` in `.test.json`; assert on the mock's activated jobs |
| Worker that must fail then succeed | Mock the dependency behind the real worker, set the retry back-off to zero in the test profile, assert the number of attempts |

A connector runtime that is also connected to the cluster competes for the same jobs. Before a run that mocks connector job types, stop the connector runtime (c8run: stop the `connectors` process) or use a cluster without one, and start it again afterwards for runtime verification.

## Trace every test to the BRD

Each test carries a scenario id and the step node ids (R-ids) it proves. The scenario entry in `<slug>-design-bindings.json` gives `purpose` (the BRD rule in its own words), `requirementIds`, `kind`, `assertions` (plain sentences) and `decisionIds`. Get the requirement text with `graph_query.py ... steps`; never re-read the BRD. Every R-id and every decision must be proved by at least one scenario, or Stage 8 fails.

| `kind` | Use for |
|---|---|
| `happy-path` | The main route to the usual end event |
| `gateway-branch` | One outgoing branch of an exclusive gateway the happy path does not take |
| `dmn-rule` | Every rule of one decision table |
| `error-boundary` | A boundary error, timer or message path |
| `negative` | Invalid input that must be rejected or returned |

Name the test `<who/what> - <outcome>` (`@DisplayName`, the JSON `name`, the parameterized `name`). Avoid `test1`, `happy`, `gateway A`.

## Decision tables

Test each decision table on its own: evaluate the decision (`EVALUATE_DECISION`, or `client.newEvaluateDecisionCommand()`), then assert it (`ASSERT_DECISION`, or `assertThatDecision(response)`) with `hasOutput(...)` **and** `hasMatchedRules(n)`, one row per rule including the default or fallback rule. One parameterized test per table is one scenario. The process tests then need only the rows that drive a gateway.

## Measured coverage, compared with declared

1. `mvn test` writes the CPT coverage report (`target/coverage-report/<suite>/report.json`; per run: `completedElements`, `takenSequenceFlows`). A run is named after the test method, so a scenario's runs give its coverage.
2. A recorder (a JUnit extension, registered before `@CamundaSpringProcessTest` so the report already exists) writes `<slug>-test-results.json` with a `run` header (`runner: camunda-process-test`, `executedAt`, `resources`: SHA-256 of each BPMN) and per scenario `{status, durationMs, requirementIds, assertions, elementsVisited, flowsTaken}`. `assertions` are the sentences each test records after the assertion that proves them passed.
3. `coveredBpmnElementIds`, `coveredSequenceFlowIds`, `assertions` and `requirementIds` in the bindings are copied from that file, never guessed. `graph_check.py` check 8 errors when the file was not written by an executed run, is stale for the BPMN, or when a declared element, flow or assertion was not measured or the tag differs.
4. Every end event, sequence flow and exclusive gateway branch must be declared by some scenario. Remove a scenario whose removal loses no element, flow, requirement or decision (leave-one-out).

## Report

Print the Surefire counts, the measured coverage (completed elements plus taken flows over the model's `totalElementCount`), the scenario list with status and requirement ids, any requirement without a scenario, and any BRD rule that is not tested with the reason (for example a retry rule that only the connector runtime can show).
