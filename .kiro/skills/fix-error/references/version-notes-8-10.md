# Errors that exist only on the newest cluster generation (8.10)

Read this only when the project's cluster is the 8.10 generation (`engineVersion` in `engine.js status --project projects/<slug> --json`); none of it applies to older clusters. `<REST base>` is the REST API address of `.claude/docs/env-c8run.md`.

| Symptom | Cause | Fix |
|---|---|---|
| Jobs never activate, timers do not fire, the instance looks frozen | The instance is `SUSPENDED` (check in Operate or search on `state`) | Resume with `POST <REST base>process-instances/{key}/resumption`. Messages without a TTL and signals sent during suspension were discarded: send them again |
| Connector cannot resolve a secret after an upgrade | The connector secret filter defaults to `STRICT` | Check `camunda.connector.secret-resolver.secret-filter.mode`, and that the secret name matches `[A-Za-z0-9_-]+` |
| `camunda.secrets.X` resolves to nothing | A process variable named `camunda` shadows the namespace, or the reference is outside an input mapping of a job-creating element | Rename the variable; move the reference into an input mapping |
| `Invalid secret reference` | Wrong reference shape | Use the bare `=camunda.secrets.X` (backticks for dashed names), not `="camunda.secrets.X"`, and not inside a list or `if` context |
| Deploy rejected for `jobPriorityDefinition`, `eventType="cancel"` or `"beforeAll"`, `camunda.secrets.*` or call-activity `businessId` | A feature of this generation sent to an older cluster, or `cancel` placed off the process element | Deploy to a cluster of this generation or remove the feature; `cancel` listeners only on `<bpmn:process>`, `beforeAll` only on multi-instance activities |
| Webhook reports `responseBodyExpression` not supported | The property was removed in this generation | Rename it to `responseExpression` |
| Low-priority jobs starve | Priority ordering has no starvation protection | Lower the priorities, or move the high-priority work to its own job type |
