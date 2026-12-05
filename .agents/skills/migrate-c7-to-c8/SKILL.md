---
name: migrate-c7-to-c8
description: "Migrate a Camunda 7 project or BPMN/DMN files to a reviewed Camunda 8 starting point (approval-gated pipeline; then offers data migration, deployment and an outcome report)"
disable-model-invocation: true
triggers: [user]
---

# /migrate-c7-to-c8

Arguments: the user's arguments

> **Accelerator, not production tooling.** This command speeds up a Camunda 7 → 8 migration and shows evidence for each step; it does not certify the result. Tell the user at the start and again in the final summary: checks cover only the scenarios provided; correlation keys, DMN hit policies, untranslatable JUEL, form strategy, review of every ported Java class, target platform, cutover, data migration, deployment and security mapping remain the user's decisions (each runs only after the user's own recorded approval); output is a reviewed starting point, not deployable as-is. Never describe a green gate as proof the migration is correct.

Run the migration pipeline defined below, stage by stage, exactly as written.

Read `.agents/skills/migrate-pipeline/SKILL.md` and follow it exactly.

## Argument handling

- **Path** (directory or `.bpmn`/`.dmn` file): the Camunda 7 input. Read-only: never modify, complete or add files there. If something in it is incomplete, ask the user one batched question, record the answers, then write the C8 output directly under `projects/<slug>/`.
- `--target`: Camunda 8 version, one of the versions `engine.js` lists for the migration engine (default: `default` in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`). Pass it to the state engine as `--engine-version` and to every tool as `--target`.
- `--auto`: do not stop for approval at document gates; record each approval with `--note auto`. Still stop on any BLOCKER finding, pending form decision, or failed gate. It never answers the planning interview (`.claude/standards/plan-interview.md`): every question is still put to the person.
- `--name`: solution name when it cannot be derived from `pom.xml` or the process.
- `--resume <slug>`: run `node .claude/skills/orkest-core/scripts/generation-state/engine.js status --project projects/<slug>` and continue at the first stage that is not approved/complete/skipped (regenerate `stale` stages first).
- Finish always ends with `MIGRATION_OUTCOME_REPORT.md` (what is converted, partial, not converted, what to review) next to `MIGRATION_REPORT.md`, and offers a remediation plan for the unfinished parts, data migration and deployment. Tell the user at the start that both are offered at the end and need credentials only through environment variables or a local-only file, never in chat.
- `--optimize`: opt-in step after readiness (see migrate-pipeline for where it sits) after a green migration: run the `c8-optimize` skill (proposals only, per-suggestion user approval, full re-verification). Never implied by `--auto`.
- `--stage <n>`: run only stage n, after `check-gate` confirms its gate is open.
- No arguments: ask for the Camunda 7 project path.
