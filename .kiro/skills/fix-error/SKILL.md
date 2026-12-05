---
name: fix-error
license: Proprietary
compatibility: Requires c8ctl and a running local Camunda 8 cluster for live diagnosis.
description: "Diagnoses common Camunda 8 errors: connection refused, stuck service tasks, incidents, FEEL errors, missing connector secrets. Use when a Camunda process, worker, connector or local cluster fails, hangs or reports an incident or FEEL_RESOLUTION_ERROR. Not for BPMN authoring (camunda-bpmn)."
argument-hint: "[error message or symptom]"
---

# Fix Error: Camunda Diagnostic Playbook (`/fix-error`)

$ARGUMENTS

`<REST base>` is the REST API address of `.claude/docs/env-c8run.md` (ends with `/`). `<local profile>` is the c8ctl profile of the local cluster (`camunda-c8ctl` skill).

For a failure in a Camunda 7 to 8 migration (`/migrate-c7-to-c8`: gate, deploy, test or run) read [references/migration-mode.md](references/migration-mode.md) instead. For errors that exist only on the newest cluster generation (suspended instances, secret filter, `camunda.secrets`, rejected new elements) read [references/version-notes-8-10.md](references/version-notes-8-10.md) once the cluster version in `engine.js status --json` matches its title.

## Workflow

1. Match the symptom to a section below; name the failing element, job type or secret.
2. Apply the smallest faithful fix. A fix that changes business behaviour is an open question for the person, not a silent redesign.
3. Re-run the command that failed (or start a fresh instance) and check `c8ctl search inc --profile=<local profile>` for a new incident.
4. Clean: report what was wrong and what changed. A new or different error: go to step 1 with the new message. Same error again: the cause is elsewhere; do not repeat the same fix twice.

## 1. Connection refused to the cluster
The local cluster is down or the worker points at another address. Probe with `c8ctl get topology`. If it gives an error, start the install that matches the project's version with the `camunda-c8ctl` skill and probe again. Worker settings are in `.claude/docs/env-c8run.md`.

## 2. Process instance is stuck on a service task
The job type in the BPMN (`zeebe:taskDefinition type`) must equal the `@JobWorker` type exactly (case-sensitive), and the backend must be running with its worker lines in the log. List the instance's incidents and jobs with the `camunda-process-mgmt` skill. Worker rules: `camunda-job-workers`.

## 3. Incident on an element
Read the message (`c8ctl search inc --profile=<local profile>`), fix the cause, then `c8ctl resolve inc <key> --profile=<local profile>`. Retry exhaustion means the worker failed repeatedly: fix the worker first, then resolve.

## 4. FEEL expression error
`FEEL_RESOLUTION_ERROR` or a "Can't add" warning is a missing variable or a type mismatch. Evaluate the expression against the real variables with the `camunda-feel` skill.

## 5. Connector says "Secret with name 'X' is not available"
The connector runtime reads only environment variables with the `SECRET_` prefix, so `{{secrets.X}}` needs `SECRET_X` in the cluster's process environment; restart the cluster from a shell that has it. Details and the log wording: `.claude/docs/env-c8run.md`.
