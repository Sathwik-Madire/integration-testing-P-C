---
name: migrate-status
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema and Node.js; the live health lines need c8ctl and a local Camunda 8 cluster or app to report on.
description: Reports where a Camunda 7 to 8 migration stands in one read-only table: stages, findings, stub workers, readiness, live health. Use when asked for status, progress or what is left of a migration. Not for running or fixing gates (use migrate-pipeline, fix-error).
argument-hint: "<slug>"
---

# /migrate-status $ARGUMENTS

Goal: one table whose every cell comes from a command run now or a result file on disk. Slug from `$ARGUMENTS`, else the single directory under `projects/` that contains `migration/*-c7-inventory.json`; several candidates: ask which. Nothing is modified.

## Steps

1. Stages: `node .claude/skills/orkest-core/scripts/generation-state/engine.js status --project projects/<slug>`. One row per stage (assessment to readiness) with its state.
2. Open items: `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory projects/<slug>/migration/<slug>-c7-inventory.json --bindings projects/<slug>/migration/<slug>-migration-bindings.json unresolved` (exit 0 prints `GATE PASSED`; exit 1 lists the unresolved findings and blocked items), then the same with `job-types` (each `stub` row is a worker that still needs business logic).
3. Forms, when the project has any: `python .claude/skills/c7-forms-migration/scripts/convert_forms.py --project projects/<slug> status`.
4. Readiness: `python .claude/skills/migrate-pipeline/scripts/readiness.py --project projects/<slug>`. One `check:state` row per check (quality_gate, bpmnlint, parity, code_gate, dead_code, cpt, runtime, open_items, stubs, docs_ci_reviewed, class_dispositions), then `READY` (exit 0) or `NOT READY` (exit 1). A state is `ok`, `failed`, `stale` (resources or app changed after the run) or `missing`.
5. Result files, `not run` when absent: `projects/<slug>/migration/<slug>-quality-gate.json`, `<slug>-parity-report.jsonl`, `<slug>-runtime-evidence.json`, `<slug>-test-safeguards.json`, `<slug>-data-migration-state.json` and `-result.json`, `<slug>-deployment-result.json`. Outcome report: `python .claude/skills/c7-outcome-report/scripts/outcome_report.py --project projects/<slug> check` (read-only: `OK`, `STALE` or `MISSING`).
6. Live health, only when the user asked for it or a runtime row is not ok:
   - Cluster: `c8ctl get topology` (or request `<rest-address>/v2/topology`); `rest-address` is the default in `projects/<slug>/app/src/test/resources/application-cpt.yaml`.
   - App: the same against `http://localhost:<server.port>/actuator/health`, with `server.port` from `projects/<slug>/app/src/main/resources/application.yaml`; only when the app has actuator.
   - A refused connection or timeout is `down`.

A command that exits non-zero or a missing file is a cell value (`error: <first line>` or `not run`), not a reason to stop.

## Output

| Item | Status | Evidence (command or file) |
|---|---|---|
| each engine stage | not_started, in_progress, approved, complete, skipped or stale | step 1 |
| each readiness row | ok, failed, stale or missing | step 4 |
| cluster, app | up (200) or down | step 6 |

Then list the blocking items (unresolved findings, stub job types, readiness rows not ok) with the next skill: gates and stages `migrate-pipeline`, runtime `start`, failures `fix-error`.

## Done when

- The table was printed and every cell traces to a command output or file.
- Nothing was modified: no gate re-run, no state change.
