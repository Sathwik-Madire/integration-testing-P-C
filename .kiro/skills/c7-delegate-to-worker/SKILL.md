---
name: c7-delegate-to-worker
license: Proprietary
compatibility: Requires Java and Maven for the migrated app (versions of the target row in .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json) and Python 3 with lxml and jsonschema.
description: Converts Camunda 7 JavaDelegates, external task handlers and listeners to Camunda 8 @JobWorker classes, or stub workers for BPMN-only input. Use when in the code-migration stage of /migrate-c7-to-c8. Not for RuntimeService call sites (use c7-api-to-camundaclient).
argument-hint: "<slug> [--job-type <type>] [--stub-only]"
---

# C7 delegate to C8 job worker

Goal: every job type in the converted models gets one `@JobWorker` (ported logic or a marked stub); a human decides what the steps flag. Run through `/migrate-c7-to-c8` (stage rules: `migrate-pipeline`). `$ARGUMENTS`: `<slug>` required; `--job-type` limits to one type; `--stub-only` forces case I.

Inputs: `projects/<slug>/resources/*.bpmn`, `projects/<slug>/c7-source/`, `projects/<slug>/migration/<slug>-migration-bindings.json` and `<slug>-c7-inventory.json`, `projects/<slug>/app/` (missing: run `c8-worker-app` first).
Outputs: `app/src/main/java/.../worker/<JobTypePascal>Worker.java`, `service/*.java` (pure logic), updated `jobTypeBindings[]` and `openItems[]`, worker unit tests.
Rules: `.claude/standards/migration.md` sections 3, 5.3, 5.10, 5.11, 6 and `.claude/standards/migration-implementation.md` sections 2, 3, 8.2. Never change a job type, variable name or error code: the models fix them.

References, read when the step needs them:
- [references/mapping-table.md](references/mapping-table.md): code for every case in step 2 and the variable and error rows of step 3.
- [references/dispatcher-pattern.md](references/dispatcher-pattern.md): case D, one job type shared by several elements.
- [references/openrewrite.md](references/openrewrite.md): optional first pass with the official OpenRewrite recipes (ask in `c7-intake`; never a substitute for the checks below).

## Step 0. Ask the person, once per delegate: worker, connector or custom connector?

Camunda 7 has no connectors, so each Java delegate or external-task handler can become a job worker, a ready-made connector (Camunda built-in, Orkest library, Camunda Hub or Marketplace) or a custom connector. The person decides; you never do, and never write a worker or bind a connector for a delegate before the answer exists.

1. `python .claude/skills/c7-delegate-to-worker/scripts/delegate_options.py --project projects/<slug> analyze`: classifies every delegate as clean, needs-refactor or needs-redesign from the C7 source, names the outside systems it appears to call, and writes `migration/<slug>-delegate-analysis.json`. Listeners are never asked (a connector cannot be a listener).
2. In Orkest AI Studio the person sees one card per delegate in the chat: the class and its reasons, a recommendation, the matching connectors from each source, and the buttons Use a job worker, Build a custom connector for me and Interim: Camunda 7 Adapter. Tell the person the card is waiting, then run `python .claude/skills/c7-delegate-to-worker/scripts/delegate_options.py --project projects/<slug> pending` until it exits 0. Exit 3 = `AWAITING-CHOICE`: stop and wait. Exit 1 = the record is not Studio's (forged or unreadable): ask the person to choose again.
3. Without Studio (a terminal run): run `show`, then ask one question per delegate (or one for several identical delegates) with this shape, a recommended default and the choice to defer:
   `Delegate: <class> (<element>) | Class: <clean/needs-refactor/needs-redesign> (<reasons>) | A. Job worker | B. Connector: <candidates from c8ctl element-template search> | C. Custom connector | D. Interim Camunda 7 Adapter | Recommended: <recommended>`
   Record the person's answer with `delegate_options.py ... record --class <fqcn> --decision <worker|connector|custom|adapter|agent> [--template-id <id>] --note "<their words>"`. Never record a decision the person did not make.
4. `python .claude/skills/c7-delegate-to-worker/scripts/delegate_options.py --project projects/<slug> apply` copies the verified answers into `bindings.delegateDecisions[]` and prints what each one means. Then, per decision:

| Decision | Do |
|---|---|
| `worker` | write the `@JobWorker` (steps 1 to 3 below) |
| `connector` | no worker: bind the chosen template in the BPMN with `camunda-connectors` (template id and version exactly as recorded), set the job type binding status `connector`, map secrets as `{{secrets.NAME}}` |
| `custom` | no worker yet: build the connector with `camunda-connectors-development` (Path A JSON template for a plain HTTP call, Path B Java SDK otherwise), then bind it; tell the person what was built |
| `adapter` | interim bridge only: job type `camunda-7-adapter`, record it as Partial with an `openItems[]` entry "remove the adapter" and never describe the delegate as migrated |
| `agent` | choose by the rules in `camunda-development`, write the reason into the bindings and tell the person |

