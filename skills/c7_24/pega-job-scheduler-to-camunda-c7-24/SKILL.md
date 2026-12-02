---
name: pega-job-scheduler-to-camunda-c7-24
description: Converts Pega Job Schedulers, Queue Processors, legacy Agents and Service Levels (SLAs) into Camunda 7 (7.21) equivalents - BPMN timer start events with Quartz-style cron or ISO 8601 cycles run by the job executor, External Task workers, boundary timers or an external scheduler that calls the Camunda 7 REST start endpoint. Use when migrating or designing scheduled, recurring, delayed or queued background work from Pega to Camunda 7, or when asked what replaces a Pega job scheduler, queue processor or agent in Camunda 7, even if the user only says "cron job" or "background job".
compatibility: Python 3.9+ for scripts/schedule_to_camunda.py (standard library only).
metadata:
  version: "0.1.0"
  target: "Camunda 7.21"
---

# Pega job schedulers to Camunda 7

## Input and output

- **Input:** the plan items with `category: job-scheduler` (from `pega-to-camunda-integration-migration`) plus, per rule, the settings in the list below. `parser_integration.py` decodes them from the RAP into `parsed/specs/schedulers.json` (activity, mode, start time, time zone, node association, enabled). Anything it cannot decode is listed under `unresolved`: ask for those.
- **Output per rule:** a disposition and an artifact: BPMN timer start event (Quartz cron or ISO cycle), or an External Task worker / boundary-timer design, plus warnings and a parity test.

Settings to collect from the Pega rule form: recurrence (kind and times), time zone, node association (all nodes vs any one node), node types, activity name and class, access group / requestor context.

There is no deterministic converter for Camunda 7 in this package: the skill stands on `scripts/schedule_to_camunda.py` and the references.

## Get the input from a Pega archive

If you have a RAP zip and no spec yet, use the shared tool `tools/parser_integration.py` (one copy for all skills, in the package-level `tools/` folder; if it cannot be found, ask the user to copy it next to `skills/` or set `PEGA_CAMUNDA_TOOLS`).
Run `parser_integration.py <RAP.zip> --out-dir parsed --strict`, read `parsed/parse-report.json` first, then use `parsed/specs/schedulers.json`.

## Decision table

| Pega artifact | Camunda 7 default | Use an external scheduler instead when |
|---|---|---|
| Job Scheduler, recurring | Timer start event (cron or ISO cycle) run by the job executor | business calendar, per-timezone cron, strict single-fire across clusters, or "all nodes" semantics |
| Job Scheduler, run on **all nodes** | Rarely a process; node housekeeping stays in the platform | always: Kubernetes DaemonSet / per-node job |
| Queue Processor, immediate | External Task worker on a service task (`camunda:topic`); items start instances by message correlation or `POST /engine-rest/process-definition/key/{key}/start` | item volume needs a broker with partitions |
| Queue Processor, delayed | Timer intermediate event (duration/date) before the work task | n/a |
| Legacy Agent | Treat as Job Scheduler or Queue Processor by agent type | n/a |
| SLA (Service Level) | **Boundary timer** on the user task, plus task due date: non-interrupting = escalation/goal, interrupting = hard deadline | n/a |

Rationale and the timer rules (cycle syntax, Quartz cron, job executor, lateness): read
`references/camunda-scheduling-options.md` when picking cron vs ISO or when a timer must be variable-driven.
Pega schedule types, queue-processor variants and node association: read `references/pega-scheduler-types.md`
when the rule's kind is unclear.

## Workflow

1. For each job scheduler, record the recurrence, zone and node association.
2. Generate timers from the parser output:
   `python scripts/schedule_to_camunda.py --spec parsed/specs/schedulers.json --name <SCHEDULER>` (omit `--name` for all). Or by hand:
   `python scripts/schedule_to_camunda.py --kind daily --time 07:00 --timezone Europe/London --run-on one-node --process-id daily-email-reminder`
   Kinds: `daily`, `multi-daily`, `weekly`, `monthly`, `yearly`, `interval`. Output is JSON: Quartz cron (`sec min hour dom month dow`, uses `?`), ISO cycle, BPMN snippet, warnings. Invalid input exits 2 with the valid values.
3. Replace the Pega activity with service task(s): External Task (`camunda:type="external"`, `camunda:topic`). Workers must be idempotent: a task can be re-fetched after its lock expires.
4. For queue processors: decide the entry path (message correlation or the REST start call), set retries and retry timeout when the worker reports failure (the Pega max-attempts value), and handle exhausted retries as an incident or a BPMN error path.
5. Parity test: compare the first three firing times with the Pega schedule and check one forced failure.

## Gotchas

- A start-event timer is scheduled **at deployment** and cannot be driven by process variables. Variable schedules need an external scheduler.
- The job executor must be running: it is off by default for an embedded engine, on for a shared engine. No executor, no timers.
- Redeploying a process version replaces the previous version's timer jobs, so deploy changes deliberately.
- `R/P1D` repeats 24h from deployment, not at a fixed clock time. Use cron when the clock time matters.
- Cron is Quartz-style and needs `?` in one of day-of-month/day-of-week; the script emits that form.
- Cron runs in the engine JVM's default time zone, not a per-rule zone. For a specific zone use an external scheduler (Kubernetes CronJob with `timeZone`) calling the REST start endpoint.
- Pega days 29-31 in short months need an explicit rule; cron simply skips the month.
- Timers can fire late under load, never early.
- A decoded `enabled: false` means the Pega job is switched off: confirm with the owner before creating a live Camunda timer.
- `DAILYREMAINDER`-style activities referenced by a scheduler are separate rules: convert their logic as part of the job, do not migrate the scheduler alone.

## Files

- `scripts/schedule_to_camunda.py`: timer generator (`--help` lists flags, examples, exit codes).
- `references/pega-scheduler-types.md`, `references/camunda-scheduling-options.md`.
