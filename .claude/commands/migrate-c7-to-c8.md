---
description: Migrate a Camunda 7 project or BPMN/DMN files to a reviewed Camunda 8 starting point (approval-gated pipeline; then offers data migration, deployment and an outcome report)
argument-hint: "<path to C7 project or models> [--target <version>] [--auto] [--optimize] [--name \"Solution name\"] | --resume <slug> [--stage <n>]"
allowed-tools: Read, Write, Edit, Glob, Grep, Bash(python .claude/skills/migrate-pipeline/scripts/*), Bash(python .claude/skills/c7-*/scripts/*), Bash(python .claude/skills/c8-*/scripts/*), Bash(python .claude/skills/juel-to-feel/scripts/*), Bash(python .claude/skills/orkest-core/scripts/plan_interview.py *), Bash(node .claude/skills/orkest-core/scripts/generation-state/engine.js *), Bash(node .claude/skills/migrate-pipeline/scripts/viewer/*), Bash(c8ctl *), Bash(mvn -q *), Bash(mvn -B *), Bash(mvn test *), Bash(java -version), Bash(java -jar projects/*), Bash(curl *http://localhost*), Bash(curl *http://127.0.0.1*), Bash(mkdir *)
---

# /migrate-c7-to-c8

Arguments: `$ARGUMENTS`

> **Accelerator, not production tooling.** This command speeds up a Camunda 7 → 8 migration and shows evidence for each step; it does not certify the result. Tell the user at the start and again in the final summary: checks cover only the scenarios provided; correlation keys, DMN hit policies, untranslatable JUEL, form strategy, review of every ported Java class, target platform, cutover, data migration, deployment and security mapping remain the user's decisions (each runs only after the user's own recorded approval); output is a reviewed starting point, not deployable as-is. Never describe a green gate as proof the migration is correct.

Run the migration pipeline defined below, stage by stage, exactly as written.

@.claude/skills/migrate-pipeline/SKILL.md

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
