# Stage details

Per-stage commands, expected results and failure handling. The stage table, receipt step, rules and final checks are in SKILL.md and not repeated here. `<inv>` = `projects/<slug>/migration/<slug>-c7-inventory.json`, `<b>` = `projects/<slug>/migration/<slug>-migration-bindings.json`, `E` = `node .claude/skills/orkest-core/scripts/generation-state/engine.js`. Exit codes: 0 = ok; 1 = findings or failed check (the output names them); other codes are stated per command.

## Contents
- 0 Bootstrap and preflight
- 0b Graph
- 1 Assessment
- 2 Models
- 3 Forms
- 4 Code plan
- 5 Code migration
- 6 Test migration
- 7 Parity
- 8 Runtime
- 9 Readiness
- Finish

## 0 Bootstrap and preflight

1. `python .claude/skills/c7-assessment/scripts/c7_inventory.py --source <path> [--name <n>] [--target <t>]`. Exit 0 prints `SLUG=<slug>` (also `UNCHANGED` when the inventory already matches). Exit 1 says why: source missing; no BPMN/DMN model; changed `--target` (`--force-refresh`); a source flagged as modified (`--allow-dirty` only after asking); name not derivable (pass `--name`); or the input changed after the inventory exists (the inventory is immutable after Stage 1: `--force-refresh` only after asking the user). A missing `lxml` or `jsonschema`: install `.claude/skills/migrate-pipeline/scripts/requirements.txt`.
2. Intake: load `c7-intake`; `python .claude/skills/c7-intake/scripts/intake.py discover --source <path> --project projects/<slug>` (after the slug exists), then ask the groups it prints and record the answers. Never assume tests, data migration or deployment.
3. `E init --project projects/<slug> --engine migration --engine-version <target> --name "<name>"` (skip if state exists).
4. Preflight: `java -version` (the official converter needs the Java version `convert_models.py` reports; without it the builtin converter runs), `c8ctl --version` (install with `npm i -g @camunda8/cli`, ask first), `python -c "import lxml, jsonschema"`. No Docker check: CPT runs against the local Camunda 8 Run cluster, which `run_checks.py` probes at `<rest-address>/v2/topology`.

Done when: the slug is printed, the state exists and each missing tool was reported to the user.

## 0b Graph

The stage-0 inventory is the project's graph; Studio draws it.

1. `E start --project projects/<slug> --stage inventory-graph`.
2. `python .claude/skills/migrate-pipeline/scripts/graph_gate.py --project projects/<slug>` must exit 0 (parses, has a process, unique ids, linked edges, every step in a process). On exit 1 re-run `c7_inventory.py`; never edit the inventory.
3. `E complete --project projects/<slug> --stage inventory-graph --summary "<what was read>"` (runs the same gate; no approval, no receipt), then go on to the assessment.

## 1 Assessment

1. Query the inventory: `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <inv> summary`, then `findings` and `capability-flags`.
2. Interview the person (skill `c7-assessment` step 8b, `.claude/standards/plan-interview.md`): every BLOCKER's redesign choice and every decision, one question at a time with a recommendation and its best practice, until `plan_interview.py complete` succeeds.
3. Write `projects/<slug>/docs/<slug>-assessment-v1.md` (skill `c7-assessment`): every BLOCKER with the decision taken and the code path (full project or BPMN-only).
4. `E new-version --stage assessment --file <that file>` (refused before the interview is complete), then stop for approval.

Done when: every BLOCKER is listed with the person's decision and the version is approved.

## 2 Models

1. `python .claude/skills/c7-bpmn-conversion/scripts/convert_models.py --project projects/<slug> --target <t>` (add `--migrator-listener` when the intake says data will be migrated: it also writes `resources-data-migration/`; add `--require-official` to refuse the builtin converter). The default converter is `auto` (official converter when Java allows it and it was downloaded, else builtin; a fallback records finding `converter-builtin` and open item `OI-converter`). `--check` only analyses. `--force` overwrites resources edited after the last conversion: use it only after the user confirms. Exit 1 prints the reason.
2. Resolve every TASK and BLOCKER finding: `migration_query.py --inventory <inv> --bindings <b> unresolved` (exit 1 lists them; exit 0 prints `GATE PASSED`). Edit only `projects/<slug>/resources/*`. Record `findingResolutions[]` (verdict fixed, accepted-risk or blocked) and open items. Ask the user for message correlation keys and other business facts the code does not reveal.
3. Gate: `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project projects/<slug> --lint` exits 0 (1 = errors printed; `--lint` needs `npx`).
4. Show the change: `node .claude/skills/migrate-pipeline/scripts/viewer/compare.js projects/<slug>/c7-source/<file>.bpmn projects/<slug>/resources/<id>.bpmn --no-open`.
5. `E new-version --stage models --bundle projects/<slug>/resources`, then stop for approval.

Done when: step 2 and step 3 both exit 0 and the version is approved. Fix and rerun steps 2 and 3 until they do.

## 3 Forms

