# Data migration best practices and the safety model

Marked **(docs)** when stated by Camunda's documentation (see `migrator-facts.md`), **(rec)** when it is this project's recommendation from general migration practice. Recommendations are not facts about Camunda.

## Decide what to migrate (rec)
1. Migrate the least. Per process choose finish-on-C7 or drain-out when instances live hours to weeks; use runtime migration only for instances that must continue on C8.
2. History is a compliance question, not a technical default. If it must stay queryable in C8 it needs Self-Managed with an RDBMS (docs). Otherwise keep a verified C7 database backup or export as the archive. When retention or legal hold applies, archive even when you also migrate.
3. Identity: use an external IdP as the source of users and groups in C8 (docs: the Identity Data Migrator copies tenants and GRANT authorizations only; users and groups are not migrated, though another docs page says otherwise: check in the rehearsal). REVOKE and GLOBAL authorizations are not migrated and an authorization with any unsupported permission is skipped whole: review authorizations by hand; do not assume parity.
4. Multi-tenancy: create every tenant in C8 first and list it in `camunda.migrator.tenant-ids` (docs). The null tenant becomes `<default>` (docs).

## Prepare the data (rec, grounded in the docs' skip reasons)
5. Clean before moving: run C7 history cleanup, resolve incidents and finish or cancel obsolete instances. Fewer rows, fewer skips.
6. Variables must be JSON-compatible (docs: byte[], File and Java-serialized values make the instance skipped). Fix the writers (`java-serialized-variable` findings) before the cutover; do not rely on an interceptor you have not tested.
7. Models: every process needs a None Start Event; message, signal or timer-only processes need the temporary None Start Event workaround (docs). Use `resources-data-migration/` for the window only; the listener creates a job for every new instance, so redeploy the clean models afterwards.
8. Multi-instance activities and joining parallel gateways cause skips (docs): schedule those processes for drain-out, or migrate when none of their instances sits there.

## Rehearse (rec)
9. Always rehearse on a COPY of the C7 database and a DISPOSABLE cluster. The official tool has no dry-run (docs); the rehearsal is the dry-run.
10. Reconcile: expected C7 instance count = migrated + skipped. Every skipped instance gets an owner and an action (fix the cause and `--retry-skipped`, finish on C7, or accept in writing).
11. Rehearse the rollback too: restore the C7 backup, rebuild the C8 cluster, run again. The mapping table makes reruns trackable (docs), but only if the C8 datasource was configured before the first run (docs).
12. Time the run on production-sized data; schedule outside peak; history migration of large databases takes long.

## Run safely (rec)
13. Freeze window: C7 stopped (docs), no writes between runs (docs for history). Take and test a backup first; the approval requires the person to confirm both.
14. Least privilege: a read-only C7 database account where the migrator allows it, a separate account for the migration schema on C8. Credentials only in environment variables, a vault or the local-only secrets file. They never go into chat, plans, reports or logs (the tools mask and refuse them).
15. Production requires: a reconciled rehearsal of the same mode, a second approval naming the approver, and the C7 database host typed back to confirm the target.
16. Keep the logs (redacted) and the result file; they are the audit trail.

## After the run (rec)
17. Spot-check migrated instances in Operate against C7 (business key to business id, variables, current element).
18. Redeploy the clean models, switch the starting applications (drain-out routing), decommission C7 only after a retention check.
19. Keep the C7 backup for the agreed retention period.

## Safety model implemented by `data_migrate.py`
| Control | Where |
|---|---|
| Exact approval phrase per stage and mode, one run per approval, 24 h validity | `approve`, `run` |
| Approval invalid if the converted models change afterwards | `run` |
| Backup and C7-stopped confirmations required to approve | `approve` |
| Production only after a reconciled rehearsal of the same mode | `run` |
| Production needs a named approver and the typed C7 database host | `approve`, `run` |
| SaaS plus history is blocked | `preflight` |
| Secrets only from env or the local-only file; logs redacted | `run`, `config` |
| Every step recorded in state and the outcome report | `result` |

The tool records a person's decision; it cannot prove a person made it. The agent must quote the user's words when it records an approval.
