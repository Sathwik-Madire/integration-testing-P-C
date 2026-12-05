# Data migration plan template

Copy to `projects/<slug>/docs/<slug>-data-migration-plan-v1.md` and fill every `<...>`. Unknown = `OPEN: <question for the user>`. Facts must come from `migrator-facts.md` (c7-data-migration skill); anything else `UNVERIFIED:`.

```markdown
# <slug> – data migration plan v1 (advisory)

Status: DRAFT for review. Prepared <date>. Nothing in this plan was run against a database (the execution record in section 8 says otherwise once Part 2 ran).
Target: Camunda <target version>, <SaaS | Self-Managed>. C7 history level: <NONE|ACTIVITY|AUDIT|FULL|OPEN>.

## 1. Summary
<2-3 sentences: which processes move how, biggest risk, decisions needed.>

## 2. Strategy per process
| Process id | Running instances at cutover | Typical lifetime | Strategy (finish-on-C7 / drain-out / big-bang / archive / do-not-migrate) | Reason | Decision owner |
|---|---|---|---|---|---|
| <processId> | <n or OPEN> | <duration> | <strategy> | <why> | <name> |

## 3. Runtime migration prerequisites (big-bang / drain-out processes only)
- [ ] Converted models deployed to C8 first
- [ ] Process-level None Start Event + `migrator` execution listener in each model (`convert_models.py --migrator-listener` writes `resources-data-migration/`, the migration-window copies)
- [ ] No multi-instance / joining-gateway / message-or-signal-only start blockers (list per process below)
- [ ] Non-JSON variables converted (`java-serialized-variable` findings: <n>)
- [ ] Users, groups, tenants, authorizations created in C8 beforehand
- [ ] Open incidents resolved on C7

Blockers per process: <process: blocker | none>

## 4. History and audit data
Requirement: <must stay queryable | archive only | not needed>.
Path: <RDBMS secondary storage + history migrator (Self-Managed only) | C7 DB archive | none>. SaaS = historical data cannot be migrated.

## 5. Identity
<users / groups / tenants / authorizations: who recreates them in C8, how>

## 6. Rehearsal and cutover
1. Copy of the C7 database + disposable C8 cluster.
2. Run migrator `--runtime`; compare `--list-migrated` and `--list-skipped` counts with the C7 instance counts.
3. Skipped instances: <owner, action>.
4. Cutover window: <OPEN>. Rollback: <OPEN>.

## 7. Execution record (filled only when Part 2 ran)
| Stage | Mode | Approved by | Reconciliation (expected / migrated / skipped) | Skipped owner and action |
|---|---|---|---|---|
| <rehearsal or production> | <runtime, history, identity> | <name> | <n / n / n> | <owner: action> |

## 8. Risks and open decisions
| # | Item | Owner | Status |
|---|---|---|---|
| 1 | <OPEN/UNVERIFIED item> | <name> | OPEN |
```
