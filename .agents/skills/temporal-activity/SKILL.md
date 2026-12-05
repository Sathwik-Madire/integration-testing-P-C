---
name: temporal-activity
license: Proprietary
description: "Design, implement and configure Temporal Activities in the TypeScript, Python, Java and Go SDKs: timeouts, retries, heartbeats, local activities, idempotency. Use when writing an activity or choosing its timeouts and retry policy. Not for workflow code (use temporal-workflow)."
argument-hint: "[activity requirements or SDK target]"
---

# Temporal Activity Implementation

Temporal Activities encapsulate all non-deterministic operations, network I/O, database persistence, 3rd-party APIs, and external side effects.

## Timeout Profiles

Every activity invocation MUST specify at least one timeout:
- **`startToCloseTimeout`** (Most common): Max duration for a single attempt. Protects against hung worker threads or frozen API calls.
- **`scheduleToCloseTimeout`**: Total maximum time across all attempts/retries from initial scheduling to success.
- **`heartbeatTimeout`**: Required for activities taking > 30s. Workers send periodic heartbeats to prove they are alive; if a heartbeat is missed, the server re-dispatches the activity immediately.

---

## Retry Policies & Error Handling

Temporal automatically retries failed activities according to their RetryPolicy:
```typescript
{
  initialInterval: '1s',
  backoffCoefficient: 2.0,
  maximumInterval: '30s',
  maximumAttempts: 5,
  nonRetryableErrorTypes: ['InvalidCredentialsError', 'AccountNotFoundError', 'ValidationError']
}
```

### Non-Retryable Errors
Throw non-retryable errors for terminal failures where retrying will never succeed:
- **TypeScript**: `throw ApplicationFailure.nonRetryable('Invalid customer ID', 'ValidationError');`
- **Python**: `raise ApplicationError('Invalid customer ID', type='ValidationError', non_retryable=True)`
- **Java**: `throw ApplicationFailure.newNonRetryableFailure("Invalid customer ID", "ValidationError");`

---

## Local Activities vs Normal Activities

| Characteristic | Normal Activity | Local Activity |
|---|---|---|
| **Scheduling** | Recorded in server history, queued on task queue | Executed locally in the same worker process |
| **Server Roundtrips** | 3 events in history (Scheduled, Started, Closed) | 0 server roundtrips until workflow task completion |
| **Duration Limit** | Seconds to hours | **Short only (< 1-2 seconds)** |
| **Best For** | External REST APIs, DB transactions, long computations | In-memory token generation, fast read-only checks |

---

Local activity rules: they cannot heartbeat, are retried by the worker (with backoff inside the workflow task), and long retries extend workflow task time. Use them only for fast (< a few seconds), idempotent calls; otherwise use a normal activity.

---

## Heartbeating & Cancellation

- Call `heartbeat(details)` regularly in long activities; an activity only receives a **cancellation** request when it heartbeats.
- Resume from the last checkpoint on retry: TS `activityInfo().heartbeatDetails`, Python `activity.info().heartbeat_details`.
- Set `heartbeatTimeout` well below `startToCloseTimeout` (e.g. 30s vs 30m).

## Idempotency

Activities run **at least once**. Every external side effect must use an idempotency key, e.g. `${workflowId}-${activityId}` (TS `activityInfo()`, Python `activity.info()`), passed to the downstream API.

---

## Asynchronous Activity Completion

For long-running human tasks or third-party webhooks, the activity hands out its task token and returns without completing:
1. Inside the activity:
   - TypeScript: `const token = activityInfo().taskToken; /* store it */ throw new CompleteAsyncError();`
   - Python: `token = activity.info().task_token; ...; activity.raise_complete_async()`
   - Java: `ActivityExecutionContext ctx = Activity.getExecutionContext(); byte[] token = ctx.getTaskToken(); ctx.doNotCompleteOnReturn();`
   - Go: `info := activity.GetInfo(ctx); /* store info.TaskToken */ return nil, activity.ErrResultPending`
2. The external system completes it later with the token:
   - TypeScript: `await client.activity.complete(taskToken, result)`
   - Python: `await client.get_async_activity_handle(task_token=token).complete(result)`
   - Java: `client.newActivityCompletionClient().complete(token, result)`
   - Go: `client.CompleteActivity(ctx, token, result, nil)`

Keep a `heartbeatTimeout` (or `startToCloseTimeout`) on async activities so abandoned tokens eventually time out. Prefer Signals/Updates for human approvals unless an external system must hold the token.
