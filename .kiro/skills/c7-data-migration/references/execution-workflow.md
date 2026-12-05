# Execution workflow (Part 2)

Prerequisites a person provides: the official Data Migrator (`python .claude/skills/c7-data-migration/scripts/fetch_converter.py --target <t> --confirm-download --component data-migrator`, or `--migrator-home <dir>`), Java 21+, a COPY of the C7 database, a disposable C8 cluster with the migration-window models deployed, tenants and (for runtime) users and groups created in C8.

## Commands, in order
| # | Command | Result |
|---|---|---|
| 1 | `convert_models.py --project P --migrator-listener --force` | `resources-data-migration/*.bpmn` |
| 2 | `deploy_cluster.py --project P deploy --variant data-migration ...` (rehearsal cluster, with that cluster's approval phrase) | migration-window models on the rehearsal cluster |
| 3 | `data_migrate.py --project P preflight --mode M [--platform saas|self-managed] [--history-level L]` | rows ok / failed / warning; exit 1 = BLOCKED |
| 4 | `data_migrate.py --project P dry-run` | static prediction, `...-data-migration-dryrun.json` |
| 5 | `data_migrate.py --project P config --mode M [--client-mode saas] [--auth basic|oidc] [--tenant-ids a,b]` | `data-migration/application.yml`, `.secrets/data-migration.env` template |
| 6 | the person fills `.secrets/data-migration.env` | values never shown to the agent |
| 7 | `data_migrate.py --project P approve --stage rehearsal --mode M --confirm "I APPROVE <slug> rehearsal M" --by <name> --backup-confirmed --c7-stopped` | approval record |
| 8 | `data_migrate.py --project P run --stage rehearsal --mode M [--migrator-home D]` | redacted log |
| 9 | `data_migrate.py --project P reconcile --stage rehearsal --mode M --expected N [--migrated A --skipped B]` | MATCH or MISMATCH |
| 10 | repeat 7 to 9 with `--stage production`, plus `--by`, and `run --confirm-target <C7 db host>` | production result |
| 11 | `data_migrate.py --project P result` | `...-data-migration-result.json` for the outcome report |

`M` = runtime, history or identity. Each mode has its own approval, rehearsal and reconciliation.

## When something fails
| Symptom | Action |
|---|---|
| preflight `migrator-home` failed | fetch the migrator (person) or pass `--migrator-home` |
| preflight `platform` failed | history on SaaS: choose archive of the C7 database; never retry |
| approval refused | the person must type the exact phrase; do not edit the state file |
| `run` says models changed | re-approve after reviewing what changed |
| MISMATCH | read the skipped list (`--<mode> --list-skipped` output in the log), fix causes (variable types, listener, tenants), `--retry-skipped` in the migrator, reconcile again |
| exit non-zero from the migrator | read the redacted log; never paste a connection string into chat; no production run |
| mapping table appeared in the C7 database | the C8 datasource was not configured first: restore the copy and start again |

## Reconcile counts
Without `--migrated` / `--skipped` the tool runs `--<mode> --list-migrated` and `--<mode> --list-skipped` and counts the lines of one entity type (default per mode: `Process Instance`, `Historic Process Instance`, `Tenant`; change with `--entity "<display name>"`). The format is read from the migrator's source: raw lines, a header per entity type (`Previously skipped [Process Instances]:` or `Migration mappings for [Process Instances]:` plus `Camunda7-Id Camunda8-Key`), then one line per entity. You may pass `--migrated N --skipped N` instead (for example from the migrator's own console output).

## After production
Redeploy the clean models (`deploy_cluster.py ... deploy` without `--variant`), keep the C7 backup, regenerate the outcome report.