Skip with `E skip --stage forms` when `has.forms=false`.
1. `python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project projects/<slug> generate`.
2. Get a user decision for every `pending` binding (embedded, external or expression form key); review the generated forms with the user and set `accepted: true`.
3. `convert_forms.py --project projects/<slug> link`, then `status` (exit 1 while a binding needs a decision or acceptance).
4. Quality gate (stage 2 step 3) passes; register the `resources` bundle and stop for approval.

Done when: `status` exits 0 and the quality gate passes.

## 4 Code plan

0. Delegate decisions (skill `c7-delegate-to-worker`, Step 0): `python .claude/skills/c7-delegate-to-worker/scripts/delegate_options.py --project projects/<slug> analyze`, then wait with `pending` until it exits 0 (exit 3 = the person has not answered; the cards are in the Studio chat, or ask in the chat and `record`), then `apply`. The plan below uses `bindings.delegateDecisions[]`: a delegate decided `connector` or `custom` has no worker row.
0b. Interview the person (`.claude/standards/plan-interview.md`, `--stage code-plan`): only what the approved assessment, the models and the delegate decisions do not already settle (usually few, never one already answered), one question at a time with a recommendation and its best practice, then `plan_interview.py complete`. `engine.js new-version` refuses the code plan until then, and `--auto` never answers it.
1. Write `projects/<slug>/docs/<slug>-code-plan-v1.md`: one row per `jobTypeBindings[]` entry (job type, C7 implementation, worker class and method, transaction and idempotency verdict), shown also as a **Process-to-code mapping** section (heading with exactly those words) holding one table with the header `| Process element | Task type | Worker class | Reads | Writes | Errors |` (BPMN element ids joined by ` / `, the job type, the class, variables read and written, error codes or `none`), because Studio's Build screen reads that table to show what each step does, every engine API call site with its CamundaClient call, configuration changes, and the test plan (each C7 test to CPT, plus one `testScenarios[]` entry per executable process path).
2. BPMN-only input: workers are stubs that return the variables downstream elements read.
3. Fill `testScenarios[]` in the bindings now; register the document and stop for approval.

Done when: the plan has one row per job type and one scenario per executable path, and is approved.

## 5 Code migration

