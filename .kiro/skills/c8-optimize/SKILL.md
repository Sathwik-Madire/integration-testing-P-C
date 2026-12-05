---
name: c8-optimize
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema (.claude/skills/migrate-pipeline/scripts/requirements.txt) and Node.js. Re-verification needs Java and Maven for the migrated app (versions of the target row in .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json).
description: Proposes opt-in Camunda 8 simplifications of a migrated project with optimize.py (script tasks to FEEL, call activity mappings). Use when the user passes --optimize or asks to simplify after a green migration. Not for faithful migration stages (use migrate-pipeline) or gate failures (use fix-error).
argument-hint: "<slug>"
---

# C8 optimization (opt-in)

Goal: list possible C8-native simplifications; the user picks. The migration is faithful by default and never redesigns. Stage placement: `migrate-pipeline` (optional, after readiness). Run through `/migrate-c7-to-c8 ... --optimize` or on an explicit user request.

Inputs: `projects/<slug>/resources/*.bpmn`. Output: none by default (proposals); an approved edit changes `projects/<slug>/resources/*`.

## Steps

1. `python .claude/skills/c8-optimize/scripts/optimize.py --project projects/<slug> --list` (the default action; never modifies files). It prints, per suggestion, a line `OPT-<rule>-<elementId>`, element id, rule, equivalence, docs URL, then the rationale and risk lines; or `No optimization suggestions.` Exit 0 in both cases; a missing resources folder also yields no suggestions.
2. Present each suggestion with its docs URL and risk. Require explicit approval per suggestion: no blanket approval, no `--auto`.
3. For an approved suggestion edit the model by hand. `--apply <id> --approve` is not a transformation: it exits 1 (`ERROR: ...`) for an unknown id, without `--approve`, and for every known id (no rule is provably equivalent). Confirm FEEL and mapping details with the `camunda-docs` skill, then `python .claude/skills/c8-worker-app/scripts/generate_app.py --project projects/<slug>` to refresh the app's model copy.
4. Re-verify in order, and revert the edit if any step regresses:
   1. `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project projects/<slug> --lint`
   2. `python .claude/skills/migrate-pipeline/scripts/migration_check.py --project projects/<slug>`
   3. `python .claude/skills/migrate-pipeline/scripts/runtime_smoke.py --project projects/<slug> --deploy` (add `--baseline projects/<slug>/migration/<slug>-c7-baseline.json` when that file exists; needs the cluster and app from skill `start`)
   4. the CPT suite (`c7-test-to-cpt`, step 10)
5. Record accepted and rejected suggestions in `MIGRATION_REPORT.md`.

## Rules

Both rules are `behavioural` (the BPMN alone cannot prove equivalence):
- `script-task-to-feel`: a script task with a `zeebe:taskDefinition` and no `zeebe:script` can instead carry a `zeebe:script` FEEL expression with `resultVariable`, evaluated by the engine without a worker. The script body must be re-expressed in FEEL by hand.
- `call-activity-scoped-mappings`: a call activity with `propagateAllChildVariables` true and no output mappings gets output mappings so only the mapped child variables return. Which variables the parent reads cannot be derived from the BPMN.

## Done when

- Every suggestion has a recorded verdict (accepted, rejected or deferred) by the user.
- For each accepted one, all commands of step 4 passed after the edit.
- `python .claude/skills/migrate-pipeline/scripts/readiness.py --project projects/<slug>` still exits 0.
