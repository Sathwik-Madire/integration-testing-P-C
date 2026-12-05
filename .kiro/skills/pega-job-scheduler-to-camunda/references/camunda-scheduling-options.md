# Camunda scheduling options

Verified against Camunda docs during research unless tagged [unverified]. Camunda 8 pages fetched were partly 8.10 text;
re-check against the user's exact version.

## Contents
1. Camunda 8 timers
2. Camunda 7 timers
3. External scheduler pattern
4. Worker patterns for the former activity

## 1. Camunda 8 timers (https://docs.camunda.io/docs/components/modeler/bpmn/timer-events/)
- **Timer start event**: `timeDate` or `timeCycle`. Scheduled on deployment; creates a new instance each time it fires.
- Cycle: ISO 8601 repeating interval `R[n]/[start]/[duration]` (`R5/PT10S`, `R/P1D`) or a **cron** expression, 6 fields with seconds, e.g. `0 0 9-17 * * MON-FRI`.
- Redeploying a new version cancels the timers of the previous version (matched by process id).
- Timers may fire late under load, never early. A time date needs a zone or offset. A past date or zero/negative duration fires immediately.
- Expressions on start events are evaluated at deployment: no variable-driven cycle.
- Non-interrupting boundary timer with a plain duration fires once; use a cycle for repetition. Interrupting boundary timers take duration or date only (timeouts).
- Intermediate catch timers take duration or date.
- Per-timezone cron: forum thread suggests this is a risk (https://forum.camunda.io/t/time-cycle-event-with-timezone/49053): verify.

## 2. Camunda 7 timers (https://docs.camunda.org/manual/7.21/reference/bpmn20/events/timer-events/)
- Timer events create jobs in `ACT_RU_JOB`; the job executor acquires and runs them; never before due.
- Timer start events support date, duration, cycle; cycle accepts ISO 8601 or cron (Quartz style: needs `?` in day-of-month or day-of-week).
- Scheduled at deployment. Job executor is off by default for an embedded engine, on for a shared engine.

## 3. External scheduler pattern (any version)
Use Kubernetes CronJob (supports `timeZone`), Quartz or Spring `@Scheduled` that calls the start API:
- C8: `POST /v2/process-instances` with a client-credentials token (needs CREATE_PROCESS_INSTANCE).
- C7: `POST /engine-rest/process-definition/key/{key}/start`.
Choose it for business calendars, per-timezone firing, variable-driven schedules, strict single-fire control, per-node jobs.

## 4. Worker patterns for the former activity
- C8 job worker: `<zeebe:taskDefinition type="..."/>`, case-sensitive type, long polling or job streaming, activation timeout then reassignment (be idempotent), fail with retries and optional backoff, incident at zero retries. Java client / Spring Boot starter `@JobWorker`.
- C7 External Task: fetch-and-lock worker; closest match to C8 workers. `JavaDelegate` runs in-engine and does not move to C8.
- Queue-processor style: one process instance per item started by message, API, or a Kafka/RabbitMQ consumer connector.
- SLA: boundary timer on the user task (non-interrupting = escalation), `dueDate` / `followUpDate` for display.
