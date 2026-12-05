# Stage 8 - verify (and the test seams of Stages 3 and 4)

## Contents

- [Stage 3 - plan the process tests](#stage-3---plan-the-process-tests)
- [Stage 4 - write the tests first](#stage-4---write-the-tests-first)
- [Stage 8a - code phase](#stage-8a---code-phase)
- [Stage 8b - tests phase](#stage-8b---tests-phase)

The test rules are in `.claude/skills/camunda7-process-test/SKILL.md` and `.claude/standards/camunda7-implementation.md`. This file is the order of work.

## Stage 3 - plan the process tests

- List the scenarios from the approved plan and BPMN: the happy path, every exclusive-gateway branch, every error and timer boundary, every end event, one decision-level test per DMN table. For each, name the R-ids it proves and the `kind`. Get each requirement's wording with `graph_query.py ... steps`; never re-read the BRD.
- Decide per task what is real and what is mocked: application delegates run for real, the systems behind them are mocked; external-task steps are completed by the test or by the real handler.

## Stage 4 - write the tests first

- `camunda-bpm-junit5`, `camunda-bpm-assert`, JUnit 5 and H2 on the test classpath (as in the example `pom.xml` files), no excluded group. Write each scenario red first, then green. Start from `camunda-tool.mjs gen-test` (see `camunda7-process-test`).
- The bindings' `testScenarios[]` are filled from the executed tests and the requirement text, never guessed.

## Stage 8a - code phase

No test runs here. In order, fix until each exits 0:

1. `python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph ... --bindings ... unbound-steps` (exit 0).
2. For every process: `node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs validate <file>` and `lint <file>` (exit 0, no ERROR, no stub left; each WARN with an owner and disposition).
3. The identifier matrix across BPMN/DMN/forms, delegates and workers, API, database, frontend and tests; any mismatch blocks Stage 9.
4. Backend compile (no test).
5. `python .claude/skills/camunda7-e2e-pipeline/scripts/graph_check.py --req-graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json --project projects/<slug> --phase code` first, then, after the security review and `mvn test`, the same with `--phase tests` (no `--phase` runs both), and `python .claude/skills/camunda7-bpmn/scripts/bpmn_quality_gate.py --project projects/<slug>`; all mandatory (the Camunda 8 `.claude/skills/camunda-e2e-pipeline/scripts/graph_check.py` does not understand `camunda:`; never use it as a Camunda 7 result). Say in the report which checks ran. Stage 7b needs the Code row this phase writes.

## Stage 8b - tests phase

Starts only after 8a and 7b passed.

1. `mvn test` in `projects/<slug>/backend`: the whole suite, process tests included. A skipped, excluded or aborted process test is a failure of this stage.
2. Read the measured coverage (completed elements and taken flows over the model's elements) and the per-scenario results.
3. Make the bindings agree with the measurement: declared elements, flows, assertions and R-ids equal the measured ones; remove a scenario that adds nothing.
4. Every requirement, end event, sequence flow and gateway branch is covered by an executed scenario; an uncovered one is a failure, not a warning.
5. Run the database migration validation when the project persists, and the frontend lint, test and build.
6. Record the tests by name as `camunda-e2e-pipeline/references/stage-8-verify.md` step 8 says.
7. Report: Surefire counts, measured coverage, scenarios with status and R-ids, requirements without a scenario, and anything not tested with the reason.

If your agent has subagents, delegate the test, lint and build runs to `plumbline`, naming the exact commands; you judge every result.
