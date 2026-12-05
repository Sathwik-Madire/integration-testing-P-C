# Camunda 7.24 scheduling options

Reference for `pega-job-scheduler-to-camunda7`.

## Contents
1. Camunda 7 timers and Job Executor
2. Quartz cron syntax
3. External scheduler pattern
4. External Tasks vs JavaDelegates for activities

## 1. Camunda 7 timers and Job Executor
- Timer events create jobs in `ACT_RU_JOB`; the Job Executor acquires and executes them at or after due time (never early).
- Timer start events accept `timeDate`, `timeDuration`, or `timeCycle` (ISO 8601 or Quartz cron), scheduled at deployment.
- Redeploying a process definition updates future start timers for that process definition key.
- In embedded Spring Boot setups, ensure `camunda.bpm.job-execution.enabled=true`.

## 2. Quartz cron syntax
Camunda 7 uses **Quartz** 6/7-field cron expressions (`sec min hour dom month dow [year]`) and requires `?` in exactly one of `dom` (day-of-month) or `dow` (day-of-week), e.g., `0 0 7 ? * *` for daily at 07:00 or `0 30 9 ? * MON,WED`. `schedule_to_camunda.py` formats valid Quartz cron automatically.

## 3. External scheduler pattern
Use Kubernetes `CronJob` (`timeZone`), Spring `@Scheduled`, or Quartz calling `POST /engine-rest/process-definition/key/{key}/start` when you need business calendars, variable-driven schedules, or per-node OS housekeeping.

## 4. External Tasks vs JavaDelegates for activities
- **External Task (`camunda:type="external"`):** Best for remote/slow calls, isolated scaling, and decoupled workers with fetch-and-lock retries.
- **`JavaDelegate`:** In-engine execution with `camunda:asyncBefore="true"` and `camunda:failedJobRetryTimeCycle` (`R3/PT30S`).
- **SLA:** Map goal to `camunda:followUpDate`, deadline to `camunda:dueDate`, and passed-deadline escalation to a boundary timer event on the user task.
