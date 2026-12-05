# Temporal Workflow Standards

Comprehensive standards and architectural rules for designing and implementing Temporal workflows and activities across all supported SDKs (TypeScript, Python, Java, Go).

---

## 1. Core Paradigm: Workflows vs Activities

| Aspect | Workflow (Orchestrator) | Activity (Worker / Side-Effect) |
|---|---|---|
| **Determinism** | **STRICTLY DETERMINISTIC** — Must produce the exact same sequence of commands upon replay | **Non-deterministic allowed** — Network, DB, random, current time |
| **I/O & Network** | **NEVER** — No HTTP, no DB, no file read/write, no external systems | **YES** — All external side effects live here |
| **Duration** | Can sleep or run for seconds, months, or years without consuming resources | Finite execution (seconds to hours), bounded by timeouts |
| **Retries** | Workflow code itself is not retried; state is durable | Activities are automatically retried by Temporal Server on failure |
| **Testing** | Time-skipping test environments & history replay tests | Mocked unit tests and integration tests against real services |

---

## 2. The Strict Rules of Workflow Determinism

Violating determinism breaks Temporal event-history replay, causing `WorkflowExecutionException` or non-deterministic panics in production.

### How each SDK protects determinism

| SDK | Mechanism | Time | Random / UUID | Sleep / wait |
|---|---|---|---|---|
| **TypeScript** | Workflows run in a **V8 isolate sandbox** bundled by the worker. `Date`, `Math.random`, and `setTimeout` are **replaced with deterministic versions**; Node built-ins (`fs`, `http`, `process`, `crypto`) are unavailable. | `Date.now()` / `new Date()` are safe (return workflow task time) | `Math.random()` is safe (seeded); `uuid4()` from `@temporalio/workflow` | `sleep()`, `condition(fn, timeout)` |
| **Python** | Workflows run in a **sandbox** that restricts non-deterministic stdlib calls (raises `RestrictedWorkflowAccessError`). Third-party imports go through `workflow.unsafe.imports_passed_through()`. | `workflow.now()` — never `datetime.now()` / `time.time()` | `workflow.random()`, `workflow.uuid4()` | `asyncio.sleep()` (durable timer inside workflows), `workflow.wait_condition()` — never `time.sleep()` |
| **Java** | No sandbox — discipline only | `Workflow.currentTimeMillis()` | `Workflow.newRandom()`, `Workflow.randomUUID()` | `Workflow.sleep()`, `Workflow.await()` — never `Thread.sleep()` |
| **Go** | No sandbox — discipline only (`workflowcheck` static analyzer available) | `workflow.Now(ctx)` | `workflow.SideEffect` | `workflow.Sleep()`, `workflow.NewSelector`; never native goroutines/channels — use `workflow.Go`, `workflow.Channel` |

### Forbidden in Workflow Code (all SDKs):
1. **Direct I/O**: no HTTP clients (`fetch`, `axios`, `requests`, `httpx`), no DB pools, no filesystem (`fs`, `open()`), no environment reads (`process.env`, `os.environ`). Wrap all I/O in an Activity; pass config as workflow input.
2. **Unsandboxed clock / randomness**: in Python, Java, and Go use only the SDK APIs in the table above. (In TypeScript the sandbox already makes `Date` and `Math.random` deterministic.)
3. **Native threads / uncoordinated concurrency**: use Temporal primitives (`workflow.Go`, `Promise.all` over activities, `asyncio.gather` inside workflow).
4. **Non-deterministic iteration**: never branch on Go map iteration order or unordered sets.
5. **Changing command order in running workflows without versioning** — see §7.

---

## 3. Activity Timeouts & Resiliency

Every Activity invocation **MUST** define at least one timeout. An activity without timeouts can hang workers forever if downstream services freeze.

### Required Timeouts:
- **`startToCloseTimeout`** (Recommended): Maximum time allowed for a single activity execution attempt (e.g. `30s`, `2m`).
- **`scheduleToCloseTimeout`**: Maximum total time for the activity including all retries from schedule to completion (e.g. `10m`).
- **`heartbeatTimeout`**: Required for long-running activities (> 30 seconds) to detect dead workers promptly. Heartbeats are also the only way an activity learns it has been cancelled.
- Activities retry **indefinitely by default** (`maximumAttempts` unset). Always bound total time with `scheduleToCloseTimeout` or `maximumAttempts`.

### RetryPolicy Best Practices:
```typescript
{
  initialInterval: '1s',
  backoffCoefficient: 2.0,
  maximumInterval: '1m',
  maximumAttempts: 5,
  nonRetryableErrorTypes: ['InvalidCredentialsError', 'EntityNotFoundError', 'ValidationError']
}
```
- Non-retryable errors: Mark unrecoverable business errors (e.g. invalid account ID, invalid input) as non-retryable so the workflow fails or enters compensation immediately without wasting retry budget.

