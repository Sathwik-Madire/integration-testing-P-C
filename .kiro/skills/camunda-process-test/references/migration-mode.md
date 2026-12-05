# Camunda Process Test in a Camunda 7 to 8 migration (Stage 6)

Loaded only by `/migrate-c7-to-c8` Stage 6 (`.claude/skills/c7-test-to-cpt`). Greenfield builds never use it; they follow `SKILL.md` and `brd-driven-tests.md`.

Stage 6 turns the Camunda 7 test suite and the `testScenarios[]` of `projects/<slug>/migration/<slug>-migration-bindings.json` into a CPT suite for the migrated `projects/<slug>/app/`. The instruction-based `.test.json` format needs target 8.9 or later; on an 8.8 target, C7 tests are inventoried and reported, not migrated (`docs/migration-architecture.md` section 1).

## Stack

The stack is the `migration` block of the row for the project's version in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (`java`, `springBoot`, `processTestVersion`): `io.camunda:camunda-process-test-spring` at `processTestVersion`, which is also the starter's version. Never write a version from memory. A row that records none (8.8, 8.10) uses the default row, and the stage records an INFO finding.

## Porting rules

- Each `testScenarios[]` entry becomes one `.test.json` test case (or a Java test when it needs mocking). Keep `scenarioId` as the test-case name prefix so `migration_check.py` (direction 9) can map results back.
- Port C7 tests by intent, not line by line: `ProcessEngineRule` / `ProcessEngineExtension` + `@Deployment` -> `@CamundaSpringProcessTest` + `@TestDeployment`; `camunda-bpm-assert` `assertThat(pi).isWaitingAt("X")` -> `ASSERT_ELEMENT_INSTANCES ... IS_ACTIVE` or `CamundaAssert.assertThat(pi).hasActiveElements("X")`; `complete(task())` -> `COMPLETE_USER_TASK`; `execute(job())` -> `COMPLETE_JOB` / `INCREASE_TIME`; `runtimeService.correlateMessage` -> `CORRELATE_MESSAGE` / `PUBLISH_MESSAGE`.
- Keep the C7 test's input variables and expected end events as the scenario data. Do not weaken an assertion to make a migrated test pass: a behavioural difference is a finding.
- Test the converted models in `projects/<slug>/resources/` as the app deploys them. Never edit a model to make a test pass without recording the change as a finding resolution.
- Remove the C7 test dependencies (`camunda-bpm-assert`, `camunda-bpm-junit5`, `camunda-bpm-spring-boot-starter-test`, `camunda-platform-scenario-runner`) once the migrated tests replace them.

## Segment planning

Start from the C7 tests and the `testScenarios[]` in the bindings file, then add segments for what they miss. Derive gateway-driving variables from sequence-flow conditions, error codes from BPMN error definitions, and multi-instance collections from loop characteristics. Every executable process needs at least one scenario, and all end events and sequence flows must be covered across scenarios.

Variable names in `CREATE_PROCESS_INSTANCE`, `UPDATE_VARIABLES`, `COMPLETE_*` and `ASSERT_VARIABLES` must be variables the converted BPMN or DMN or the migrated workers read or write (the same names as in Camunda 7). A test may supply an intentionally invalid value for a real variable.

## Gate

The CPT suite is green and every end event and sequence flow of each executable process is covered across the scenarios (`migration_check.py` direction 9). Missing `testScenarios[]` entries or uncovered end events and sequence flows are blocking.

## Runtime

In a migration, CPT always runs in remote mode against the local Camunda 8 Run (`application-cpt.yaml`, see `setup.md`); no container is started and Docker is not checked. If the cluster is not answering, start it or report that the suite was not run. Never claim a green suite that did not run.
