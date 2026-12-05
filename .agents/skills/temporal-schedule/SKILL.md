---
name: temporal-schedule
license: Proprietary
description: "Author, schedule and operate recurring Temporal workflows with Temporal Schedules and cron expressions, via the CLI or the SDKs. Use when a workflow must run on an interval or cron, or when a schedule must be paused, triggered, backfilled or inspected."
argument-hint: "[schedule ID or recurrence rule]"
---

# Temporal Schedules

Temporal Schedules manage recurring or cron-based workflow executions with first-class pausing, manual triggering, jitter, and historical backfills.

## Steps

1. Create the schedule with an interval or a cron expression (section 1).
2. Operate it with list, describe, pause, trigger and backfill (section 2).
3. Create or update schedules from code with the SDK (section 3).

---

## 1. Creating a Schedule via CLI

### With an Interval (e.g., Every 30 Minutes)
```bash
temporal schedule create \
  --schedule-id recurring-reconciliation \
  --interval 30m \
  --task-queue finance-tasks \
  --type runReconciliationWorkflow \
  --input '{"environment": "production"}'
```

### With a Cron Expression (e.g., Every Day at 2:00 AM UTC)
```bash
temporal schedule create \
  --schedule-id nightly-backup \
  --cron "0 2 * * *" \
  --task-queue backup-tasks \
  --type runBackupWorkflow
```

---

## 2. Managing Schedules

```bash
# List all active schedules
temporal schedule list

# Describe a schedule (view next run times, recent runs, pause status)
temporal schedule describe --schedule-id recurring-reconciliation

# Pause a schedule
temporal schedule pause --schedule-id recurring-reconciliation --reason "Under maintenance"

# Unpause a schedule
temporal schedule unpause --schedule-id recurring-reconciliation

# Trigger an immediate run outside the normal schedule
temporal schedule trigger --schedule-id recurring-reconciliation

# Backfill missed intervals (e.g. over the weekend)
temporal schedule backfill \
  --schedule-id recurring-reconciliation \
  --start-time 2026-10-10T00:00:00Z \
  --end-time 2026-10-12T00:00:00Z \
  --overlap-policy BufferAll
```

---

## 3. Creating Schedules via TypeScript SDK

```typescript
import { Client } from '@temporalio/client';

const client = new Client();
await client.schedule.create({
  scheduleId: 'daily-report-schedule',
  spec: {
    cronExpressions: ['0 9 * * 1-5'], // 9am Mon-Fri
  },
  action: {
    type: 'startWorkflow',
    workflowType: 'generateReportWorkflow',
    taskQueue: 'reporting-tasks',
    args: [{ format: 'PDF' }],
  },
});
```
