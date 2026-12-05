# Governance rules: 2. Advanced Architecture

Part of the governance rule set (ids and priorities: `rules.json` of the plugin; workflow: [SKILL.md](../SKILL.md)).


| Rule | Priority | Description | Check | Fix |
|---|---|---|---|---|
| Job Retries Backoff | High | Service Tasks must use a custom retry strategy with exponential backoff. The same applies to the AI Agent ad-hoc sub-process host. | Service task: `retries` set and header `retry_policy` = exponential or `retryBackoff` (connector tasks). Host: `retries` 1 or 2 and header `retryBackoff`. | Set Task Definition `retries`, and add header `retry_policy` = `exponential`. On an AI Agent host add `retryBackoff` instead. |
| Compensation Handler | High | Tasks with side effects (e.g., charging a card) must have a Compensation Boundary Event. | A mutation (header `is_mutation` = true, or a `mutationVerbs` word in the job type) has a compensation boundary event. | Attach a Compensation Boundary Event wired to a compensation handler. |
| Variable Scoping Guard | Medium | Avoid global variable pollution; check if variables are mapped locally to the task. | Service task has `zeebe:input` mappings and `zeebe:output` mappings or a result variable. | Define explicit `zeebe:input`/`zeebe:output` mappings instead of propagating all variables. |
| Multi-Region Cluster Pinning | High | Critical processes must specify a `region_preference` header for disaster recovery. | Process properties `primary_region` and `failover_region` are in `regions` and differ. | Add headers `primary_region` and `failover_region`. |
| Signal Start Restriction | Medium | Global Signal Start events should be limited to prevent unintentional multi-process triggers. | A signal start event is only allowed in a process whose id starts with one of `adminProcessIdPrefixes`. | Restrict global signal-start processes to the `Admin` namespace, or use a scoped message start event instead. |
