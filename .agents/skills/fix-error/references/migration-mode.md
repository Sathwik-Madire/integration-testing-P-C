# Fixing errors in a migrated Camunda 8 solution

Loaded when a gate, deploy, test or run fails during `/migrate-c7-to-c8` (`.claude/skills/migrate-pipeline`).

`<REST base>` is the REST API address in `.claude/docs/env-c8run.md` (ends with `/`); `<local profile>` is the c8ctl profile of the local cluster (`camunda-c8ctl` skill).

Goal: name the failing element or rule, apply the smallest faithful fix, re-run the failing command. Fixes are proposals for a reviewed draft: anything that changes business behaviour is an open item for the user, never a silent redesign.

## Steps

1. **Run the detectors** (they print the element id and the rule): `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project projects/<slug>`, then `python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug> --no-evidence`. Expect exit 0; otherwise match a row below.
2. **Runtime errors**: cluster `c8ctl get topology`; incidents `c8ctl search inc --profile=<local profile>`; the app log is the output of the process that runs the app.
3. **Match the symptom** in the tables, run its Diagnose command, apply the Fix.
4. **Re-run** the failing command, then the quality gate and `migration_check.py`. Record the resolution in `projects/<slug>/migration/<slug>-migration-bindings.json` (`findingResolutions[]`).
5. No row matches: do not invent a fix. Add an open item to the bindings file and tell the user.

## Camunda 7 leftovers (model and code)

| Symptom | Cause | Diagnose | Fix |
|---|---|---|---|
| `C7_ATTRIBUTE` `camunda:* attribute on <element>` | the converter left a C7 attribute | quality gate output | `c7-bpmn-conversion`; edit only `projects/<slug>/resources/*` |
| Deploy FEEL parse error, `${` in a value | untranslated JUEL | search the resources folder for `${` | `juel-to-feel`; untranslatable = open item for the user |
| Deploy: "Must have exactly one 'zeebe:taskDefinition'" | job element without a job type | gate output | add `zeebe:taskDefinition type` (`.claude/standards/migration.md` section 3) |
| Deploy: "Must have exactly one 'zeebe:subscription'" | message catch without a correlation key | gate output | `python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project projects/<slug> set-correlation --message <name> --key "=<var>"`; the KEY is a user decision |
| Job never activated, no incident | the BPMN job type differs from `@JobWorker(type=...)` | search `app/src` for `JobWorker`; `migration_query.py ... job-types` | make them equal (case-sensitive) |
| User task `camunda:formKey` / form not found | form not generated or relinked | `python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project projects/<slug> status` | `c7-forms-migration`; embedded or external form = user decision |
| Serialization errors on variables | C7 Java object variables | `code_gate` finding `java-serialized-variable` | convert to JSON or primitives |
| Task-listener `setVariable` lost | task listener jobs cannot return variables | `c7-delegate-to-worker` (variables, errors, listeners) | send the variables in the completion payload; open item for the caller |
| Variables of a `bpmnError` missing after the boundary event | error variables live in the catching event's scope | `code_gate` "bpmnError carries variables" | `python .claude/skills/c7-bpmn-conversion/scripts/fix_models.py --project projects/<slug> map-error-variables --error <code> --vars a,b` |
| A fix in `resources/` has no effect in the app | stale model copy in `app/src/main/resources/camunda/` | compare file times | `python .claude/skills/c8-worker-app/scripts/generate_app.py --project projects/<slug>` (refreshes the copy, never overwrites workers), rebuild, restart |

## Runtime symptoms

| Symptom | Likely cause | Diagnose | Fix |
|---|---|---|---|
| Incident `JOB_NO_RETRIES` | the worker threw, or there is no worker for the type | `c8ctl search inc --profile=<local profile>`; the app log | fix the code, rebuild and restart, `c8ctl resolve inc <key> --profile=<local profile>` |
| Incident `UNHANDLED_ERROR_EVENT` | a worker threw a BPMN error nobody catches | the incident message names the code | add the boundary error event with that code (a model change = user review) |
| Incident `EXTRACT_VALUE_ERROR` / `CONDITION_ERROR` | missing variable or wrong FEEL | the incident element id; the worker outputs | fix the expression or the worker output; DMN result shape: `c7-dmn-conversion` |
| Incident `CALLED_DECISION_ERROR` / `CALLED_ELEMENT_ERROR` | decision or process not deployed | list `projects/<slug>/resources` | deploy all of `resources/` (`runtime_smoke.py --deploy`) |
| Instance waits at a message | the correlation key differs from the publisher's | search the resources folder for `correlationKey` | align with `newPublishMessageCommand` |
| Deploy rejected, "unsupported element" | complex gateway, transaction, cancel, standard loop | gate output | a redesign is a BLOCKER: ask the user |
| App: `Connection refused` on the gRPC or REST address of `.claude/docs/env-c8run.md` | the cluster is down | the topology call above | `start`, migration mode |
| App: its port is in use | an old app is still running | find the holder with the operating system's own tool | the user stops it (the guard refuses `kill`), or start the app with `--server.port=<free port>` |
| App fails at start with a metrics or Micrometer error | UNVERIFIED: the Spring Boot 3 starter may need a newer Micrometer; check the starter's getting-started page with `camunda-docs` | `<mvn> -f projects/<slug>/app/pom.xml dependency:tree`, look for micrometer | align the versions or disable metrics; normally not hit on the stack of the target version's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` |
| Jobs never activated | wrong `camunda.client.*` keys, worker disabled | `.claude/standards/migration-implementation.md` section 5; the app log line `Starting job worker: ... with type X` | fix the keys |
| CPT: cluster not answering | Camunda 8 Run is not running, or `application-cpt.yaml` points at another address | the topology call above | start Camunda 8 Run (skill `start`); otherwise report "cpt not run" |

## Done when

- The failing command now exits 0 (or the instance completes with no incident).
- `migration_quality_gate.py` and `migration_check.py` still exit 0.
- Each fix is recorded in the bindings file; each user decision is listed as an open item.
