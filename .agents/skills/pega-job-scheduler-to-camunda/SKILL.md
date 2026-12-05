---
name: pega-job-scheduler-to-camunda
license: Proprietary
description: Converts Pega Job Schedulers, Queue Processors, legacy Agents and Service Levels (SLAs) into Camunda 8 or Camunda 7 equivalents - timer start events with cron or ISO 8601 cycles, job workers, External Task workers, boundary timers or an external scheduler. Use when migrating or designing scheduled, recurring, delayed or queued background work from Pega, or when asked what replaces a Pega job scheduler, queue processor or agent in Camunda, even if the user only says "cron job" or "background job".
compatibility: Python 3.9+ for scripts/schedule_to_camunda.py (standard library only).
metadata:
  version: "0.1.0"
  target: "Camunda 8.8 primary, Camunda 7.21 secondary"
---

# Pega job schedulers to Camunda

## Camunda 8.9: deterministic converter (use this first)

`scripts/jobsched_c8_map.py parsed/integration-extract.json --out-dir mapped-jobs` (files: `tools/jobsched_c8_*.py`) writes one
process per Rule-Async-JobScheduler plus `jobscheduler-mapping.json` (field-by-field, unresolved, notes).
- Daily every N days at HH:MM:SS in an IANA zone -> timer start event whose cycle is a FEEL expression evaluated on
  deployment: `R/<next run in the zone, with [zone]>/P<N>D`. Zeebe adds the period in that zone (wall-clock time kept,
  incl. daylight saving) and never fires on deployment. Cron is not used: Zeebe evaluates cron in the broker's time zone.
- Disabled rule -> none start event (never fires). "Associated node" -> one firing per cluster. Activity -> job type
  `pega.activity.<Activity>` (its steps are application logic: implement the worker).
- Every N > 1 days: exact cycle, but Pega's first-day anchor is not in the rule (unresolved). Weekly, monthly, yearly,
  multiple-times-a-day: reported as unsupported until an exported rule with that pattern is available to verify the fields.
- Verify: `python <scripts>/simulate_timers_c8.py mapped-jobs/jobscheduler-mapping.json` (Zeebe's own scheduling classes,
  ~2 years of runs from several deployment moments; a time inside a daylight-saving gap is reported as a mismatch) and
  `python <scripts>/c8run_jobscheduler_test.py --mapping mapped-jobs/jobscheduler-mapping.json --c8run-dir <c8run 8.9>`.

## Input and output

- **Input:** the plan items with `category: job-scheduler` (from `pega-to-camunda-integration-migration`) plus, per rule, the settings in the table below. `parser_integration.py` decodes them from the RAP into `parsed/specs/schedulers.json` (activity, mode, start time, time zone, node association, enabled). Anything it cannot decode is listed under `unresolved`: ask for those.
- **Output per rule:** a disposition and an artifact: BPMN timer start event (cron + ISO cycle), or a worker/boundary-timer design, plus warnings and a parity test.

Settings to collect from the Pega rule form: recurrence (kind and times), time zone, node association (all nodes vs any one node), node types, activity name and class, access group / requestor context.

## Get the input from a Pega archive

If you have a RAP zip and no spec yet, use the shared tool (one copy for all skills, in the package-level `tools/` folder).
Locate it: `python ../pega-to-camunda-integration-migration/scripts/locate_tools.py --rap <RAP.zip> --out-dir parsed`
(prints a ready-to-run `command`; if it cannot find `tools/`, ask the user to copy it next to `skills/` or set `PEGA_CAMUNDA_TOOLS`).
Run `parser_integration.py <RAP.zip> --out-dir parsed --strict`, read `parsed/parse-report.json` first, then use `parsed/specs/schedulers.json`.

## Decision table

| Pega artifact | Camunda 8 default | Camunda 7 default | Use an external scheduler instead when |
|---|---|---|---|
| Job Scheduler, recurring | Timer **start event**, `timeCycle` cron or `R/PT..` | Timer start event run by the job executor | business calendar, per-timezone cron, strict single-fire across clusters, or "all nodes" semantics |
| Job Scheduler, run on **all nodes** | Rarely a process; node housekeeping stays in the platform | same | always: Kubernetes DaemonSet / per-node job |
| Queue Processor, immediate | Job worker on a service task; items start instances by message / API / Kafka-RabbitMQ consumer | External Task worker | item volume needs a broker with partitions |
| Queue Processor, delayed | Timer intermediate event (duration/date) before the work task | Timer event | n/a |
| Legacy Agent | Treat as Job Scheduler or Queue Processor by agent type | same | n/a |
| SLA (Service Level) | **Boundary timer** on the user task: non-interrupting = escalation/goal, interrupting = hard deadline | Boundary timer + task due date | n/a |

Rationale and the timer rules (cycle syntax, cron fields, redeploy behavior, lateness): read
`references/camunda-scheduling-options.md` when picking cron vs ISO or when a timer must be variable-driven.
Pega schedule types, queue-processor variants and node association: read `references/pega-scheduler-types.md`
when the rule's kind is unclear.

## Workflow

1. For each job scheduler, record the recurrence, zone and node association.
2. Generate timers from the parser output:
   `python scripts/schedule_to_camunda.py --spec parsed/specs/schedulers.json --name <SCHEDULER>` (omit `--name` for all). Or by hand:
   `python scripts/schedule_to_camunda.py --kind daily --time 07:00 --timezone Europe/London --run-on one-node --process-id daily-email-reminder`
   Kinds: `daily`, `multi-daily`, `weekly`, `monthly`, `yearly`, `interval`. Output is JSON: C8 6-field cron (`sec min hour dom month dow`), C7 Quartz cron (uses `?`), ISO cycle, BPMN snippet, warnings. Invalid input exits 2 with the valid values.
3. Replace the Pega activity with service task(s): C8 job worker (`zeebe:taskDefinition type`), C7 External Task (`camunda:topic`). Workers must be idempotent: jobs can be reassigned after the activation timeout.
4. For queue processors: decide the entry path (message start, `POST /v2/process-instances`, or a Kafka/RabbitMQ inbound connector), set retries and backoff on the task (the Pega max-attempts value), and handle exhausted retries as an incident or a BPMN error path.
5. Parity test: compare the first three firing times with the Pega schedule and check one forced failure.

## Gotchas

- A start-event timer expression is evaluated **at deployment**; it cannot be driven by process variables. Variable schedules need an external scheduler.
- Redeploying a process version cancels the previous version's timers (matched by process id), so deploy changes deliberately.
- `R/P1D` repeats 24h from deployment, not at a fixed clock time. Use cron when the clock time matters.
- Pega days 29-31 in short months need an explicit rule; cron simply skips the month.
- Timers can fire late under load, never early. A past date or zero duration fires immediately.
- Per-timezone cron behavior in Camunda 8 should be verified on the target version (forum reports exist); fall back to a Kubernetes CronJob with `timeZone` calling the start API.
- Camunda 7 cron is Quartz-style and needs `?` in one of day-of-month/day-of-week; the script emits both forms.
- A decoded `enabled: false` means the Pega job is switched off: confirm with the owner before creating a live Camunda timer.
- `DAILYREMAINDER`-style activities referenced by a scheduler are separate rules: convert their logic as part of the job, do not migrate the scheduler alone.

## Files

- `scripts/schedule_to_camunda.py`: timer generator (`--help` lists flags, examples, exit codes).
- `references/pega-scheduler-types.md`, `references/camunda-scheduling-options.md`.
