---
name: pega-job-scheduler-to-camunda-c8-9
description: Converts Pega Job Schedulers, Queue Processors, legacy Agents and Service Levels (SLAs) into Camunda 8 (8.9) equivalents - timer start events with cron or ISO 8601 cycles, job workers, message start events, boundary timers or an external scheduler. Use when migrating or designing scheduled, recurring, delayed or queued background work from Pega to Camunda 8, or when asked what replaces a Pega job scheduler, queue processor or agent in Camunda 8 (Zeebe), even if the user only says "cron job" or "background job".
compatibility: Python 3.9+ for scripts/jobsched_c8_9_map.py and scripts/schedule_to_camunda.py (standard library only).
metadata:
  version: "0.1.0"
  target: "Camunda 8.9"
---

# Pega job schedulers to Camunda 8

## Deterministic converter (use this first)

`python scripts/jobsched_c8_9_map.py parsed/integration-extract.json --out-dir mapped-jobs` (files: `scripts/jobsched_c8_9_*.py`) writes one
process per Rule-Async-JobScheduler plus `jobscheduler-mapping.json` (field-by-field, unresolved, notes).
- Daily every N days at HH:MM:SS in an IANA zone -> timer start event whose cycle is a FEEL expression evaluated on
  deployment: `R/<next run in the zone, with [zone]>/P<N>D`. Zeebe adds the period in that zone (wall-clock time kept,
  incl. daylight saving) and never fires on deployment. Cron is not used: Zeebe evaluates cron in the broker's time zone.
- Disabled rule -> none start event (never fires). "Associated node" -> one firing per cluster. Activity -> job type
  `pega.activity.<Activity>` (its steps are application logic: implement the worker).
- Every N > 1 days: exact cycle, but Pega's first-day anchor is not in the rule (unresolved). Weekly, monthly, yearly,
  multiple-times-a-day: reported as unsupported until an exported rule with that pattern is available to verify the fields.
- Verify: `python scripts/c8_9/simulate_timers_c8_9.py mapped-jobs/jobscheduler-mapping.json` (in the repo-root scripts folder, c8 subfolder; Zeebe's own
  scheduling classes, ~2 years of runs from several deployment moments; a time inside a daylight-saving gap is reported as a
  mismatch) and `python scripts/c8_9/c8run_jobscheduler_test.py --mapping mapped-jobs/jobscheduler-mapping.json --c8run-dir <c8run 8.9>`.
- Unit test of the converter: `python scripts/c8_9/test_jobsched_c8_9.py`.

## Queue Processors (deterministic converter)

