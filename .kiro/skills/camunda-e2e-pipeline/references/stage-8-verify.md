# Stage 8 - verify (and the test seams of Stages 3 and 4)

## Contents

- [Stage 3 - plan the process tests](#stage-3---plan-the-process-tests-with-the-backend-plan)
- [Stage 4 - write the tests first](#stage-4---write-the-tests-first)
- [Stage 8a - code phase](#stage-8a---code-phase)
- [Stage 8b - tests phase](#stage-8b---run-measure-compare)

Read this when you reach Stage 3 (test plan), Stage 4 (backend tests) or Stage 8. The test rules are in `.claude/skills/camunda-process-test/references/brd-driven-tests.md` and `.claude/standards/camunda-implementation.md` (section "Process tests and test scenarios"); this file is the order of work.

## Stage 3 - plan the process tests with the backend plan

- List the process scenarios from the approved plan and BPMN: the happy path, every exclusive-gateway branch, every error or timer boundary, every end event, and one decision-level test per DMN table. For each, name the R-ids it proves and the `kind`.
- Get each requirement's wording with `graph_query.py ... steps`; never re-read the BRD. Every R-id and every required decision must appear in at least one scenario.
- Decide per task what is real and what is mocked: application workers are real; the system behind them and connector tasks are mocked (`mockJobWorker` / `MOCK_JOB_WORKER`).
- Choose the cluster: local Camunda 8 Run in remote mode (no Docker), per `.claude/skills/camunda-process-test/references/setup.md`.

## Stage 4 - write the tests first

- Add `camunda-process-test-spring` (version from the project's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`) to the backend `pom.xml`. Do not add `excludedGroups` or a surefire profile: the process tests run in the default `mvn test`.
- Write each scenario test red first, then make it green. A recorder extension writes `<slug>-test-results.json` from the CPT coverage report (shape in the standards section above); the bindings' `testScenarios[]` are filled from that file and from the requirement text, never guessed.

## Stage 8a - code phase

The order of 8a, Stage 7b and 8b is in the Stage map of [SKILL.md](../SKILL.md). No test is run in 8a. Run these in order and fix until each exits 0:

1. ```
   python .claude/skills/camunda-e2e-pipeline/scripts/graph_check.py      --req-graph projects/<slug>/requirements/<slug>-req-graph.json      --bindings  projects/<slug>/requirements/<slug>-design-bindings.json      --project   projects/<slug> --phase code
   ```
   It runs every direction except the execution of the tests (check [8] only checks the declared scenario coverage). Check [9] recomputes the governance rules from the BPMN for every process and compares them with `<slug>-governance-report.json` (written by `governance_audit.py`, never by hand); do not re-invoke the governance skill.
2. `python .claude/skills/camunda-bpmn/scripts/bpmn_quality_gate.py --project projects/<slug>`: readability codes plus the required lint (bpmnlint, camunda-compat and the governance plugin, run through `.claude/skills/camunda-bpmn/scripts/lint/run-lint.mjs`), then the layout audit.
3. The identifier matrix across BPMN/DMN, workers, API, DB, frontend and tests: any identifier or type mismatch blocks Stage 9.
4. Backend compile (no test).

A warning is reported with an owner and a disposition. 8a writes the Code row that Stage 7b needs.

## Stage 8b - run, measure, compare

The tests phase. It starts only after 8a and Stage 7b passed.

1. Start the local cluster if it is not answering (`.claude/docs/env-c8run.md`). If connector job types are mocked, stop the connector runtime for this run.
2. `mvn test` in `projects/<slug>/backend`. The whole suite runs, process tests included. A skipped, excluded or aborted process test is a failure of this stage.
3. Read the coverage numbers from `target/coverage-report/` (completed elements and taken flows over `totalElementCount`) and the per-scenario entries of `<slug>-test-results.json`.
4. Make the bindings agree with the measurement: declared elements, flows, assertions and requirement ids equal the measured ones; remove a scenario that adds nothing.
5. `python .claude/skills/camunda-e2e-pipeline/scripts/graph_check.py ... --phase tests`, then once more without `--phase` as the final result: check [8] errors on an uncovered requirement, end event, sequence flow or gateway branch, on a missing results file, on results that no executed run wrote or that are stale for the BPMN, and on declared coverage that was not measured. It must exit 0.
6. Stop what you started (the cluster, the stopped connector runtime restarted only if Stage 9 needs it).
7. Run the database migration validation when the project has persistence, and the frontend lint, test and build.
8. Record the tests by name in `projects/<slug>/<slug>-tests-run.json`, from the run's output and the build files: per layer that ran `layer`, `framework` (library name and resolved version), `command`, `passed`, `failed`, `skipped`; a layer not run gets `notRun` with its reason.
9. Report: Surefire counts, measured coverage, scenarios with status and R-ids, requirements without a scenario, and anything not tested with the reason.

If your agent has subagents, delegate the backend, process-test, migration and frontend test, lint and build runs to the `plumbline` subagent, naming the exact commands. You run the gates yourself and judge every result.

## What `graph_check.py` and the quality gate verify (moved from CLAUDE.md)
- Run `graph_check.py` first in Stage 8. It checks the exact `zeebe:modelerTemplate` and `zeebe:elementTemplateVersion` match, that every BPMN sequence flow is covered by `testScenarios[]`, and the governance report with the BPMN hash. Stage 9 is blocked until it exits 0.
- Check [11] (Pega mapping coverage) runs only for a project with `BRD/<slug>/pega-graph.json`: it runs `.claude/skills/pega-camunda7-e2e-pipeline/scripts/pega_coverage.py --target camunda8` (`--phase code` in the code phase, the executed results in the tests phase) and reports its findings; every other project is checked exactly as before.
- Check [9] runs for every Camunda process: it recomputes the 50 governance rules and compares them with `<slug>-governance-report.json`, which only `python .claude/skills/camunda-agentic-ai-governance/scripts/governance_audit.py --project projects/<slug>` may write. AI governance runs in Stage 2 Phase 2; Stage 8 validates the report and does not re-invoke the governance skill. The rules exist once, as the bpmnlint plugin `.claude/skills/camunda-bpmn/scripts/lint/bpmnlint-plugin-orkest` (GOV-001 to GOV-050, one file per rule, tests with `npm test` in `.claude/skills/camunda-bpmn/scripts/lint`; run `npm install` there once; values in `governance-config.json`, written into `.bpmnlintrc` by `lint/sync-rc.mjs`; table, install and Desktop Modeler steps in `docs/bpmn-linting.md`).
- `bpmn_quality_gate.py` runs the same plugin through `lint/run-lint.mjs` with bpmnlint recommended, camunda-compat and `fake-join`: error-level findings fail, warnings print, and a toolchain that cannot run fails. `c8ctl bpmn lint` cannot load the plugin.
- Check [9b] covers the provider failover of an agentic process (`docs/provider-failover.md`).
- A BPMN is review-ready only after the layout step, the quality gate (lint and layout audit included) and scenario review.

