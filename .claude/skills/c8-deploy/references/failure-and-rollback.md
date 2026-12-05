# Failure and rollback

Camunda 8 deployments are immutable: a deployed version cannot be deleted. Rollback means making the previous behaviour active again.

| Symptom | Likely cause | Action |
|---|---|---|
| `token request failed` | wrong client id/secret, auth URL or audience | check the names with `inputs`; fix the secrets file; for SaaS try `CAMUNDA_TOKEN_AUDIENCE` |
| 401 / 403 | the client may not deploy | ask the cluster admin; never widen permissions yourself |
| 404 on `/v2/...` | wrong REST address or base path, or a cluster older than 8.8 | confirm address and version with the user |
| `unreachable` | network, firewall, private connectivity | the user fixes access; never switch to another host |
| 400 on deployment | invalid resource | run `deploy_preflight.py`, then the model quality gate |
| unknown result after a timeout | the call may have completed | run `verify` |

## Rolling back
1. A new process version misbehaves: redeploy the previous BPMN from `deploy-backup/<timestamp>/` (saved by the tool before deploying) or from version control. This creates a NEWER version identical to the old one; new instances use it.
2. Instances already started on the bad version keep running on it. Cancel them in Operate, or migrate them to the redeployed version (process instance migration) with the user's approval.
3. Timer start events: a new version replaces the old version's timer; redeploying the old one restores it.
4. If a data migration was run, deployment rollback does not undo it. The C7 database backup is the way back (see `c7-data-migration`).
5. Append what happened to `MIGRATION_REPORT.md` and regenerate the outcome report.
