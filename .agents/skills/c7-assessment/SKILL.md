---
name: c7-assessment
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema (.claude/skills/migrate-pipeline/scripts/requirements.txt) and Node.js.
description: |
  Inventories a Camunda 7 solution and writes the assessment for /migrate-c7-to-c8: complexity, blockers, decisions, effort. Use when running c7_inventory.py or migration_query.py, or estimating effort. Not for converting models, forms, code or data (use c7-bpmn-conversion, c7-data-migration).
argument-hint: "<path-to-c7-project-or-models> [--name \"<title>\"] [--target <version>]"
---

# C7 assessment

Goal: an evidence-based picture of a C7 solution before anything is converted, ending in a document the user approves. The output is a first draft with the decisions a human must make, not a guarantee.

`<P>` = slug directory printed by the inventory tool (`SLUG=<slug>`).
Inputs: the C7 source path. Outputs: `<P>/migration/<slug>-c7-inventory.json` (immutable after approval), `<P>/docs/<slug>-assessment-v1.md`, `openItems[]` in `<P>/migration/<slug>-migration-bindings.json`.
Authority: `.claude/standards/migration.md` and `docs/migration-architecture.md`; this skill never redefines a mapping or severity.

## Rules
1. Evidence only: every number or flag comes from the inventory, the bindings, or a file under `<P>/c7-source/` you opened.
2. Read-only: never edit the C7 input, `c7-source/` or the inventory JSON. No writes to `resources/` or `app/` in this stage. In the bindings, edit `openItems[]` only.
3. Incomplete C7 input (missing classes, models or dependencies, broken references, truncated files): follow the incomplete-input rule of migrate-pipeline. Batch all gaps into ONE question with a proposed assumption each, record the answers in `openItems[]`.
4. Never downgrade a finding's severity; never plan a feature above the target.
5. Redact credentials, tokens, private hostnames and personal data as `<redacted>`.