`../pega-queue-processor-to-camunda-c8-9/scripts/queueproc_c8_9_map.py parsed/integration-extract.json --out-dir mapped-queues` (files: `../pega-queue-processor-to-camunda-c8-9/scripts/queueproc_c8_9_*.py`)
writes, per Rule-Async-QueueProcessor, a message-start process (immediate: no wait; delayed: timer catch event until variable
`processAt`), the worker settings and a field-by-field mapping. Job type `pega.queue.<Name>`; max attempts -> task retries,
no retries left -> incident (Pega broken queue); initial delay and delay factor -> retry backoff; threads per node -> worker threads.
Every Queue-For-Processing step in an activity is wired to its queue. The activity's own steps are application logic:
`handlers_stub.py` holds one function per activity to implement.
Verify: `python scripts/c8_9/test_queueproc_c8_9.py` and `python scripts/c8_9/c8run_queueproc_test.py` (see the script's `--help` for the c8run directory flag).

## Input and output

- **Input:** the plan items with `category: job-scheduler` (from `pega-to-camunda-integration-migration`) plus, per rule, the settings in the list below. `parser_integration.py` decodes them from the RAP into `parsed/specs/schedulers.json` (activity, mode, start time, time zone, node association, enabled). Anything it cannot decode is listed under `unresolved`: ask for those.
- **Output per rule:** a disposition and an artifact: BPMN timer start event (cron or ISO cycle), or a worker/boundary-timer design, plus warnings and a parity test.

Settings to collect from the Pega rule form: recurrence (kind and times), time zone, node association (all nodes vs any one node), node types, activity name and class, access group / requestor context.

## Get the input from a Pega archive

If you have a RAP zip and no spec yet, use the shared parser `../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py`.
Run `python -I ../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py <RAP.zip> --out-dir parsed --strict`, read `parsed/parse-report.json` first, then use `parsed/specs/schedulers.json`.

## Decision table

| Pega artifact | Camunda 8 default | Use an external scheduler instead when |
|---|---|---|
| Job Scheduler, recurring | Timer **start event**, `timeCycle` cron or `R/PT..` | business calendar, per-timezone cron, strict single-fire across clusters, or "all nodes" semantics |
| Job Scheduler, run on **all nodes** | Rarely a process; node housekeeping stays in the platform | always: Kubernetes DaemonSet / per-node job |
| Queue Processor (any) | Not handled by this skill: use `pega-queue-processor-to-camunda-c8-9`. Direct mapping: Kafka topic + Kafka Consumer connector on a message start event + job worker (`--entry kafka`, the default), whether or not the rule shows Kafka | `--entry message` only if the user says there will be no Kafka broker |
| Queue Processor, delayed | Same skill: timer catch event on `processAt` after the Kafka start | n/a |
| Legacy Agent | Treat as Job Scheduler or Queue Processor by agent type | n/a |
| SLA (Service Level) | **Boundary timer** on the user task: non-interrupting = escalation/goal, interrupting = hard deadline | n/a |

Rationale and the timer rules (cycle syntax, cron fields, redeploy behavior, lateness): read
`references/camunda-scheduling-options.md` when picking cron vs ISO or when a timer must be variable-driven.
Pega schedule types, queue-processor variants and node association: read `references/pega-scheduler-types.md`
when the rule's kind is unclear.

## Workflow

1. For each job scheduler, record the recurrence, zone and node association.
2. Generate timers from the parser output:
   `python scripts/schedule_to_camunda.py --spec parsed/specs/schedulers.json --name <SCHEDULER>` (omit `--name` for all). Or by hand:
   `python scripts/schedule_to_camunda.py --kind daily --time 07:00 --timezone Europe/London --run-on one-node --process-id daily-email-reminder`
   Kinds: `daily`, `multi-daily`, `weekly`, `monthly`, `yearly`, `interval`. Output is JSON: 6-field cron (`sec min hour dom month dow`), ISO cycle, BPMN snippet, warnings. Invalid input exits 2 with the valid values.
   Prefer the deterministic converter above where it supports the pattern; the script is the fallback for patterns it reports as unsupported.
3. Replace the Pega activity with service task(s): job worker (`zeebe:taskDefinition type`). Workers must be idempotent: jobs can be reassigned after the activation timeout.
4. For queue processors: do not choose an entry path here. Run `pega-queue-processor-to-camunda-c8-9` (Kafka Consumer connector is the default entry; retries, backoff and incident-on-exhaustion are generated).
5. Parity test: compare the first three firing times with the Pega schedule and check one forced failure.

## Gotchas

- A start-event timer expression is evaluated **at deployment**; it cannot be driven by process variables. Variable schedules need an external scheduler.
- Redeploying a process version cancels the previous version's timers (matched by process id), so deploy changes deliberately.
- `R/P1D` repeats 24h from deployment, not at a fixed clock time. Use cron when the clock time matters.
- Pega days 29-31 in short months need an explicit rule; cron simply skips the month.
- Timers can fire late under load, never early. A past date or zero duration fires immediately.
- Per-timezone cron behavior in Camunda 8 should be verified on the target version (forum reports exist; Zeebe evaluates cron in the broker's zone); fall back to a Kubernetes CronJob with `timeZone` calling the start API.
- A decoded `enabled: false` means the Pega job is switched off: confirm with the owner before creating a live Camunda timer.
- `DAILYREMAINDER`-style activities referenced by a scheduler are separate rules: convert their logic as part of the job, do not migrate the scheduler alone.

## Files

- `scripts/schedule_to_camunda.py`: timer generator (`--help` lists flags, examples, exit codes).
- `references/pega-scheduler-types.md`, `references/camunda-scheduling-options.md`.
