---
name: camunda-process-test
license: Proprietary
compatibility: Requires a JDK (see references/setup.md), Maven and a Docker-compatible runtime or a local Camunda 8 Run cluster.
description: |
  Authors and runs Camunda Process Test (CPT) suites for full BPMN and DMN coverage: .test.json scenarios, mvn test, coverage report. Use when writing, repairing or running CPT process tests. Not for authoring BPMN (use camunda-bpmn) or job-worker unit tests (use camunda-job-workers).
---

# Camunda Process Test

Author and run Camunda Process Test suites for Camunda 8.8+ that reach **100% BPMN element coverage** with the minimum number of test segments. Test assertions are limited to reachability, routing and state — CPT exercises that the engine traverses the right elements, not the data values produced by service tasks or external systems.

## Rules for every suite (BRD-driven, real CPT)

Read [references/brd-driven-tests.md](references/brd-driven-tests.md) first. In short:

- CPT (`camunda-process-test-spring`, version from the project's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`) is the **default `mvn test` run**: no `excludedGroups`, no profile or tag that removes it.
- The approved BPMN and DMN run as they are. Real `@JobWorker` beans run, or `MOCK_JOB_WORKER` / `mockJobWorker` stubs answer connector tasks: no hand-written stand-in client, no `Thread.sleep` polling, no test that never touches the BPMN or a decision table.
- Every scenario is traced to BRD requirement ids (R-ids) and named `<who/what> - <outcome>`; every R-id and decision is proved by at least one scenario.
- DMN: one decision-level test per table, `ASSERT_DECISION` on the output and the matched rule for every rule.
- Coverage is **measured** (completed elements and taken sequence flows from the CPT coverage report) and compared with the coverage declared in the bindings; `graph_check.py` fails when they differ.

## Prerequisites

- A JDK (minimum and build version: [references/setup.md](references/setup.md)), Maven (or `./mvnw`), and either a Docker-compatible runtime or the local Camunda 8 Run cluster in remote mode (no Docker).
- `camunda-process-test-spring` on the test classpath at the project's Camunda version from its row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`. The `.test.json` format needs 8.9+; on 8.8 write Java tests. Artifact variants for 8.10 and Spring Boot 3: [references/setup.md](references/setup.md).
- A working BPMN file (lint clean — see camunda-bpmn). DMN and form files referenced by the BPMN must also be present.

## Hand-offs

- **camunda-bpmn**: run `c8ctl bpmn lint` on the process before authoring; lint failures surface as `@TestDeployment` errors. Dead code or defects found by coverage go back to it.
- **camunda-feel / camunda-dmn**: gateway conditions and decision tables decide which segment hits which branch; the pinned dmnlint of .claude/skills/camunda-bpmn/scripts/lint covers DMN structure.
- **camunda-job-workers / camunda-connectors-development**: CPT drives BPMN reachability; handler and connector classes get their own unit tests.
- **camunda-ai-agents**: BPMN shape and agent job types for AI Agent Sub-process tests.
- **camunda-process-mgmt**: not used. CPT runs on its own runtime (Testcontainers or local Camunda 8 Run in remote mode), never a c8ctl profile.
- Migrating Camunda 7 tests (Stage 6 of `/migrate-c7-to-c8`): [references/migration-mode.md](references/migration-mode.md).

## Scope boundaries

- **In scope**: BPMN reachability (every element visited at least once), gateway-branch selection, DMN rule selection, error-boundary firing, timer / escalation boundary firing, end-event selection.
- **Out of scope**: asserting data values produced by service tasks, external system payloads, UI behavior, agent / LLM output. Do not write `ASSERT_VARIABLES` instructions on service-task output unless the variable is the FEEL input to a downstream gateway you also test; a business rule task's decision output may be asserted.
- **Opt-in (8.10+)**: LLM-judge and semantic-similarity assertions for AI agent output, as extra suites only when an approved requirement states a quality criterion; never part of the coverage loop. See [references/version-specific.md](references/version-specific.md).

## Workflow

Copy and tick off:

```
- [ ] 1 Detect the BPMN and classify existing scenarios (broken, stale, missing)
- [ ] 2 Setup (only if missing), `mvn test-compile`
- [ ] 3 Plan segments (set-cover), print the plan
- [ ] 4 Author exactly the planned scenarios
- [ ] 5 `mvn test`, fix test vs process problems (max 3 cycles)
- [ ] 6 Coverage report: loop until 100% or a hard blocker
- [ ] 7 Leave-one-out redundancy check
- [ ] 8 Report
```

### 1. Detect

Find the BPMN under test in priority order:

1. `src/main/resources/processes/`
2. `src/main/resources/bpmn/`
3. `../resources/` (Node.js layouts where the test harness lives in `test/`)

Skip `target/`, `node_modules/`, `build/`. If multiple files match, list them and ask which to target.

Check `pom.xml` (or `test/pom.xml`) for `camunda-process-test-spring`. If missing, go to step 2.

If scenarios already exist, run a drift check before editing tests: compare the element ids of the BPMN with the `elementId` and `processDefinitionId` values in the scenarios.

Then classify current suite gaps:

- **Broken**: scenario references an `elementId` or `processDefinitionId` that no longer exists.
- **Stale**: IDs still exist, but branch-driving variables or assumptions no longer match gateway/DMN behavior.
- **Missing**: new branches, boundary events, or end events have no segment coverage.

Fix in this order: broken → stale → missing, then run `mvn test` and continue with coverage verification.

### 2. Setup (only if missing)

Follow [references/setup.md](references/setup.md): run the readiness preflight (Java, Maven/wrapper, Docker), add the CPT dependency, scaffold `src/test/java/io/camunda/tests/ProcessTest.java` and `src/test/resources/scenarios/`. Confirm with `mvn test-compile`.

### 3. Plan segments (set-cover, not per-element)

Plan the minimum number of segments **before** authoring anything. Apply [references/coverage-strategy.md](references/coverage-strategy.md):

1. Parse the BPMN: `processId`, element IDs and types, gateway outgoing flows + conditions, error / timer / escalation boundaries, end events, called DMN decisions (`<zeebe:calledDecision decisionId="…">`) and the DMN rules inside them.
2. **Enumerate candidate segments.** For every gateway branch, DMN rule, boundary event, and alternate end event, define one minimal candidate segment rooted at the nearest upstream decision point. For each candidate, **statically predict its full visited-element + sequence-flow set** by walking the BPMN forward from the root through the targeted branch to the next rejoin or end event.
3. **Greedy set-cover.** Repeatedly pick the candidate whose predicted set covers the largest number of still-uncovered ids. Tie-break by shortest path (cheapest to author). Stop when the union covers every id.
4. **Diagnostic isolation (opt-out, only when the user debugs one area).** Keep two segments that share a root but exercise different failure modes; the default is pure set-cover.
5. Print the segment plan as a table: `segment name | root | predicted ids covered | end condition`. Authoring then implements exactly this list — no speculative scenarios that may be deduped later.

Derive gateway-driving variables from sequence-flow conditions, error codes from BPMN error definitions and multi-instance collections from loop characteristics; map every approved path requirement to at least one scenario.

### 4. Author

#### Approved variable rule (blocking for unknown names)

Variable names used in `CREATE_PROCESS_INSTANCE` / `UPDATE_VARIABLES` / `COMPLETE_*` variables and in `ASSERT_VARIABLES` must appear in the approved BPMN/DMN variable table or backend mapping.

**Exception:** Tests may intentionally supply invalid values for valid contract variables to test validation and error-path scenarios. The variable **name** must still be a contract variable; only the **value** is intentionally invalid.

```
🔴 BLOCKING: CREATE_PROCESS_INSTANCE variables { "tokenCountSomethingElse": 5 }
             — 'tokenCountSomethingElse' is not in the approved variable mapping.

✅ ALLOWED:  CREATE_PROCESS_INSTANCE variables { "totalTokenCount": -1 }
             — 'totalTokenCount' is approved; -1 is an intentionally invalid value for a negative test.
```

For each segment, write one entry inside `src/test/resources/scenarios/<processId>.test.json` using [references/authoring.md](references/authoring.md). Naming: `"<who/what> - <outcome>"`. Assertions: `ASSERT_ELEMENT_INSTANCES` on the elements the segment must visit, `ASSERT_PROCESS_INSTANCE` only when the segment runs to an end event.

Use the Java fallback only when the segment needs Spring bean mocking, parameterized data tables, non-deterministic runtime races (`context.when().then()` *(8.9+)*), or assertions richer than the JSON instruction set offers — see [references/test-context.md](references/test-context.md). Accept that Java tests are invisible to Web Modeler.

### 5. Run

```bash
mvn test
```

On failure, diagnose with [references/troubleshooting.md](references/troubleshooting.md). Distinguish **test problems** (variable typo, wrong element id, missing instruction) from **process problems** (wrong FEEL condition, wrong DMN rule, wrong error code). Fix the right side. Re-run. Stop after 3 repair cycles with no progress.

When the run exits — pass or fail — proceed straight to step 6 and open the coverage report.

### 6. Coverage check — exit gate (100% loop)

CPT emits a coverage report at `target/coverage-report/report.html` (per-process HTML; the page embeds the full coverage dataset in a `window.COVERAGE_DATA` JSON literal). Parse it with the script in [references/coverage-report.md](references/coverage-report.md) (handles a missing or malformed report and prints covered ids and the percentage).

Diff against the BPMN element + sequenceFlow id list (`grep -oE 'id="[A-Za-z0-9_]+"' <bpmn>`, exclude `_di`, `BPMNDiagram`, `BPMNPlane`, `Definitions_`, `ErrorDef_`, `TimerDef_`, `Signal_`, `Message_`).

Print the absolute path of the HTML report in the final reply as soon as `mvn test` exits, pass or fail; you verify coverage from the report data, the user inspects the HTML.

**Patch-loop on prediction misses — default behavior.** Set-cover planning in step 3 should reach 100% on the first authoring pass. When it does not, the gap is a *prediction miss*: the static walk for some candidate did not match runtime behavior. For each uncovered id:

1. Classify the miss: element (visit it directly), or sequence flow (its source must be hit *and* the condition routing through it must be satisfied — usually a gateway branch the planner failed to attribute).
2. Re-run greedy set-cover restricted to the remaining uncovered ids. Add the chosen candidates (often one) to the scenario file.
3. For timer boundary events: `INCREASE_TIME` with an ISO 8601 `duration` greater than the timer cycle, then `COMPLETE_JOB` on the outgoing path's job.
4. For message boundary events: `PUBLISH_MESSAGE` instruction with matching name + correlationKey.
5. Re-run step 5 (`mvn test`) → step 6. Each iteration should strictly reduce the uncovered set; if it does not, the planner's path prediction is wrong — fix the prediction logic in [references/coverage-strategy.md](references/coverage-strategy.md), do not paper over with more scenarios.

Hard blockers that terminate the loop:

- Same set of ids uncovered after 2 consecutive iterations — surface the list and stop.
- An uncovered element is dead code (no inbound flow, or its inbound condition is unsatisfiable) — flag as a BPMN defect, point at camunda-bpmn, stop.
- Test infrastructure failure repeats (Docker down, deploy parse error) — stop and route to [references/troubleshooting.md](references/troubleshooting.md).

Do not declare the suite done while ids remain uncovered and no hard blocker applies.

If the report is missing although tests pass, see [references/version-specific.md](references/version-specific.md).

### 7. Verify no redundancy slipped through

Set-cover planning in step 3 should produce a non-redundant suite by construction. Verify with a leave-one-out check against the runtime coverage data: for each scenario, compute the union of all *other* scenarios' covered ids; if removing the scenario loses zero ids, it is redundant and the planner has a bug — fix the planner, then drop the scenario.

Also flag (cheap, do unconditionally):

- Scenario names that do not match `<who/what> - <outcome>` (e.g. `"test1"`, `"happy"`).
- Duplicated descriptions across scenarios.
- `ASSERT_VARIABLES` instructions on variables that no gateway consumes and that are not a decision output — data assertions are out of scope.

### 8. Report

Print the Surefire result line, the coverage percentage (`covered/total`), the segment count, flagged duplicates, and:

```
Workflow Coverage:
- Variables exercised: N/M (X%)
- Required scenarios covered: N/M
- Gateway branches covered: N/M
- Error paths covered: N/M
```

Missing approved scenarios are blocking; the suite is incomplete until all required paths are covered.

## Maintenance workflows for existing suites

When tests already exist and the user asks to run, diagnose, or improve them (without generating a brand-new suite), use these focused workflows:

1. **Run and diagnose failures** — execute `mvn test`, classify each failure as infrastructure/test/process, then fix in batches. Use [references/troubleshooting.md](references/troubleshooting.md) plus [references/run-and-diagnose.md](references/run-and-diagnose.md).
2. **Evaluate coverage gaps before writing new tests** — explain current suite coverage in business terms, list uncovered branches/boundaries/rules, and recommend the smallest next set of scenarios. See [references/evaluation.md](references/evaluation.md).
3. **Wire tests into CI** — configure CI to run CPT reliably and publish JUnit artifacts, with optional integration profile runs gated to trusted branches. See [references/ci.md](references/ci.md).

4. **Repair tests after a BPMN change** — update only the instructions that reference removed or renamed element IDs, then re-run; details in [references/version-specific.md](references/version-specific.md).

## References

Each file is read only when its situation arises.

- [brd-driven-tests.md](references/brd-driven-tests.md): read first; what makes a test real (default `mvn test`, real workers or mocks, BRD tracing, measured vs declared coverage).
- [setup.md](references/setup.md): read when scaffolding; JDK, Maven, Docker or local Camunda 8 Run, CPT dependency, Spring Boot pin, layout.
- [coverage-strategy.md](references/coverage-strategy.md): read when planning segments; candidates per BPMN element type, ad-hoc subprocess activation.
- [authoring.md](references/authoring.md): read when writing `.test.json`; instruction reference by version, Java fallback.
- [test-context.md](references/test-context.md): read when writing Java tests; `CamundaProcessTestContext` API (mocks, time, conditional behavior, AI agent testing).
- [connectors-runtime.md](references/connectors-runtime.md): read when a scenario must run a real connector; runtime, WireMock, inbound webhooks.
- [troubleshooting.md](references/troubleshooting.md): read on a failing run; test problem vs process problem.
- [run-and-diagnose.md](references/run-and-diagnose.md): read when fixing a failed suite in batches.
- [evaluation.md](references/evaluation.md): read when asked to assess coverage gaps before writing tests.
- [coverage-report.md](references/coverage-report.md): read in step 6; script that extracts covered ids from `report.html`.
- [version-specific.md](references/version-specific.md): read for 8.10 LLM-judge/similarity assertions, repairs after a BPMN change, a missing HTML report.
- [ci.md](references/ci.md): read when wiring CPT into CI.
- [migration-mode.md](references/migration-mode.md): read when migrating Camunda 7 tests.
