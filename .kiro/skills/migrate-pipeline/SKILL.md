---
name: migrate-pipeline
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema (scripts/requirements.txt) and Node.js. The code and runtime stages also need Java and Maven for the migrated app, c8ctl and a local Camunda 8 Run cluster; the process tests run against that cluster (no Docker).
description: Runs the approval-gated Camunda 7 to 8 migration as a stage runbook (Stages 0-9, Finish), loaded by /migrate-c7-to-c8. Use when asked to migrate or upgrade a Camunda 7 project or models to Camunda 8, or resuming one. Not for single errors (use fix-error) or BRD builds (use camunda-e2e-pipeline).
argument-hint: "<path to C7 project or models> [--target <version>] [--auto]"
user-invocable: false
---

# Camunda 7 to 8 migration pipeline

## When to use this skill

Use this skill when the user asks to migrate, convert or upgrade a Camunda 7 project, BPMN or DMN to Camunda 8, or resumes such a migration. Optimize is optional after Stage 9 Readiness.

Not for fixing a single error (fix-error), reporting status (migrate-status) or building a new process from a BRD (camunda-e2e-pipeline).

**Accelerator note:** this pipeline produces a reviewed FIRST DRAFT of a C8 solution and lists what a human must decide. Gates show which checks ran and passed; they do not prove the migration correct. It is not production tooling.

Run it through `/migrate-c7-to-c8`: the command carries argument handling (`--target`, `--auto`, `--resume`, `--optimize`, `--stage`) and the allowed tools; this skill is the runbook it embeds. Stages are numbered 0 to 9, followed by Finish; the optional `c8-optimize` step runs after Stage 9 and is not a numbered stage. Contracts: `docs/migration-architecture.md`, `.claude/standards/migration.md`.

Per-stage commands, expected results and failure handling: [references/stage-details.md](references/stage-details.md). Read the section of the current stage after its receipt (below) and before any command of that stage.

## Start of every stage

1. Run `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <inv> --bindings <b> stage-skills --stage <stage> --receipt` (`<stage>` = an engine stage id from the table).
2. Invoke every skill it lists with the Skill tool, one call each, before other work in the stage. Never work from memory of a skill and never skip a conditional skill the command marks on (a project with a `.dmn` file calls `c7-dmn-conversion` and `camunda-dmn` in `models`). The engine refuses to approve or complete the stage without the receipt file the command writes.
3. Print the receipt: stage, skills invoked, skills not needed, standards.

`E <command>` below is `node .claude/skills/orkest-core/scripts/generation-state/engine.js <command>`.

## Stages

| # | Stage (engine id) | Gate | Next skills |
|---|---|---|---|
| 0 | Bootstrap, intake and preflight | none | c7-intake, c7-assessment |
| 0b | Graph (`inventory-graph`) | `graph_gate.py` exit 0 (run by `E complete`), no approval | none: deterministic |
| 1 | Assessment (`assessment`) | approval | c7-assessment, c7-bpmn-conversion |
| 2 | Models (`models`) | quality gate with `--lint`, `unresolved` exit 0, approval | c7-bpmn-conversion, c7-dmn-conversion, juel-to-feel, view-process |
| 3 | Forms (`forms`; skip when `has.forms=false`) | quality gate, nothing pending, approval | c7-forms-migration |
| 4 | Code plan (`code-plan`) | `delegate_options.py pending` exit 0 (the person chose worker, connector or custom connector per delegate), then approval | c7-delegate-to-worker, c7-api-to-camundaclient |
| 5 | Code migration (`code-migration`) | `code_gate.py` and `dead_code.py` report nothing unresolved; `secrets_plan.py status` exit 0 and `scan` exit 0 | c8-worker-app, c7-delegate-to-worker, c7-api-to-camundaclient |
| 6 | Test migration (`test-migration`) | CPT suite green, path coverage; two identical runs, freeze, mock approvals recorded (`cpt_safeguards.py`); `verification.py gate` exit 0 (static review clean, every path of every converted BPMN has a scenario, no failed test) | c7-test-to-cpt |
| 7 | Parity | `migration_check.py` exit 0 | fix-error on failure |
| 8 | Runtime | `runtime_smoke.py --deploy` exit 0 | start, camunda-process-mgmt |
| 9 | Readiness (`readiness`, mandatory, last) | `E complete` accepted only when READY | c8-optimize (optional, only with `--optimize`) |
| F | Finish (mandatory, also with `--auto`) | `MIGRATION_REPORT.md`, data-migration plan and a current `MIGRATION_OUTCOME_REPORT.md` exist; data migration and deployment offered | c7-data-migration, c7-outcome-report, c8-deploy; then optional c7-remediation |

## Rules for the whole run

- The C7 input and `projects/<slug>/c7-source/` are read-only (`migration_check` row 1 fails if the input changes). All output goes under `projects/<slug>/`.
- Incomplete C7 input: ask the user once (batched, with your proposed assumption per gap), record the answers in the bindings, then write the C8 side directly. Never edit, complete or add files in the C7 folder.
- Faithful change only: preserve process, element and decision ids, message names, error codes, variable names and BPMN DI. Never redesign.
- Never guess a mapping. Record every gap as a finding resolution or an open item in the bindings file and in `MIGRATION_REPORT.md`.
- Document stages end with `E new-version` and a stop for explicit approval (unless `--auto`). Silence or a question is not approval.
- A BLOCKER finding, a pending embedded-form decision or a failed gate always stops the run, even with `--auto`.
- Report only results of commands run in this session. A non-zero exit means the step is not done: read the output, fix the cause (`fix-error`), rerun, and stop after three failed rounds on the same check with an open item.
- User decisions (never decide yourself): correlation keys, DMN hit policies, untranslatable JUEL, embedded or external form strategy, stub acceptance, cutover, data migration and deployment.
- Studio draws the Graph stage and the last stage's migration report from the inventory and step files; never write a separate summary for them.
- Data migration and deployment are OFFERED at Finish from the `c7-intake` answers, never assumed, never implied by `--auto`. Each runs only after the user's own recorded approval (`c7-data-migration` Part 2, `c8-deploy`); credentials only through environment variables or a local-only file.
- Versions, ports and tool defaults come from `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (the `migration` block of the target row), the bindings `meta.target` and the tools' own defaults; never write one into a project file by hand.
- The pipeline never downloads anything during a run: a person runs `python .claude/skills/c7-data-migration/scripts/fetch_converter.py --target <t> --confirm-download` first (`--component data-migrator` or `recipes` for the other official tools). Engine and cluster addresses of the runtime checks must be local; only `c8-deploy` (`.claude/skills/c8-deploy/scripts/deploy_cluster.py`) targets a cluster the user chooses, after the user types its approval phrase. The official Data Migrator runs only in `c7-data-migration` Part 2 (`.claude/skills/c7-data-migration/scripts/data_migrate.py`), rehearsal on a database copy first, then a second approval for production. Permissions, network calls and risks: `docs/migration-risks.md`; per-skill reconciliation: `docs/migration-skills-reconciliation.md`.

## Done when

- `E status --project projects/<slug>` shows every stage complete, approved or skipped, readiness complete.
- `python .claude/skills/migrate-pipeline/scripts/readiness.py --project projects/<slug>` exits 0.
- `projects/<slug>/MIGRATION_REPORT.md` and the data-migration plan exist and list all open items and stub workers.
- `python .claude/skills/c7-outcome-report/scripts/outcome_report.py --project projects/<slug> check` prints `OK` (the outcome report is current).
