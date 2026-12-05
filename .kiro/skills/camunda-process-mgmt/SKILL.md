---
name: camunda-process-mgmt
license: Proprietary
compatibility: Requires c8ctl and a running Camunda 8 cluster (local c8run, SaaS or Self-Managed).
description: |
  Deploys BPMN, DMN and forms to a Camunda 8 cluster and operates live instances via c8ctl (start, incidents, user tasks, messages, cancel). Use when a model must be deployed or run, or an instance has an incident. Not for authoring models (use camunda-bpmn).
---

# Camunda Process Management

Runtime operations for Camunda 8.8+ clusters via c8ctl: deploy resources, start instances, inspect state, resolve incidents, complete tasks, publish messages, cancel instances. Single skill for everything that happens *after* the model is written.

## Prerequisites

- Camunda 8.8+ cluster (local via c8run, SaaS, or Self-Managed)
- [c8ctl](https://github.com/camunda/c8ctl) CLI installed and a profile configured for the target cluster — see **camunda-c8ctl** for setup

## Cross-References

- **camunda-c8ctl**: setup, cluster safety, shared conventions (flags, profiles, output modes).
- **camunda-bpmn / camunda-dmn / camunda-feel / camunda-connectors**: fix the model, decision, expression or connector configuration an incident points at (`EXTRACT_VALUE_ERROR` and `DECISION_EVALUATION_FAILED` usually trace back to the decision file or a FEEL expression).
- **camunda-job-workers / camunda-connectors-development**: the incident traces back to handler code or a custom connector's runtime rather than the model.
- **camunda-process-test**: automated process tests, before live-cluster verification.
- Stage 8 of `/migrate-c7-to-c8` (live-cluster verification): [references/migration-mode.md](references/migration-mode.md).

## Instructions

### Deploying Resources

**Profile rule (all examples below).** `<profile>` is the c8ctl profile you confirmed with the user; never write a profile name from memory and never rely on the active profile. Pass `--profile=<profile>` on every cluster-touching command, mandatory on mutating ones (`deploy`, `run`, `create`, `await`, `cancel`, `resolve`, `complete`, `publish`, `correlate`, `set`, `watch`). Run `c8ctl which profile` first and ask before touching anything that is not the local c8run cluster; for validation deploys use the local profile against a running c8run (`c8ctl cluster start` if not running). The authoritative safety rules, the built-in local profile and the local addresses are in **camunda-c8ctl**.

Copy and tick off for a deploy-and-verify task:

```
- [ ] 1 Confirm the profile and cluster with the user
- [ ] 2 Lint (c8ctl bpmn lint) and validate DMN and forms, fix until clean
- [ ] 3 Deploy, then list definitions to confirm the new version
- [ ] 4 Start an instance, inspect state and variables
- [ ] 5 On an incident: triage, fix the root cause, then resolve
```

**Example** — deploy a single BPMN file:

```bash
c8ctl deploy process.bpmn --profile=<profile>
```

Deploy multiple resources at once (BPMN, DMN, forms):

```bash
c8ctl deploy process.bpmn decision.dmn approval-form.form --profile=<profile>
```

Deploy an entire directory (recursive):

```bash
c8ctl deploy ./my-project --profile=<profile>
```

Pre-deploy checks (recommended):

1. Lint BPMN before deployment:

   ```bash
   c8ctl bpmn lint process.bpmn
   ```

2. Validate DMN and form files if present (see **camunda-dmn** and **camunda-forms** workflows), then deploy only the resources that are ready.

In Spring Boot projects deploy `processes/`, `decisions/` and `forms/` explicitly rather than the whole `src/main/resources` (see [references/deploy-and-start.md](references/deploy-and-start.md)).

After deploying, verify:

```bash
c8ctl list pd --profile=<profile>
c8ctl search pd --iname="MyProcess" --profile=<profile>
```

Each deployment creates a new version of any resource it contains. Use `c8ctl list pd --fields Key,Name,Version --profile=<profile>` to see versions.

### Starting Process Instances

Pick the start verb by intent:

| Need | Command |
|---|---|
| Start and return immediately (default) | `c8ctl create pi --id <bpmnProcessId> [--variables '{...}'] --profile=<name>` |
| Deploy + start in one shot | `c8ctl run <file.bpmn> [--variables '{...}'] --profile=<name>` |
| Start and block until completion | `c8ctl await pi --id <bpmnProcessId> [--variables '{...}'] --profile=<name>` |

Create an instance for a deployed process:

```bash
c8ctl create pi --id MyProcess --profile=<profile>
```

With input variables:

```bash
c8ctl create pi --id MyProcess --variables '{"orderId": "ORD-123", "amount": 1500}' --profile=<profile>
```

`--id` maps to `<bpmn:process id="...">` (the BPMN process ID), not the numeric process-definition key.

Deploy and start in one step:

```bash
c8ctl run process.bpmn --variables '{"orderId": "ORD-123"}' --profile=<profile>
```

Start and block until the instance completes (useful for tests / smoke checks):

```bash
c8ctl await pi --id MyProcess --variables '{"orderId": "ORD-123"}' --profile=<profile>
```

With a custom request timeout:

```bash
c8ctl await pi --id MyProcess --requestTimeout 60000 --profile=<profile>
```

`await pi` is not for long-running activities (LLM agents, slow HTTP calls, user tasks): use `create pi` and poll. Details, and watch mode for local development, are in [references/deploy-and-start.md](references/deploy-and-start.md).

For scripting, run `create pi` with `--json`, capture the returned `key` field (the process-instance key), then use it for follow-up operations (`c8ctl get pi <key>`, `c8ctl cancel pi <key>`, incident lookups by process-instance key).

### Inspecting Process Instances

List active instances:

```bash
c8ctl list pi --profile=<profile>
```

Search by BPMN process id (`i` prefix = case-insensitive, `*` = wildcard):

```bash
c8ctl search pi --iid="*myprocess*" --profile=<profile>
c8ctl search pi --id=MyProcess --state=ACTIVE --profile=<profile>
```

Get instance details with variables:

```bash
c8ctl get pi <instanceKey> --variables --profile=<profile>
```

Dump variable values for a specific instance (use `--fullValue` to avoid truncation):

```bash
c8ctl search variables --processInstanceKey=<key> --fullValue --profile=<profile>
```

Retrieve the deployed BPMN XML for a process definition:

```bash
c8ctl get pd <key> --xml --profile=<profile>
```

### Resolving Incidents

Incidents are the cluster's way of pausing an instance when something fails non-recoverably (FEEL error, missing variable, connector failure, job timeout exceeded retries). Always inspect before resolving.

**First-response triage** — when a user reports "instance X is stuck", run these four in sequence to assess before deciding to resolve:

```bash
PI=<instanceKey>
c8ctl get pi $PI --profile=<profile>                                              # state (ACTIVE = stuck on a step), processDefinitionId
c8ctl search inc --processInstanceKey=$PI --profile=<profile>                     # any incidents on this PI, with errorType
c8ctl search variables --processInstanceKey=$PI --fullValue --profile=<profile>   # variables at the failure point
c8ctl get inc <incidentKey> --json --profile=<profile>                            # full error message
```

The four together usually localise the cause without needing to open Operate.

List active incidents:

```bash
c8ctl list inc --profile=<profile>
c8ctl search inc --state=ACTIVE --profile=<profile>
```

Filter by error message:

```bash
c8ctl search inc --ierrorMessage="Connection refused" --profile=<profile>
```

**Debug workflow** when a process has an incident:

1. **Find the incident** and read the error type + message:

   ```bash
   c8ctl search inc --state=ACTIVE --profile=<profile>
   ```

2. **Inspect the instance variables** at the failure point:

   ```bash
   c8ctl search variables --processInstanceKey=<key> --fullValue --profile=<profile>
   ```

3. **Identify root cause**. Common categories:
   - FEEL error (EXTRACT_VALUE_ERROR / CONDITION_ERROR) → cross-ref **camunda-feel** for expression fixes; check for dotted-variable shadowing or null inputs
   - Job worker missing or timing out → check the `<zeebe:taskDefinition type="...">` matches a running worker
   - Connector misconfiguration → cross-ref **camunda-connectors** to fix the element template binding
   - BPMN logic bug → cross-ref **camunda-bpmn** to fix and redeploy

4. **Fix the underlying issue** (BPMN edit, connector reconfig, worker fix, or variable correction).

5. **Resolve the incident** to retry the failed step:

   ```bash
   c8ctl resolve inc <incidentKey> --profile=<profile>
   ```

Resolving without fixing the root cause just re-triggers the same incident. Always fix first.

### Completing User Tasks

List pending user tasks:

```bash
c8ctl list ut --profile=<profile>
```

Complete with output variables:

```bash
c8ctl complete ut <taskKey> --variables '{"approved": true, "comments": "Looks good"}' --profile=<profile>
```

Variable keys must match the form's component `key` values (see **camunda-forms**) — extra keys are ignored; missing required keys block completion downstream. c8ctl has no command to assign a user task (`assign` applies to identity resources; check with `c8ctl help assign`): use Tasklist or the REST API for that.

### Publishing Correlation Messages

Publish a message to wake up a waiting message event in an instance:

```bash
c8ctl publish msg <messageName> --correlationKey=<key> --variables '{"status": "approved"}' --profile=<profile>
```

The correlation key must match the value resolved from the process's message subscription expression (typically a FEEL expression over a variable, e.g. `=orderId`).

### Cancelling Instances

```bash
c8ctl cancel pi <instanceKey> --profile=<profile>
```

### Version-specific and recurring operations

- Suspend and resume, Business ID and job priority (8.10+), and the process-level `cancel` listener on cancellation: [references/operations-8.10.md](references/operations-8.10.md). For the 8.10 model-side additions see **camunda-bpmn**.
- Recurring incident health checks (monitoring loop): [references/monitoring.md](references/monitoring.md).

### JSON Output for Scripting

Pass `--json` per call, optionally narrowed with `--fields`. Don't toggle session-wide output mode — see **camunda-c8ctl** for the why.

```bash
c8ctl list pi --json --fields=key,state,bpmnProcessId --profile=<profile>
c8ctl list pd --json --fields=key,bpmnProcessId,version --profile=<profile>
c8ctl get inc <key> --json --profile=<profile>
```

### Troubleshooting

**Deployment fails** — Run `c8ctl bpmn lint process.bpmn` first (see **camunda-bpmn**). Most deploy errors are caught by the linter pre-deploy.

**Process won't start** — Verify the process ID matches a deployed definition (`c8ctl list pd`). Check required input variables.

**Instance hangs at a service task** — No worker is registered for that task type, the worker crashed, or the job timed out beyond max retries. Check `c8ctl list jobs --processInstanceKey=<key>` and confirm a worker process is running for the matching task type.

**Repeated identical incidents** — You're resolving without fixing. Read the error message every time; if it doesn't change, the root cause hasn't been addressed.
