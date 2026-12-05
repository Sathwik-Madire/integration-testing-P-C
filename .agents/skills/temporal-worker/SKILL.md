---
name: temporal-worker
license: Proprietary
description: "Configure, scale and run Temporal Workers across the TypeScript, Python, Java and Go SDKs: task queues, concurrency, bundling, shutdown. Use when creating or changing a worker, tuning throughput, or diagnosing a worker that does not poll. Not for activity design (use temporal-activity)."
argument-hint: "[worker topology or task queue name]"
---

# Temporal Worker Architecture

Temporal Workers are backend services that connect to the Temporal Cluster via gRPC, poll task queues for Workflow Tasks and Activity Tasks, and execute them locally.

## Worker Process Structure

### 1. TypeScript Worker (`@temporalio/worker`)
```typescript
import { Worker, NativeConnection } from '@temporalio/worker';
import * as activities from './activities';

async function run() {
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS || 'localhost:7233',
  });

  const worker = await Worker.create({
    connection,
    namespace: 'default',
    taskQueue: 'loan-origination-tasks',
    workflowsPath: require.resolve('./workflows'),
    activities,
    maxConcurrentActivityExecutions: 100,
    maxConcurrentWorkflowTaskExecutions: 50,
  });

  console.log('Worker started, listening on taskQueue: loan-origination-tasks');
  await worker.run();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

### 2. Python Worker (`temporalio.worker`)
```python
import asyncio
import os
from temporalio.client import Client
from temporalio.worker import Worker
from activities import debit_account, credit_account
from workflows import MoneyTransferWorkflow

async def main():
    client = await Client.connect(os.getenv("TEMPORAL_ADDRESS", "localhost:7233"))
    worker = Worker(
        client,
        task_queue="money-transfer-tasks",
        workflows=[MoneyTransferWorkflow],
        activities=[debit_account, credit_account],
        max_concurrent_activities=100
    )
    print("Worker started on task queue: money-transfer-tasks")
    await worker.run()

if __name__ == "__main__":
    asyncio.run(main())
```

---

## Concurrency & Performance Tuning

- **`maxConcurrentActivityExecutions`**: Number of activities executed in parallel. Increase for I/O bound workloads (default 100).
- **`maxConcurrentWorkflowTaskExecutions`**: Number of workflow state-machine steps evaluated in parallel.
- **Dedicated Task Queues**: Split heavy CPU / AI model inference workloads onto dedicated task queues with specialized worker pools.
- **Sticky cache**: `maxCachedWorkflows` (TS) / `max_cached_workflows` (Python) keeps workflow state in memory to avoid full replays; size it to RAM for heavy workloads.
- **Pollers**: raise `maxConcurrentActivityTaskPolls` / `maxConcurrentWorkflowTaskPolls` when the Web UI shows schedule-to-start latency backlog.
- **Rate limits**: `maxActivitiesPerSecond` (per worker) and `maxTaskQueueActivitiesPerSecond` (per task queue, server enforced) protect downstream systems.
- Scale horizontally: add worker replicas on the same task queue — Temporal load-balances automatically.

---

## Workflow Bundling (TypeScript)

`workflowsPath` makes the worker bundle workflow code with webpack into the V8 isolate sandbox at startup. For production, pre-bundle once and pass `workflowBundle`:
```typescript
import { bundleWorkflowCode } from '@temporalio/worker';
const { code } = await bundleWorkflowCode({ workflowsPath: require.resolve('./workflows') });
// write code to dist/workflow-bundle.js, then:
Worker.create({ workflowBundle: { codePath: require.resolve('./workflow-bundle.js') }, ... });
```

---

## Graceful Shutdown

- TypeScript: the worker shuts down on `SIGINT`/`SIGTERM` by default; set `shutdownGraceTime: '30s'` so in-flight activities can finish (they see cancellation via heartbeat).
- Python: `await worker.shutdown()` from a signal handler, with `graceful_shutdown_timeout=timedelta(seconds=30)` on `Worker(...)`.
- Kubernetes: set `terminationGracePeriodSeconds` above the grace time.
