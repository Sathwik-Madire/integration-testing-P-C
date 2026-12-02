# Camunda 7 scheduling options

Verified against Camunda docs during research unless tagged [unverified]. Re-check against the user's exact 7.x version.

## Contents
1. Camunda 7 timers
2. External scheduler pattern
3. Worker patterns for the former activity

## 1. Camunda 7 timers (https://docs.camunda.org/manual/7.21/reference/bpmn20/events/timer-events/)
- Timer events create jobs in `ACT_RU_JOB`; the job executor acquires and runs them; never before due.
- Timer start events support date, duration, cycle; cycle accepts ISO 8601 or cron (Quartz style: needs `?` in day-of-month or day-of-week).
- Scheduled at deployment. Job executor is off by default for an embedded engine, on for a shared engine.
- Cron is evaluated in the JVM default time zone of the engine [unverified: confirm on your version]; a per-rule zone needs an external scheduler.
- Variable-driven schedules are not possible on a start event; use an external scheduler.

## 2. External scheduler pattern
Use Kubernetes CronJob (supports `timeZone`), Quartz or Spring `@Scheduled` that calls the start API:
`POST /engine-rest/process-definition/key/{key}/start`.
Choose it for business calendars, per-timezone firing, variable-driven schedules, strict single-fire control, per-node jobs.

## 3. Worker patterns for the former activity
- External Task: fetch-and-lock worker (`camunda:type="external"` with `camunda:topic`); lock duration then reassignment (be idempotent); fail with retries and retry timeout; incident at zero retries. `JavaDelegate` runs in-engine and is an alternative when the logic may live inside the engine JVM.
- Queue-processor style: one process instance per item started by message correlation, the REST start call, or a consumer that calls the engine.
- SLA: boundary timer on the user task (non-interrupting = escalation), task `dueDate` / `followUpDate` for display.