1. `E start --stage code-migration`.
2. Create or convert `projects/<slug>/app/` (stack: the `migration` block of the target row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`; `.claude/standards/migration-implementation.md`); BPMN-only: `generate_app.py` (skill `c8-worker-app`).
3. Implement every job type (skill `c7-delegate-to-worker`) and set `jobTypeBindings[].status` to `implemented`, `stub` or `connector`.
4. Give every other C7 class a disposition: `python .claude/skills/c7-api-to-camundaclient/scripts/class_bindings.py --project projects/<slug> --sync`, then `--set <fqcn> <ported|retired|manual> ...` (engine API classes: `c7-api-to-camundaclient`).
5. Compile (`<mvn> -q compile` or `./mvnw -q compile`; `<mvn>` = `ORKEST_MVN`, PATH or `.tools/maven`) and unit tests pass.
6. `python .claude/skills/c7-delegate-to-worker/scripts/code_gate.py --project projects/<slug>` (exit 1 names the failing check) and `python .claude/skills/c7-delegate-to-worker/scripts/dead_code.py --project projects/<slug>` (exit 1 = review the listed candidates, exit 2 = invalid `deadCode.allow`); resolve what they report and rerun.
7. Plumbing, the secrets and settings the migrated application, the data migration and the deployment need: `python .claude/skills/migrate-pipeline/scripts/secrets_plan.py --project projects/<slug> plan` (names only, from the intake answers and the connector decisions), then wait with `status` until it exits 0. Exit 3 = `AWAITING-REFERENCES`: the person answers in the Studio card "Where do your secrets and settings live?" (an environment variable NAME, a file outside the project, a secret-manager id, or later), or in a terminal run with `secrets_plan.py ... reference --name N --source env|file|manager|later [--ref R]`. Never ask for a value, never accept one in the chat, never write one into a file; if the person pastes one, tell them to rotate it. Then `manifest` (writes `docs/<slug>-secrets-manifest.md`, names only, and makes `.secrets/` and `*.env` local-only) and `scan` (exit 1 = a secret-like literal in `app/`, `resources/`, `docs/` or the reports: move it to a variable or `{{secrets.NAME}}` and rerun).
8. `E complete --stage code-migration`.

Done when: both gates exit 0, `secrets_plan.py scan` exits 0, and every job type binding is `implemented`, `stub` or `connector`.

## 6 Test migration

Applies when the target row records a `processTestVersion`; otherwise skip with the reason.
1. `E start --stage test-migration`.
2. Migrate the C7 tests to CPT and add a CPT test per `testScenarios[]` entry (skill `c7-test-to-cpt`).
3. `<mvn> test` against the running local Camunda 8 Run cluster.
4. Safeguards: run `mvn test` twice, `python .claude/skills/c7-test-to-cpt/scripts/cpt_safeguards.py --project projects/<slug> record-run --label 1` and `--label 2` after the respective runs, then `compare-runs`; `mocks` (every mock needs the user's approval: `--approve KEY`); `freeze --by <name>` once green. A later change to a frozen test needs `verify-freeze --approve-changes --by <name> --reason "<the user's words>"`. `status` writes the file the outcome report reads.
5. Static and dynamic testing, shown to the developer (skill `c7-test-to-cpt`, Job D): `python .claude/skills/c7-test-to-cpt/scripts/verification.py --project projects/<slug> run --report`. It reviews the converted files (static) and works out the dynamic cases of each converted BPMN from its own paths, events, decision rules and workers. Add a scenario for every path marked "no scenario yet", write the proposed tests, run them, and rerun until `verification.py ... gate` exits 0. Tell the person which tests were created and where the numbered report is (Studio tab "Static and dynamic tests").
6. `E complete --stage test-migration`.

Done when: the suite is green, every end event is covered or waived, and the verification gate exits 0.

## 7 Parity

1. `python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug> --no-evidence` (what the `parity` evidence records; direction 11 is skipped to avoid a cycle).
2. `python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug>`. Exit 0 = all 11 directions pass (WARN only for accepted stubs on BPMN-only input); exit 1 = errors in the output and in `migration/<slug>-parity-report.jsonl`.

Done when: step 2 exits 0. Failure: `fix-error`, rerun.

## 8 Runtime

1. Skill `start`: cluster and app up.
2. `python .claude/skills/migrate-pipeline/scripts/runtime_smoke.py --project projects/<slug> --deploy` (exit 1 = a scenario failed or the cluster did not answer).
3. A C7 engine is available: `python .claude/skills/c7-test-to-cpt/scripts/c7_baseline.py --project projects/<slug>`, then add `--baseline projects/<slug>/migration/<slug>-c7-baseline.json` to step 2 (C7 against C8 differential).
4. Rerun `migration_check.py` so check 9 sees the runtime evidence.

Done when: every scenario reports PASSED and step 4 exits 0.

## 9 Readiness

1. `python .claude/skills/c7-test-to-cpt/scripts/run_checks.py --project projects/<slug>` records every check (quality gate, bpmnlint, parity, code gate, dead code, CPT, runtime) through `evidence.record`; exit 1 = a recorded check failed. `--skip cpt,runtime` leaves those missing, which is NOT READY. Under Studio's signatures (Studio is installed on this computer) the READY run is the one Studio makes and signs: `node .claude/skills/orkest-core/scripts/studio_agent.js run migration run-checks --project projects/<slug>` (the same checks, run by Studio, which can take a long time); the readiness gate then accepts the evidence files only together with that signed run, so evidence you wrote, or a run of your own, does not count (its row `studio_run` says so).
1b. `python .claude/skills/c7-test-to-cpt/scripts/verification.py --project projects/<slug> run --report`: the final static and dynamic report for this state, so the outcome report and the Studio tab are current.
2. Set bindings `readiness.docsCiReviewed: true` once the assessment's docs and CI review is done.
3. `E start --stage readiness`, then `E complete --stage readiness`: it runs `python .claude/skills/migrate-pipeline/scripts/readiness.py --project projects/<slug>` and is REFUSED (non-zero, failing `check:state` rows printed) unless READY (no stub job types, no open or blocked items, no pending class, evidence ok and fresh). `stale` evidence: rerun step 1.
4. `--optimize`: run `c8-optimize` after READY.

Done when: `complete` is accepted.

## Finish

Mandatory, also with `--auto`.
1. Load `c7-data-migration` and write `projects/<slug>/docs/<slug>-data-migration-plan-v1.md` (Part 1).
2. Write `projects/<slug>/MIGRATION_REPORT.md`: inventory summary, decisions, finding verdicts, open items, gate results (quality gate, parity, CPT, runtime), stub workers needing business logic, and the data-migration note. Never delete or replace it.
3. Load `c7-outcome-report`: `python .claude/skills/c7-outcome-report/scripts/change_summary.py --project projects/<slug>`, `python .claude/skills/c7-test-to-cpt/scripts/cpt_safeguards.py --project projects/<slug> status`, then `python .claude/skills/c7-outcome-report/scripts/outcome_report.py --project projects/<slug> generate` and `check`.
4. Offer data migration (from the intake answer): yes means Part 2 of `c7-data-migration` (preflight, rehearsal on a copy, reconcile, production with its own approval); "plan only" or "no" is recorded. If no data source was found, say "No C7 data found to migrate" and ask for the location.
5. Offer deployment: yes means the `c8-deploy` skill (inputs, checklist, approval phrase, verify); no is recorded as "not deployed".
6. Regenerate the outcome report (`generate`, `check`) so sections 7 and 8 show what happened.
7. Offer the remediation plan for everything not converted or partial: yes means the `c7-remediation` skill (generate, the person edits and approves, the agent follows it with hard stops, finish, regenerate the report with before and after). No is recorded; the report then says no plan was generated.
8. Print `E status --project projects/<slug>`.

Done when: the report, the plan and a current outcome report exist, data migration and deployment each have a recorded status, and the status is printed.
