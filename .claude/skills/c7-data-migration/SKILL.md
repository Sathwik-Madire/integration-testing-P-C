---
name: c7-data-migration
license: Proprietary
compatibility: Part 1 (the plan) needs no tool. Part 2 (running) needs Python 3 with lxml and jsonschema, Java 21 or later, the official Camunda 7 Data Migrator fetched by a person (scripts/fetch_converter.py --component data-migrator --confirm-download), a database copy and a disposable cluster for the rehearsal, and credentials in environment variables or a local-only file only.
description: |
  Plans and, with explicit human approval only, runs Camunda 7 to 8 data migration (running instances, history, identity) with the official Data Migrator. Use when asked about running instances, history, cutover or the Data Migrator. Not for model or code conversion (use c7-bpmn-conversion).
argument-hint: "<slug>"
---

# Data migration (plan, then a gated run)

## When to use this skill

- Use when the user asks about running instances, history, audit data, cutover or the Data Migrator, or when /migrate-c7-to-c8 reaches its finish step.
- Not for model or code conversion (c7-bpmn-conversion, c7-delegate-to-worker) or deploying models (c8-deploy).
- Never runs without approval records and never writes credentials to a file or log.

Goal: a reviewed plan, and, when the user chooses it, a rehearsed, reconciled run of the OFFICIAL Data Migrator. This pipeline never reimplements the migrator and never touches a database itself.

`<inv>` = `projects/<slug>/migration/<slug>-c7-inventory.json`. Tool: `python .claude/skills/c7-data-migration/scripts/data_migrate.py --project projects/<slug> <command>`.
Inputs: `<inv>`, the bindings, the assessment, the intake answers. Outputs: `docs/<slug>-data-migration-plan-v1.md`, `migration/<slug>-data-migration-{state,dryrun,result}.json`, redacted logs under `migration/data-migration-logs/`.
Read first: [references/migrator-facts.md](references/migrator-facts.md); best practices and the safety model: [references/best-practices.md](references/best-practices.md).

## Part 1: plan (always)
1. Evidence: `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <inv> effective-capability-flags`, then `findings --category java-serialized-variable` (variables must be JSON or primitive), then `summary` (the process list).
2. Intake answers first (`c7-intake`); ask only what is missing, per process: running instances at cutover, lifetime, whether audit/history must stay queryable, platform (SaaS or Self-Managed), C7 history level. An unanswered question is `OPEN`.
3. Propose a strategy per process; the user decides.

| Situation | Strategy | Notes |
|---|---|---|
| Short-lived instances, or they can finish | **finish-on-C7** | C7 read-only for new starts; no data moves |
| Long-lived, C7 and C8 side by side | **drain-out** | new starts go to C8; C7 finishes its own; decommission when empty |
| Instances must continue on C8, downtime acceptable | **big-bang** | stop C7, runtime migration, start C8 |
| Only history needed | **archive** | keep a C7 database backup, or migrate history (Self-Managed + RDBMS only) |
| Process retired | **do-not-migrate** | record who signed off |

4. For each big-bang or drain-out process: `python .claude/skills/c7-data-migration/scripts/data_migrate.py --project projects/<slug> dry-run` (a STATIC prediction from the inventory and models; the official tool has no dry-run) and put each hit into the plan as a risk with an owner.
5. Write the plan from [references/plan-template.md](references/plan-template.md); mark every claim not in `migrator-facts.md` as `UNVERIFIED:`. Check: every process in `summary` has a row; `grep -n "<[a-zA-Z]" <plan>` shows only intended text.
6. Record the plan path and every `OPEN` / `UNVERIFIED` item in `MIGRATION_REPORT.md` (append).

## Part 2: run (only when the user chose "yes, rehearse first" and the data source is known)
Full procedure, approval phrases and failure table: [references/execution-workflow.md](references/execution-workflow.md). Order, no step skipped:
1. Models: `python .claude/skills/c7-bpmn-conversion/scripts/convert_models.py --project projects/<slug> --migrator-listener --force` (asks the user first if resources were edited) -> `resources-data-migration/` copies with the `migrator` listener. Deploy those only for the migration window (`deploy_cluster.py --variant data-migration`), then redeploy `resources/`.
2. `data_migrate.py ... preflight --mode runtime|history|identity` -> exit 0. A BLOCKED check is a decision, never bypassed.
3. `data_migrate.py ... config` -> `data-migration/application.yml` (placeholders) and `.secrets/data-migration.env`; the person fills it; you never see the values.
4. Backup confirmed and C7 stopped (the user says so), then the user types `I APPROVE <slug> rehearsal <mode>`; run `approve`, then `run --stage rehearsal` on a COPY of the C7 database and a disposable cluster.
5. `reconcile --stage rehearsal --expected <C7 instance count>`; every skipped instance gets an owner and an action. A mismatch stops the run.
6. Production only after a reconciled rehearsal: second approval with `--by <name>`, `--confirm-target <C7 database host>`, then `run --stage production`, then `reconcile --stage production`.
7. `data_migrate.py ... result`; regenerate the outcome report (`c7-outcome-report`).

## Rules
- Never run, approve or reconcile on the user's behalf: quote the user's approval; the tool records, it cannot prove a human typed it.
- No database URL, user or password in a plan, report, chat or log; the tools mask or refuse them.
- Propose, do not decide: cutover date, strategy per process, tenants, history retention.
- Never claim the migrator is production-ready for a given version without checking its docs (`references/provenance.md`); runtime migration is documented as production-ready with 8.8, history and identity have their own notes.
- Verified against the real migrator launcher (config override, list flags); a full migration of real data was not run here: say so, and let the rehearsal be the proof.

## Done when
- The plan file exists; every process in `summary` has a strategy or an `OPEN` decision; every `OPEN` and `UNVERIFIED` item is in `MIGRATION_REPORT.md`.
- If a run was chosen: `data-migration-result.json` lists each run with its approval, reconciliation verdict and skipped count; production has a reconciled rehearsal of the same mode.
- If not chosen: the outcome report states "not requested", "plan only" or "No C7 data found to migrate".
