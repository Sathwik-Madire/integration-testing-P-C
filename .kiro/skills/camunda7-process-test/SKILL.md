---
name: camunda7-process-test
description: Authors and runs Camunda 7 process tests with JUnit 5, camunda-bpm-junit5 and camunda-bpm-assert, camunda-tool gen-test and smoke deploy. Use when writing Camunda 7 process tests or checking scenario coverage. Not for Camunda 8 tests (use camunda-process-test).
license: Proprietary
compatibility: Requires Java 21 and Maven (camunda-bpm-junit5, camunda-bpm-assert, JUnit 5, H2 on the test classpath) and Node.js 18 or newer for gen-test and smoke.
---

# Camunda 7 process test

Prove that the approved process runs on the real engine: every path, gateway branch, error and timer boundary, decision rule and end event, traced to requirement ids. Rules: `.claude/standards/camunda7-implementation.md` (Tests) and, for the scenario fields, `.claude/standards/camunda-implementation.md` (section "Process tests and test scenarios").

## Rules for every suite

- The approved BPMN and DMN are deployed as they are (`@Deployment`, no renamed id, no rewritten topic). A test that never touches the BPMN or a decision table is not a process test.
- Application delegates run for real, or are mocked only at the system behind them; user, external and message steps are driven by the test; `execute(job())` fires async jobs and timers. No `Thread.sleep` polling.
- The suite is part of the default `mvn test`: no excluded group, no profile that removes it.
- Every scenario carries its scenario id and R-ids (and `pegaId` rows for a Pega migration), is named `WHO or WHAT - OUTCOME`, and every R-id and decision is proved by at least one scenario.
- DMN: one test per table, asserting the output and the matched rule for every rule.
- Coverage is measured from executed tests (completed elements and taken flows) and compared with the declared `testScenarios[]`; a difference is a failure to fix, never a results file written by hand.

## Steps

1. Plan (backend-plan stage): list scenarios from the approved BPMN: happy path, each gateway branch, each boundary, each end event, one per DMN table; give each its `kind` (`happy-path`, `gateway-branch`, `dmn-rule`, `error-boundary`, `negative`, and `pega-coverage` for a Pega migration), R-ids from `graph_query.py ... steps`, and what is real versus mocked.
2. Scaffold: `node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs gen-test FILE.bpmn src/test/java/PACKAGE/NameProcessTest.java`. It writes a JUnit 5 + camunda-bpm-assert happy-path skeleton (mocked delegates, completed tasks, correlated messages, fired timers); gateway variables are TODOs. Fill them, run, and fix the model when it fails. Template: `.claude/skills/camunda7-process-test/assets/ProcessTest.template.java`; setup and assertion list: [references/deployment-and-testing.md](references/deployment-and-testing.md).
3. Write each remaining scenario red first, then green (`tdd`). Assertions: `isWaitingAt`, `hasPassed`, `isEnded`, `hasVariables`, `complete(task())`, `execute(job())`. Tests that share one in-memory database assert counters relatively and use their own date windows.
4. Run `mvn test` in `projects/SLUG/backend`; the whole suite must pass with no skipped process test. Fill `testScenarios[]` in the bindings from what ran. Every scenario carries `testClass` (the JUnit class under `backend/src/test/java`) and `testMethod` (omit only when the whole class is the scenario): `graph_check.py --phase tests` fails a scenario that names no `testClass` or whose class or method has no passing entry in `backend/target/surefire-reports`. For a Pega migration each scenario also carries `pegaIds`, the matrix rows it proves, which `pega_coverage.py` reads.
5. Smoke deploy against the local engine only (catches unresolved beans, bad JUEL, engine rejection; exit 1 means incidents): `node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs smoke http://localhost:8080/engine-rest FILE.bpmn [FILE.dmn ...] --var k=v --cleanup`. Say whether it ran; "passes lint" is not "runs".
6. Report: counts, measured coverage, scenarios with status and R-ids, requirements without a scenario, anything untested with the reason.

## Decision table

| Need | Use |
|---|---|
| Path through the process | process test with `@Deployment` |
| One decision table | decision-level test per rule |
| Delegate logic | plain JUnit 5, mock only boundaries (`spring-boot-testing`) |
| Controller or repository | `spring-boot-testing` slices |
| Deployment against a running engine | `smoke`, local only |

## Done when

- `mvn test` exits 0 with every scenario executed; measured coverage equals declared coverage.
- Every end event, sequence flow, gateway branch and R-id appears in an executed scenario, with no redundant scenario.
- The report states whether `smoke` ran against a local engine and its result.
