# Data Migrator facts

Source: docs.camunda.io `guides/migrating-from-camunda-7/migration-tooling/data-migrator/` pages `runtime`, `history`, `limitations`, `database`, `variables`, `configuration`; read from the camunda-docs repository (8.10 source) on 2026-11-10 and cross-checked with the tooling repository (`data-migrator/assembly/resources/application.yml`, release 0.3.10). Check the docs' Version compatibility section for the project's target before relying on a version-specific line. How each fact was verified: `provenance.md`.

## Tooling versions (version compatibility page)
- tooling 0.2.x: C7 7.24, C8 8.8. 0.3.x: C7 7.24, C8 8.9. 8.10.x: C7 7.24, C8 8.10. The release for a target is the `diagramConverter` value of its row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (the converter, data migrator and recipes share a release).

## Modes and flags
- Modes: `--runtime` (default), `--history`, `--identity`. Other flags: `--list-skipped`, `--list-migrated`, `--retry-skipped`, `--drop-schema`, `--force` (with `--drop-schema`).
- There is NO dry-run flag. Instances that fail validation are skipped, listed and retryable. `camunda.migrator.validation-job-type: DISABLED` turns off only the listener check.
- Needs Java 21+. C7 stopped, C8 running with the converted models deployed. Only H2 JDBC driver is bundled: put other drivers in `configuration/userlib`.

## Runtime migration
- Needs access to the C7 database and the Orchestration Cluster APIs; works on SaaS.
- Every C8 process model needs a process-level None Start Event with an execution listener of type `migrator` (event type `end`). The Diagram Converter flag is `--add-data-migration-execution-listener` (optional `--data-migration-execution-listener-job-type=<type>`). `.claude/skills/c7-bpmn-conversion/scripts/convert_models.py --migrator-listener` writes copies with the listener into `resources-data-migration/` (our insertion, same element; equivalence with the flag not diffed). The listener creates a job for EVERY new instance: use these copies only for the migration window. Docs (`runtime.md`): "Do not start new Camunda 8 process instances on models that still have the `migrator` execution listener"; an instance started on such a model stays at the start event until the listener is removed and the model redeployed. After migration: remove the listeners, revert temporary model changes, redeploy, and migrate instances to the latest model version if appropriate.
- The migrator sets a variable `legacyId` and processes only jobs that carry it; `businessKey` becomes `businessId`.
- Skip reasons: missing C8 process definition; active multi-instance activity; flow node missing in the C8 model; no None Start Event; no `migrator` listener; tenant not configured (`camunda.migrator.tenant-ids`); instance at an active joining parallel gateway.
- Not supported: processes starting only with message, signal or timer start events (workaround: a temporary None Start Event, migrate, revert); C7 history level below `ACTIVITY`; variables in embedded sub-process scopes; incidents of waiting instances; due dates and priorities; users, groups, tenants, authorizations (must exist in C8).
- Variables supported: String, Boolean, Integer, Long, Double, Short, Null, Date (becomes an ISO string), Java objects as JSON (become a Map), Spin JSON, Spin XML and XML objects (become strings). Unsupported, the instance is skipped: byte arrays, File values, Java-serialized objects. Custom interceptors exist.
- Tenants: the null tenant becomes `<default>`; only configured tenants plus default are migrated; create them in C8 first.

## History migration
- Needs direct access to the C8 database: Self-Managed only, with an RDBMS as C8 secondary storage. On SaaS historical audit data cannot be migrated: archive the C7 database instead.
- C7 history level `FULL`; C7 stopped; C7 data unchanged between runs.
- Migrated: process definitions and instances, flow nodes, user tasks, variables, jobs (async continuation only), incidents (as Resolved), decision definitions and instances, Camunda Forms. Not migrated (`history-coverage.md`): CMMN, standalone user tasks, sequence flows, batch operations and items, cluster variables, message subscriptions, usage metrics, web sessions, embedded, external and generated forms. Audit log entries only for user tasks, process definitions and instances, variables, jobs, external tasks, users, groups and authorizations.
- Active and suspended instances arrive as canceled. Definition ids get the `c7-legacy-` prefix and cannot be started. Migrated instances can only be removed by RDBMS history cleanup. Runtime and history of the same active instance give two unlinked Operate records.

## Identity migration
- `identity.md` (8.10 docs): "Use the Identity Data Migrator to copy authorizations and tenants to Camunda 8." It does NOT migrate C7 internally managed users, groups and group memberships (use an external IdP). Only `GRANT` authorizations migrate: `REVOKE` and `GLOBAL` do not, and an authorization with any unsupported permission is skipped entirely (the reason is logged). Tenant memberships are partial (only the `ALL` permission, mapped to C8 `TENANT` with `UPDATE`).
- The docs contradict themselves: `limitations.md` marks users, groups and memberships as migrated (with a generated password). Treat users and groups as NOT migrated until a rehearsal proves otherwise, and tell the user about the inconsistency.
- Prerequisites: process definitions, forms, DRD and decision definitions need the same ids in C8 as in C7 (migrate models, runtime and history first). Do not create identity data on C7 after the migration starts. `--list-skipped` / `--list-migrated` do not list tenant or group memberships. `skip-users` / `skip-groups` exist for an external IdP.

## Databases and setup warnings
- Documented: PostgreSQL 15 to 18, Oracle 19c and 23ai, SQL Server 2022, MariaDB 11.8, H2 (development). The README also lists MySQL. Migration is within the same vendor only. Isolation level READ COMMITTED.
- Configure the C8 datasource BEFORE the first run (`camunda.migrator.data-source: C8` for history): otherwise the `MIGRATION_MAPPING` table is created in the C7 database and tracking resets when C8 is added later.
- Optional Cockpit plugin needs `save-skip-reason: true` (experimental per the docs).

## Not migrated at all
Optimize data, BPMN models, code.
