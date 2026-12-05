---
name: c7-test-to-cpt
license: Proprietary
compatibility: Requires Java and Maven for the migrated app (versions of the target row in .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json), Python 3, and the local Camunda 8 Run cluster for the process tests (no Docker).
description: Migrates Camunda 7 process and DMN tests (camunda-bpm-assert, ProcessEngineRule, @Deployment) to Camunda Process Test and generates CPT scenarios with gen_cpt_tests.py. Use when in the test-migration stage of /migrate-c7-to-c8. Not for tests of a new BRD-built process (use camunda-process-test).
argument-hint: "<slug> [test class]"
---

# C7 tests to CPT

Goal: a first draft of CPT tests that run against the converted models and the ported workers, plus a list of what a human must review. Tests show what ran and passed, not that the migration is correct. Run through `/migrate-c7-to-c8` (stage rules: `migrate-pipeline`).

Inputs: inventory `projects/<slug>/migration/<slug>-c7-inventory.json`, bindings `projects/<slug>/migration/<slug>-migration-bindings.json`, `projects/<slug>/app`, optional C7 baseline.
Outputs: `projects/<slug>/app/src/test/java/**`, bindings `openItems` and `scenarioWaivers`, one parity row per migrated test in `MIGRATION_REPORT.md`.

References, read when the step needs them:
- [references/setup.md](references/setup.md): dependencies, runtime, how the generator derives expectations. Read before step 2 and before the run.
- [references/cpt-test-template.md](references/cpt-test-template.md): the compiling shape of a hand-ported test. Read at step 2.

## Job A: migrate existing C7 tests

1. List the tests: `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <inv> tests` (columns fqcn, method, kind, deploys). The inventory node `migrationClass` decides:

| migrationClass | Action |
|---|---|
| `Migrate` (plain unit test, no engine) | keep; only fix imports of removed C7 classes |
| `Migrate to CPT` (ProcessEngineRule or Extension, `@Deployment`, bpm-assert, scenario, dmn kinds) | port in step 2 |
| `Report only` (Cucumber, JGiven, Arquillian, CMMN) | do not port; open item "test not migrated: <fqcn>" |
| any test, when the target row has no `processTestVersion` | report only (CPT is unavailable) |

2. Port each `Migrate to CPT` method with the same assertions, using the template and this table:

| C7 | CPT |
|---|---|
| `ProcessEngineRule`/`Extension`, `@Deployment(resources=...)` | `@SpringBootTest` + `@CamundaSpringProcessTest` + `@TestDeployment(resources={"camunda/<file>"})` of the converted models |
| `startProcessInstanceByKey` | `client.newCreateInstanceCommand().bpmnProcessId(k).latestVersion().variables(v).send().join()` |
| `assertThat(pi).isWaitingAt("X")` | `CamundaAssert.assertThat(pi).hasActiveElements("X")` |
| `isEnded()` / `hasPassed("X")` | `isCompleted()` / `hasCompletedElements("X")` |
| `complete(task(), withVariables(..))` | `context.completeUserTask(UserTaskSelectors.byElementId("X"), vars)` |
| `execute(job())` for timers | `context.increaseTime(Duration)`; async continuations have no C8 equivalent |
| `Mocks.register`, delegate mocks | `context.mockJobWorker("type").thenComplete(vars)` plus `camunda.client.worker.override.<type>.enabled=false`, or `@MockitoBean` on the worker's collaborator |
| `complete(externalTask())` | the topic is a job type now: mock it or run the real worker |
| `DmnEngine.evaluateDecisionTable` | `client.newEvaluateDecisionCommand().decisionId(id).variables(v).send().join()` plus `CamundaAssert.assertThatDecision(...)` |

A test with no row: open item in the bindings, do not invent a mapping.
3. Add one parity row per ported test in `MIGRATION_REPORT.md`. Never weaken an assertion to make it pass: fix the model or worker, or record an open item.

## Job B: generate scenario tests

4. Scenarios live in `bindings.testScenarios[]`. Extra scenario files: `tests/fixtures/<name>-scenarios.json` (also runnable on C7) and `tests/fixtures/<name>-scenarios-cpt-only.json` (time-travel `wait-time` steps, CPT only).
5. Optional C7 baseline: `python .claude/skills/c7-test-to-cpt/scripts/c7_baseline.py --project projects/<slug> --out <baseline.json>`. It needs the C7 app running and exits 1 when the engine is unreachable or a scenario fails (no file written). Ask the user to start the C7 app; never start it silently.
6. Generate: `python .claude/skills/c7-test-to-cpt/scripts/gen_cpt_tests.py --project projects/<slug> [--scenarios <json>]... [--baseline <baseline.json>]`.
   - Done when: it printed `wrote <Process>ScenarioTest.java` per process. Exit 1 means no `Application.java` (run `c8-worker-app` first).
   - `WARNING` lines name processes without a scenario (an `OI-cpt-<processId>` open item is added) and uncovered end events. Do not hand-edit generated files; fix the scenario and regenerate.