---

## 4. Interactions: Signals, Queries, and Updates

- **Signals (Asynchronous Inbound Events)**: Use for external state transitions (e.g. human manager approval, webhook arrival, payment receipt). The caller receives an immediate ACK when the signal is recorded in history.
- **Queries (Synchronous Read-Only Inspection)**: Use for real-time state inspection (e.g. `getStatus()`, `getProgress()`). Queries never modify workflow state and never write to history.
- **Updates (Synchronous Validated Mutations)**: Use when a caller needs to send input, validate it synchronously against current workflow state, execute a transition, and receive the return value in a single call.

---

## 5. Saga Pattern & Compensation

When a distributed multi-step transaction fails midway, use the Saga pattern:
1. Maintain a stack or list of compensation activities:
   ```typescript
   const compensations: Array<() => Promise<void>> = [];
   try {
     await activities.reserveInventory(orderId);
     compensations.push(() => activities.releaseInventory(orderId));

     await activities.chargeCreditCard(amount);
     compensations.push(() => activities.refundCreditCard(amount));

     await activities.shipOrder(orderId);
   } catch (err) {
     for (const compensate of compensations.reverse()) {
       await compensate();
     }
     throw err;
   }
   ```

---

## 6. Multi-SDK Syntax Guide

### TypeScript SDK:
- Workflow: `export async function myWorkflow(input: MyInput): Promise<MyResult>`
- Activity definition: `export async function myActivity(arg: string): Promise<string>`
- Proxying activities: `const { myActivity } = proxyActivities<typeof activities>({ startToCloseTimeout: '1m' });`

### Python SDK (`temporalio`):
- Workflow: `@workflow.defn class MyWorkflow: @workflow.run async def run(self, input: MyInput) -> MyResult:`
- Activity: `@activity.defn async def my_activity(input: str) -> str:`
- Execution: `await workflow.execute_activity(my_activity, arg, start_to_close_timeout=timedelta(minutes=1))`

### Java SDK:
- Workflow: `@WorkflowInterface public interface MyWorkflow { @WorkflowMethod MyResult execute(MyInput input); }`
- Activity: `@ActivityInterface public interface MyActivities { @ActivityMethod String executeActivity(String arg); }`
- Spring Boot starter: `@WorkflowImpl(taskQueues = "my-queue")`, `@ActivityImpl`

### Go SDK:
- Workflow: `func MyWorkflow(ctx workflow.Context, input MyInput) (MyResult, error)`
- Activity: `func MyActivity(ctx context.Context, input string) (string, error)`
- Execution: `workflow.ExecuteActivity(ctx, MyActivity, arg).Get(ctx, &result)`

---

## 7. Long-Running & Heavy Workflows

- **History limits**: a single execution is hard-limited to **51,200 events / 50 MB** of history (warnings from 10,240 events / 10 MB). Long loops, agent loops, and polling workflows MUST call **Continue-As-New** before that, carrying state forward as input:
  - TypeScript: `if (workflowInfo().continueAsNewSuggested) await continueAsNew<typeof myWorkflow>(state);`
  - Python: `if workflow.info().is_continue_as_new_suggested(): workflow.continue_as_new(state)`
  - Drain signal/update handlers before continuing (`await condition(allHandlersFinished)` / `await workflow.wait_condition(workflow.all_handlers_finished)`).
- **Payload size**: keep each payload < 2 MB (hard limit 4 MB per gRPC message). Store large blobs externally and pass references.
- **Fan-out**: spread > ~1,000 children/activities across child workflows (each with its own history) instead of one parent.
- **Versioning**: any change to command order of a workflow type with running executions requires `patched('change-id')` (TS) / `workflow.patched("change-id")` (Python) / `Workflow.getVersion` (Java) / `workflow.GetVersion` (Go), or Worker Versioning (build IDs). Verify with replay tests against captured histories before deploying.
- **Idempotency**: activities may run more than once (at-least-once). Use a business idempotency key (e.g. `workflowId + activityId`) on every external side effect. Use meaningful business `workflowId`s with an explicit ID reuse/conflict policy to dedupe starts.
- **Updates**: validate inputs in an update validator (rejections are not written to history); use `WithStart` (Update-With-Start / Signal-With-Start) for lazily created entity workflows.
- **Timeouts**: prefer `workflowRunTimeout` / `workflowExecutionTimeout` only when business rules require a hard deadline — model business deadlines with timers so they can be handled gracefully.
