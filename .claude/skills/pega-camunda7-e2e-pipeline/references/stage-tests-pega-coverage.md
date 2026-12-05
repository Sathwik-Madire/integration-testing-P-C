# Tests phase of a Pega migration: the `pega-coverage` scenario kind

The tests follow `camunda7-e2e-pipeline/references/stage-8-verify.md` and `camunda7-process-test`; this file adds the scenario kind that proves the mapping matrix.

## Rule

Every matrix row is exactly one of:

| Row status | What the tests must show | Failing means |
|---|---|---|
| `mapped` | An executed scenario passes through its `bpmnElementId` (and takes its flow), the test id is written into the row | the phase fails |
| `deviation` | The same, plus the stated difference is asserted or named in the scenario's `purpose` | the phase fails |
| `unsupported` | Recorded with its reason; no test | a warning in the report, never a failure, never dropped |

## Steps

1. Planning (Stage `backend-plan`): derive scenarios from the approved matrix, one `kind` of `pega-coverage` per Pega workflow path (the happy path and each conditioned edge), each naming the `pegaId` rows it proves and the R-ids when the graph has them. Every `mapped` and `deviation` row appears in at least one scenario.
2. Write each test red first with `camunda-bpm-assert` (start from `camunda-tool.mjs gen-test`), display name `<who/what> - <outcome>`, carrying the scenario id and the `pegaId` list.
3. Tests phase: `mvn test` runs the whole suite; read the measured elements and flows per scenario. Write the executed test id into the matrix JSON row (`testId`) only from a passing, executed test, never from the plan.
4. Run `pega_coverage.py` as in the next section and report its counts: migrated, migrated with deviation, unsupported (with reasons), rows without a test.
5. A failing mapped test or a mapped row without an executed test fails the phase.

## Running the coverage tool (mandatory)

Run `python .claude/skills/pega-camunda7-e2e-pipeline/scripts/pega_coverage.py --project projects/<slug> --target camunda7 --phase code` after the BPMN and the scenarios are declared (before the security review), and `--phase tests` after `mvn test`/the test run has produced results. Add `--all-edges` when the matrix covers every edge. Never skip it or report a count from memory.

- Exit 0: no ERROR (warnings may remain). Exit 1: at least one ERROR (a missing or duplicate row, a stale matrix, a `mapped`/`deviation` element missing from the BPMN or not naming its `pegaId`, a row whose `testId` scenario does not cover the element, and in the tests phase a scenario that did not execute and pass); the phase fails until it is fixed.
- It writes `projects/<slug>/<slug>-pega-coverage-report.json` with the counts (mapped, deviation, unsupported, failing, withoutTest). Report the counts and the phase. Last, run `python .claude/skills/pega-camunda8-e2e-pipeline/scripts/pega_migration_report.py --project projects/<slug>` (Studio's Migration report tab; never edit it).
