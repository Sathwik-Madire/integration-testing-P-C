---
name: temporal-testing
license: Proprietary
compatibility: Requires the toolchain of the chosen SDK (Node.js, Python, Java or Go).
description: "Test Temporal workflows and activities with time-skipping test environments, activity mocking and workflow replay tests across the TypeScript, Python, Java and Go SDKs. Use when writing or running tests for a workflow or activity, or when replay-testing a change to a running workflow type."
argument-hint: "[test suite type or workflow name]"
---

# Temporal Testing Suite

Temporal provides world-class testing utilities that allow testing multi-month workflows in milliseconds via time-skipping.

---

## 1. Time-Skipping Workflow Unit Tests

In time-skipping mode, when a workflow sleeps for 30 days (`sleep('30 days')`), the test server skips virtual time instantly without waiting real-world seconds.

### TypeScript Example (`@temporalio/testing`)
```typescript
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { moneyTransferWorkflow, approveSignal, getStatusQuery } from '../workflows/main';

describe('moneyTransferWorkflow', () => {
  let testEnv: TestWorkflowEnvironment;

  beforeAll(async () => {
    testEnv = await TestWorkflowEnvironment.createTimeSkipping();
  });

  afterAll(async () => {
    await testEnv?.teardown();
  });

  it('completes successfully after approval signal', async () => {
    const { client, nativeConnection } = testEnv;
    const taskQueue = 'test-queue';

    // Mock activities
    const mockActivities = {
      debitAccount: jest.fn().mockResolvedValue('TX-01'),
      creditAccount: jest.fn().mockResolvedValue('TX-02'),
    };

    const worker = await Worker.create({
      connection: nativeConnection,
      taskQueue,
      workflowsPath: require.resolve('../workflows/main'),
      activities: mockActivities,
    });

    await worker.runUntil(async () => {
      const handle = await client.workflow.start(moneyTransferWorkflow, {
        taskQueue,
        workflowId: 'test-wf-1',
        args: [{ fromId: 'A', toId: 'B', amount: 100 }],
      });

      // Send approval signal
      await handle.signal(approveSignal, true);

      // Verify query returns COMPLETED
      const result = await handle.result();
      expect(result).toBe('COMPLETED');
      expect(mockActivities.debitAccount).toHaveBeenCalledWith('A', 100);
      expect(mockActivities.creditAccount).toHaveBeenCalledWith('B', 100);
    });
  });
});
```

---

## 2. Replay Testing (Determinism Protection)

Whenever you edit workflow code, run a Replay Test against saved production execution histories. If your code introduced any non-deterministic change, the replayer fails immediately before deploying to production:

Capture histories with `temporal workflow show --workflow-id <id> --output json > histories/<id>.json`.

### TypeScript
```typescript
import { Worker } from '@temporalio/worker';
import { historyFromJSON } from '@temporalio/common/lib/proto-utils';
import historyJson from './histories/test-wf-1.json';

test('workflow code matches existing history', async () => {
  // Throws DeterminismViolationError if the code no longer matches the history
  await Worker.runReplayHistory(
    { workflowsPath: require.resolve('../workflows/main') },
    historyFromJSON(historyJson),
  );
});
```

### Python
```python
from temporalio.client import WorkflowHistory
from temporalio.worker import Replayer

async def test_replay():
    with open("histories/test-wf-1.json") as f:
        history = WorkflowHistory.from_json("test-wf-1", f.read())
    await Replayer(workflows=[MoneyTransferWorkflow]).replay_workflow(history)
```

### Java / Go
- Java: `WorkflowReplayer.replayWorkflowExecutionFromResource("histories/test-wf-1.json", MoneyTransferWorkflowImpl.class);`
- Go: `replayer := worker.NewWorkflowReplayer(); replayer.RegisterWorkflow(MoneyTransferWorkflow); err := replayer.ReplayWorkflowHistoryFromJSONFile(nil, "histories/test-wf-1.json")`

---

## 3. Python Time-Skipping Equivalent

```python
import pytest
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker
from temporalio import activity

@activity.defn(name="debit_account")
async def debit_mock(from_id: str, amount: float) -> str:
    return "TX-01"

@pytest.mark.asyncio
async def test_transfer_times_out_without_approval():
    async with await WorkflowEnvironment.start_time_skipping() as env:
        async with Worker(env.client, task_queue="test-queue",
                          workflows=[MoneyTransferWorkflow], activities=[debit_mock]):
            # 24h approval timer is skipped instantly
            result = await env.client.execute_workflow(
                MoneyTransferWorkflow.run, args=["A", "B", 100.0],
                id="test-wf-timeout", task_queue="test-queue")
            assert result == "REJECTED"
```