7. For every uncovered end event add a scenario, or a waiver `scenarioWaivers[] = [{"elementId": "End_X", "reason": "<non-empty>"}]` whose reason the user approves.
8. A baseline and C8 result that differ are a C7/C8 behaviour difference: record an open item, do not change the expected value.

## Run

9. Preflight: the local Camunda 8 Run cluster answers `<rest-address>/v2/topology` (the address is the `rest-address` default in `src/test/resources/application-cpt.yaml`, which sets `runtime-mode: remote`). Otherwise report "cpt not run: Camunda 8 Run is not answering" and stop. Never check for Docker.
10. `python .claude/skills/c7-test-to-cpt/scripts/run_checks.py --project projects/<slug> --skip quality_gate,bpmnlint,parity,code_gate,dead_code,runtime`: records the `cpt` check (`mvn -q test` in `projects/<slug>/app`). Exit 0 = suite green and evidence recorded; exit 1 = the check failed. Fix with `/fix-error` and rerun (a failing assertion can take tens of seconds to time out). After three failed rounds on one test, record an open item and stop.

## Job C: test-parity safeguards

Same rules as the official `camunda-migration` validation gate; tool `python .claude/skills/c7-test-to-cpt/scripts/cpt_safeguards.py --project projects/<slug> <command>`.
11. Run the suite twice (`mvn -q test` in `projects/<slug>/app`; the cluster must be a throwaway one). After each run: `record-run --label 1`, then `record-run --label 2`; `compare-runs` must print `IDENTICAL` (a differing test is flaky: a finding with an owner, never a pass).
12. `mocks` lists every `mockJobWorker`, `@MockitoBean`, `@MockBean` and C7 mock registration in the tests. Each needs the user's approval where it replaces behaviour that ran for real on C7: `mocks --approve "<key as printed>"`, only with the user's words behind it.
13. When the suite is green and reviewed: `freeze --by <name>`. A later change to a test file fails `verify-freeze` until the user approves it: `verify-freeze --approve-changes --by <name> --reason "<their words>"`.
14. `status` writes `migration/<slug>-test-safeguards.json` for the outcome report. C7 coverage is reported `unknown` unless the project measured it: never invent a number.

## Job D: static and dynamic testing, shown to the developer

Run `python .claude/skills/c7-test-to-cpt/scripts/verification.py --project projects/<slug> run --report` after the suite is green, and again whenever a test or model changes. It writes `migration/<slug>-verification.json` and a numbered `docs/<slug>-verification-report-vN.md`, and Studio shows both in the tab "Static and dynamic tests".
15. Static testing reviews the converted files without running anything (Camunda 7 leftovers, lint, FEEL, job type coverage, worker rules, variable names, configuration, secret-like text, counts). Fix every `fail` and say what each `warn` means in `MIGRATION_REPORT.md`.
16. Dynamic testing is worked out per converted BPMN from that process's own structure: each path through its gateways, each error, timer and message event, each rule of the decision tables it calls, and the contract and idempotency of each job type. Add a `testScenarios[]` entry for every case marked `no scenario yet` (record `coveredElementIds` and `coveredSequenceFlowIds`, not only the end event: a scenario that names only its end event covers a path only "by its end event" and the report says so), write the worker, idempotency and decision tests it lists as `proposed`, run them, and rerun `verification.py run --report`.
17. `python .claude/skills/c7-test-to-cpt/scripts/verification.py --project projects/<slug> gate` must exit 0 (no failed static check, no failed test, no path without a scenario). Cases that are only `proposed` do not fail the gate: list the ones you did not write in `MIGRATION_REPORT.md`.
Generated tests prove consistency with the models and the recorded C7 behaviour, never business correctness: say so, and leave acceptance to the owner of the process.

## Decisions for the user

Waiver reasons, tests classed Report only, expected values that differ from the C7 baseline, any assertion that cannot be ported.

## Done when

- Every `Migrate to CPT` test is ported or an open item; every `Report only` test is listed.
- `gen_cpt_tests.py` printed no uncovered end event without a waiver.
- `run_checks.py ... --skip ...` (step 10) exits 0.
- `python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug>` shows no direction-9 error.
- `verification.py ... gate` exits 0 and its report is written (steps 15 to 17).
- `cpt_safeguards.py ... compare-runs` prints `IDENTICAL`, `mocks` lists nothing unapproved and `freeze` is intact (`status`).