A `needs-redesign` delegate is reported as partial whatever the decision, with an open item for the redesign. An inbound trigger (webhook, polling, subscription) is a connector by nature: record an open item, no worker. `c8ctl` missing: skip the template search and say so.

## Step 1. List the job types without a worker

1. `python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug> --no-evidence`: note the messages of directions 5 and 6 (job type and `@JobWorker`). Alternatively list `jobTypeBindings[]` whose `status` is not `implemented`.
2. Parse `resources/*.bpmn` namespace-aware for every `zeebe:taskDefinition/@type`, `zeebe:executionListener/@type` and `zeebe:taskListener/@type`, with element ids and headers (`c7Expression`, `resultVariable`, `c7Script`). Skip connector types.
3. Join with the bindings (`c7Implementation`, `c7Reference`) using `migration_query.py --inventory <inv> --bindings <b> java` (add `--role java-delegate`, or `findings --category job-type-collision`).

Done when: one row per job type exists. A row with no Java source and no stub is case I.

## Step 2. Classify each job type (first match wins), then transform

| Case | Evidence | Do |
|---|---|---|
| A. Delegate class | `c7Implementation=class` | mapping-table section 1 |
| B. Delegate bean | `delegateExpression`, bean is a `java-delegate` | section 1 |
| C. Expression, one per type | `expression`, one distinct `c7Expression` | section 2 |
| D. Expression or field, collapsed | several `(header,value)` on one type (`job-type-collision`) | dispatcher-pattern.md; ONE worker, never one per element |
| E. External task | `external-topic`, `topic:<T>` | section 4 |
| F. Execution listener | `zeebe:executionListener` | section 5 |
| G. Task listener | `zeebe:taskListener` | section 6 |
| H. Script task | type `script-<processId>-<elementId>`, header `c7Script` | section 9 |
| I. No Java | BPMN-only, or class/bean/topic absent from `c7-source/` | stub, step 2b |

For A to H:
1. Run the transaction and idempotency check below on the C7 class.
2. Create or replace `worker/<JobTypePascal>Worker.java`: a `@Component` with one `@JobWorker(type = "<exact job type>")` method; the delegate body moves to `service/` (no Camunda types). Keep the C7 class until the worker compiles and its test passes; list deletion candidates in `MIGRATION_REPORT.md`, never delete code a C7 test or other caller still uses.
3. Write one unit test per worker: outputs, each BPMN error code, a transient failure, an absent optional input.

**Transaction and idempotency check** (per delegate):
1. Trace the paths to the element and cut them into C7 command segments (wait states and `camunda:asyncBefore` start a segment before the element, `asyncAfter` after; original attributes are in the inventory node `attributes`).
2. List what a C7 exception rolled back in the delegate's segment (a preceding user-task completion, process start, synchronous predecessors' writes, variables).
3. Look for `@Transactional`, `TransactionSynchronizationManager`, `SecurityContextHolder`, `ThreadLocal`, `IdentityService.getCurrentAuthentication()` and direct engine calls.

| Evidence | Action |
|---|---|
| No path or boundary resolvable | open item and finding `transaction-boundary` (TASK); do not transform; ask the user |
| Rolled-back effects shared with the segment | record as NOT preserved; the user chooses retries plus incident, BPMN error or compensation, or a manual step; log in `MIGRATION_REPORT.md` and `findingResolutions[]` |
| Relies on the engine thread's transaction or security context | record NOT preserved; the user chooses a worker-side `@Transactional` service, a technical user, identity as a variable, or a refactor |
| None | passes; per side effect pick an idempotency key (`@JobKey` or business id) or check-before-write, noted in the worker Javadoc; if the downstream offers neither, a TASK with the duplicate-execution risk |

Never call the result "equivalent synchronous behavior". With `--auto` an undecided check is a blocker.

**2b. Case I stub** (one runnable class per job type):
- Set `stubOutputs[<jobType>]` in the bindings to the declared outputs (`resultVariable`, `zeebe:output` sources, variables read downstream that nothing produces). Values: the `complete-job` variables of the first `testScenarios[].steps[]`, else a typed placeholder (`true`, `0`, `"STUB"`, `null`).
- Run `python .claude/skills/c8-worker-app/scripts/generate_app.py --project projects/<slug>`: for each job type with status `planned` or `stub` it writes `worker/<JobTypePascal>Worker.java` (marker `STUB for job type "<t>"`, a `handle()` that returns `stubOutputs`, logs the type name only) and sets `status: "stub"`. It never overwrites an existing worker.
- A stub never throws BPMN errors. Add the open item "Implement business logic for job type X" and a TASK line in `MIGRATION_REPORT.md`. Whether parity accepts stubs is decided by `migration_check.py --require-no-stubs`, not here.