## Questions to ask the user first
Record the answers in the document.
- [ ] Project root and target version (the default is `default` in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`)
- [ ] Scope: modules and processes in scope; code and model paths if they differ from the root
- [ ] Tests: migrate and run the CPT tests, or migrate only (explicit; never inferred from `--auto`)
- [ ] HTTP topology: for each `has.httpTopology` node (controllers, RestTemplate/WebClient, `/engine-rest` callers): keep, redirect to the C8 REST API, or drop

## Steps
1. Build the inventory: `python .claude/skills/c7-assessment/scripts/c7_inventory.py --source <path> --workspace <ws> [--name "<title>"] [--target <version>]`.
   - Done when the output ends with `SLUG=<slug>` (exit 0); use the slug verbatim. `UNCHANGED: ...` (also exit 0) means the input matches the existing inventory.
   - Exit 1 = source missing, source flagged as modified (pass `--allow-dirty`), generic or empty name (pass `--name`), schema failure, or an existing inventory with changed input. Re-snapshot with `--force-refresh`, only before approval.
2. Query it: `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <P>/migration/<slug>-c7-inventory.json <cmd>` for each of:
   - `summary`, `capability-flags`, `elements`, `java`, `forms`, `tests`
   - `findings`, `findings --severity BLOCKER`, `findings --severity TASK`
   - `expressions --classification method-call|execution-access|bean-call|script`
   - `check-staleness`: done when it prints `FRESH: N source(s) match` (exit 1 = `STALE`, the input changed: stop and ask the user).
   Keep the output; the document tables come from it. The inventory has no viewer page.
3. Verify every BLOCKER and TASK finding at its file:line under `<P>/c7-source/`: is the construct real and used (executable process, class referenced by a model)? For `message-correlation` search the Java code for `correlateMessage` / `createMessageCorrelation` and note the key; for `engine-api` and `transaction-boundary` list the call sites. Note a false positive in the document and propose verdict `no-action` (the user applies it).
4. Classify each finding category with an owner and handling class (table below).
5. For every construct without a row in `references/untranslatable.md`, add an `openItems[]` entry "check with camunda-docs"; do not assign a disposition from memory.
6. Rate complexity per executable process with `references/complexity-rubric.md`; show the score breakdown, not only the label.
7. Check the target against `references/target-requirements.md`. Recommend the lowest target that covers all needed features.
8. List blockers (one row per BLOCKER or identical group: element, file:line, why, redesign options; `openItems[]` `status: "blocked"`) and decisions (`D-1`, `D-2`, one per group of identical cases, with options and consequence). Keep ids stable across versions (`OI-1`, ...). Nothing is left for the person to answer after the document: every blocker's redesign choice and every decision is asked in step 8b.
8b. Planning interview, before the document is written. Follow `.claude/standards/plan-interview.md` with `--stage assessment`: register each blocker's redesign choice (blocking) and each decision `D-n` as a question, with the options and consequence from step 8, the recommendation and the best practice behind it (a default the migration standard defines is the recommendation; otherwise advise from the evidence and `camunda-docs`). Ask one at a time and stop after each until the person answers; record each answer in `openItems[]` as decided (`status: "decided"`) with the interview id. `--auto` never answers these. Run `plan_interview.py complete` before step 10.
9. Estimate effort as a low-high person-day range per process and workstream with the effort table in `references/complexity-rubric.md`; name drivers and assumptions.
10. Write `<P>/docs/<slug>-assessment-v1.md` from `references/assessment-template.md` (same headings, order and columns; an empty section says `None.`; the data-migration note is mandatory, standard section 8). Section 7 holds each decision with the person's answer and how it was made, from `plan_interview.py render`; no question is left open in it.
11. Self-check, then repeat until clean: compare `grep -n "^## " <doc>` with the template headings, and confirm no `<...>` placeholder remains (`grep -n "<[a-zA-Z]" <doc>` shows only intended text).
12. Register: `node .claude/skills/orkest-core/scripts/generation-state/engine.js new-version --project projects/<slug> --stage assessment --file <P>/docs/<slug>-assessment-v1.md`. The engine refuses until the interview is complete. Summarize complexity, blockers and the decisions taken for the user. Approval is recorded by `/migrate-c7-to-c8`.
13. Revise when the person asks for changes or the inventory changes: add and ask any new question first (adding one reopens the interview), then write `-assessment-v2.md` (never overwrite v1) with a *Changes since vN-1* list, update `openItems[]` statuses, register with `new-version`.

## Finding handling classes
| Class | Meaning | Categories |
|---|---|---|
| Automatic | converter fixes; reviewer confirms | `attribute-removed`, `namespace`, `user-task`, `script-feel`, `juel-simple`, `job-type-derived`, `dmn-namespace`, `dmn-type`, `timer`, `multi-instance`, `call-activity-mapping` |
| Stage work | known recipe, later stage, no question | `conditional-flow`, `execution-listener`, `task-listener`, `script-to-worker`, `field-injection`, `form-generated`, `form-camunda`, `decision-result-mapping`, `dmn-expression-language`, `job-type-collision` |
| Decision needed | cannot proceed without the user | every BLOCKER; `message-correlation` (unknown key), `initiator`, `business-key`, `transaction-boundary`, `form-expression`, `dmn-hit-policy`, `call-activity-unsupported`, `error-code-variable`, `java-serialized-variable`, `incident-handler`, `engine-plugin`, `execution-listener-unsupported`, `http-topology` |

`juel-method-call` and `juel-execution-access` are stage work when a whitelisted rewrite exists (juel-to-feel), else decision needed.
Owners: models = c7-bpmn-conversion, c7-dmn-conversion, juel-to-feel; forms = c7-forms-migration; code = the code stages; tests = c7-test-to-cpt. The stage numbers are in migrate-pipeline.

## Done when
- `check-staleness` exits 0, and `python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug> --no-evidence` row 1 says "C7 input untouched".
- Every incompleteness in the C7 input was asked once and answered or recorded as an open item; nothing was changed in C7.
- Every BLOCKER has an `openItems[]` entry and a row under *Blockers*; every decision has a `D-n` and the person's recorded answer (`plan_interview.py complete` succeeded).
- Every finding category has an owner and handling class; every executable process has a complexity label with breakdown.
- The document matches the template (step 11) and `new-version` accepted it.
- `docs:inventory` and `ci:inventory` were reviewed and `readiness.docsCiReviewed` is `true` in the bindings (readiness refuses otherwise).

Also report when present: `has.incidentHandler`, `has.processEnginePlugin`, `has.startEventStartListener`, `has.eventualConsistencyQueries` (one open item per call site), test `migrationClass` rows, call-activity `businessKeyIntent`, `timer-deployment` findings.
