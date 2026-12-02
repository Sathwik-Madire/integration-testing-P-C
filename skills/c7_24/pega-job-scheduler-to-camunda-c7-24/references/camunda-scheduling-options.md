# Camunda 7.24 scheduling options

Checked against the Camunda 7.24 manual and a live Camunda Run 7.24.0 engine; anything not confirmed is tagged [verify].

## Contents
1. Camunda 7.24 timers
2. External scheduler pattern
3. Worker patterns for the former activity

## 1. Camunda 7.24 timers (https://docs.camunda.org/manual/7.24/reference/bpmn20/events/timer-events/)
- Timer events create jobs; the job executor acquires and runs them ("timers are only fired when the Job Executor is enabled"). A job is acquired only after its due date; under high load a timer can run significantly later than its due date (https://docs.camunda.org/manual/7.24/user-guide/process-engine/the-job-executor/).
- Job executor: not activated by default for an embedded engine (`jobExecutorActivate=true` to start it), activated by default for a shared engine; idle acquisition waits up to `maxWait`, default 60 s. Camunda Run 7.24.0 fires timers by default (verified live).
- Timer start events: "scheduled as soon as process is deployed"; a subprocess cannot have one. Calling a start method additionally starts an instance. Redeploying the same key replaced the timer job (verified live; the manual is silent).
- Cycles: ISO 8601 repeating intervals (`R3/PT10H`, `R4/2022-03-11T12:13+01/PT5M`) or cron. `R/P1D`, `R/PT15M` are not in the manual but were accepted live; first due date = deployment + one period.
- Cron: 6 fields, seconds first (manual example `0 0/5 * * * ?`), "see Spring CronExpression"; it is not described as Quartz in 7.24. Verified live: `?` is accepted but not required, `L`, `L-1`, `LW`, `MON#1` and `MON-FRI` parse, a 7th part (zone name) is rejected (ENGINE-09026).
- Time zone: zone-less dates are interpreted "in the local time zone of the JVM executing the process" (manual); cron zone is not stated in the manual, and live `0 0 9 * * ?` was due 09:00 in the JVM zone. A per-rule zone needs an external scheduler.
- Expressions (`${duration}`, `#{myBean.getCycle()}`) are allowed in timer definitions; time-cycle re-evaluation is off unless `reevaluateTimeCycleWhenDue=true`. A start event has no process variables; variable-driven schedules need an external scheduler [verify].
- Boundary timers: interrupting by default; `cancelActivity="false"` = non-interrupting; the manual's example uses `timeDuration` (`PT4H`) and mentions cycles for multiple reminders on overdue user tasks.
- Deployment needs `camunda:historyTimeToLive` (or an engine default), else ENGINE-12018 (verified live).

## 2. External scheduler pattern
Use Kubernetes CronJob (supports `timeZone`), Quartz or Spring `@Scheduled` that calls the start API:
`POST /engine-rest/process-definition/key/{key}/start` (exists in the 7.24 OpenAPI; verified live).
Choose it for business calendars, per-timezone firing, variable-driven schedules, strict single-fire control, per-node jobs.

## 3. Worker patterns for the former activity
- External Task (https://docs.camunda.org/manual/7.24/user-guide/process-engine/external-tasks/): fetch-and-lock worker (`camunda:type="external"` with `camunda:topic`); after the lock expires another worker can fetch the task (be idempotent); the engine does not decrement retries, the worker reports `retries - 1` with a `retryTimeout`; at retries 0 the task is no longer fetched and an incident is created. `PUT /external-task/{id}/retries` exists in the OpenAPI. `JavaDelegate` runs in-engine as an alternative.
- Queue-processor style: one process instance per item started by message correlation (`POST /message`), the REST start call, or a consumer that calls the engine.
- SLA: boundary timer on the user task (non-interrupting = escalation), `camunda:dueDate` / `camunda:followUpDate` on the user task (Date, ISO 8601 or expression; https://docs.camunda.org/manual/7.24/reference/bpmn20/tasks/user-task/).
- Job retries: the manual says default 2 ("tried three times in total"); `failedJobRetryTimeCycle` e.g. `R5/PT5M` sets retries and delay; incident at 0 retries.