## Step 3. Variables, errors, listeners

Apply while writing; row-by-row code is in mapping-table sections 3, 7 and 8.
- Variables in: always `@Variable(name = "x")`, never unnamed. Out: the returned map. The business key is not on the job: it must be a process variable (TASK `business-key`).
- Field injection: the converter already wrote `zeebe:input target="<field>"`; read it with `@Variable(name = "<field>")` and delete the `Expression` field.
- Errors: `CamundaError.bpmnError(code, msg[, vars])` with the same code; `CamundaError.jobError(msg, vars, retries, Duration)` for transient failures. Never `RuntimeException` for modelled outcomes.
- BPMN error with variables: they land in the catching boundary event's scope and vanish. List EVERY variable set before the throw, then:
  1. `python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project projects/<slug> map-error-variables --error <CODE> --vars a,b,c`
  2. `python .claude/skills/c8-worker-app/scripts/generate_app.py --project projects/<slug>` (the only step that copies models into the app; it never overwrites existing Java, so delete `Application.java` first to regenerate it), then rebuild.
- Execution listeners can return variables; one job type serves start and end (`job.getListenerEventType()`, `job.getElementId()`).
- Task listeners cannot return variables (camunda/camunda#23702): validation only.
  - Use `autoComplete = false` and deny with `withResult(r -> r.forUserTask().deny(true).deniedReason(..))`: the completion call returns 409, the task stays open, no incident. Do not use `jobError`.
  - Variables the C7 listener set go into the user-task completion payload: one `openItems[]` entry per variable.
  - The `completing` job sees the payload through `job.getVariablesAsMap()`; check the type yourself so a wrong type is denied. `timeout` listeners: TASK.
- Engine access inside the delegate (`RuntimeService` and the like): move it to `client/` with `c7-api-to-camundaclient` and add the eventual-consistency open item.
- External tasks: also remove the C7 external-task client dependency and `camunda.bpm.client.*`.
- Scenario fixtures built on `String.hashCode()` scores: compute them first (Java `%` truncates toward zero).

## Step 4. Update bindings

Per job type set `jobTypeBindings[]`: `workerClass`, `workerMethod`, `status: "implemented"` (`"stub"` for case I). Record each resolved finding in `findingResolutions[]` and each user decision in `MIGRATION_REPORT.md`.

## Step 5. Verify and repeat

1. `python .claude/skills/c7-delegate-to-worker/scripts/code_gate.py --project projects/<slug>`: exit 0 = compile, package, jar start with one "Starting job worker ... type <t>" line per job type, static checks pass. Exit 1 names the failing check (for example unnamed `@Variable`, duplicate type). Fix with `/fix-error`, rerun.
2. `python .claude/skills/c7-delegate-to-worker/scripts/dead_code.py --project projects/<slug>`: exit 0 = nothing to review; exit 1 = review the lists (`unusedBeans`, `unusedServiceMethods`, `stubWorkers`); exit 2 = invalid bindings `deadCode.allow`. Remove or wire the flagged class and rerun. `deletionCandidates` are C7 classes for the user to confirm, not to delete blindly.
3. `python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug> --no-evidence`: exit 0 means the job type and `@JobWorker` directions pass; exit 1 lists the errors.
4. Scan: no `@Variable` without `name`, no duplicate `@JobWorker` type, no `@JobWorker` on a class that existed in `c7-source/`.

After three failed rounds on one check, record an open item and stop.

## Gotchas

- `pending` exiting 3 is not a failure. Say once that the person's answers are needed, then stop; do not loop on it or decide for them.
- Never write or edit `requirements/<slug>-connector-choices.json`: Studio signs it and the tools refuse anything else. In a terminal run use `record` with the person's own words.
- A variable called `applicantEmail`, or a javadoc that says "sends an e-mail", is not an integration. The analysis marks such a system "name or comment only"; read the code before you accept a connector for it.
- A delegate that relies on `@Transactional` or a shared engine transaction is `needs-redesign` even when its code looks simple: C8 jobs commit separately and are delivered at least once.
- A `connector` or `custom` decision means no `@JobWorker` for that job type. Writing one anyway makes parity check direction 6 fail with an orphan worker.

## Done when

- `code_gate.py` exits 0 and `dead_code.py` shows no unused beans and only intended stubs.
- Every job type in `resources/` has a binding with `status` `implemented` or `stub` (a stub has an open item); each `transaction-boundary` finding and connector proposal is an `openItems[]` entry for the user.
- Every worker has a unit test; every BPMN error that carried variables has a `map-error-variables` mapping.
