---
name: c8-deploy
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema (.claude/skills/migrate-pipeline/scripts/requirements.txt) and network access to the cluster the user chooses. Credentials only through environment variables or a local-only file.
description: Deploys migrated BPMN, DMN and form resources to a user-chosen Camunda 8 cluster after explicit approval, with checklist, backup and rollback guide. Use when the user wants to deploy or register migrated models. Not for local runs (use camunda-process-mgmt) or data migration (c7-data-migration).
argument-hint: "<slug> [--flavor saas|self-managed]"
---

# Deploy to a Camunda 8 cluster

Goal: the converted resources are on the user's cluster, verified, with a record in `migration/<slug>-deployment-result.json`. If the user says no, record `deployAfter=no`; the outcome report then says "not deployed".

Tool: `python .claude/skills/c8-deploy/scripts/deploy_cluster.py --project projects/<slug> <inputs|preflight|deploy|smoke|verify>`. Details: [references/cluster-inputs.md](references/cluster-inputs.md), [references/failure-and-rollback.md](references/failure-and-rollback.md), `docs/migration-deployment.md`.

## Steps
1. Ask (intake group 4): SaaS or Self-Managed, auth method, and which environment (dev, test, prod). Production needs a named approver.
2. Inputs: `deploy_cluster.py ... inputs --flavor <f> --auth <a>` -> lists present and MISSING variable NAMES and creates `projects/<slug>/.secrets/cluster.env` (local-only). Tell the user which names to fill in or export. Never ask for a secret value in chat, never echo one, never write one elsewhere.
3. Pre-deploy checklist (all must hold; say which fail):
   - `python .claude/skills/migrate-pipeline/scripts/readiness.py --project projects/<slug>` is READY, or the user accepts deploying a NOT READY result (record the words);
   - `python .claude/skills/c8-deploy/scripts/deploy_preflight.py --project projects/<slug>` exits 0 (no duplicate ids, no C7 residue; timer start events listed);
   - a recurring timer start event needs the user's approval (`--approve-timers`);
   - the target is the intended one: the cluster host is shown back to the user;
   - a way back exists: the previous versions are backed up by the tool, or the cluster is new.
4. `deploy_cluster.py ... preflight` -> reachability, authentication and the new versions per process. Exit 1: fix the named cause (see the failure guide).
5. Approval: the user types the exact phrase the tool prints: `DEPLOY <slug> TO <host>`. Then `deploy_cluster.py ... deploy --approve-deploy "<phrase>" [--approve-timers]`. Plain http to a non-local host is refused.
6. Verify: `deploy_cluster.py ... verify` -> every process id is on the cluster. Optional smoke: `deploy_cluster.py ... smoke --confirm-smoke` (starts one real instance; say so first).
7. Workers: the migrated app is deployed separately and must point at the same cluster (`camunda.client.*`, secrets via environment). Say that this tool does not do it.
8. `python .claude/skills/c7-outcome-report/scripts/outcome_report.py --project projects/<slug> generate` so the report shows the deployment.

## Decisions for the user
Target cluster and environment, timer approval, accepting NOT READY, running a smoke instance, who approves production.

## Done when
- `deployment-result.json` has `deploy.ok: true` and `verify.ok: true`, or records the failure with its reason, or `deployAfter=no` is in the intake.
- No secret value appears in the chat, the result file, a log or the report.
- The user knows how to roll back (guide section) and that workers are separate.
