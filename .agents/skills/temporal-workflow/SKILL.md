---
name: temporal-workflow
license: Proprietary
description: "Authors and validates deterministic Temporal workflows in TypeScript, Python, Java and Go: child workflows, timers, signals, queries, updates, sagas. Use when writing or reviewing a workflow definition for determinism. Not for activities (use temporal-activity)."
argument-hint: "[workflow requirements or SDK target]"
---

# Temporal Workflow Authoring

Author executable, deterministic Temporal workflows across all supported SDKs (TypeScript, Python, Java, Go). Workflows orchestrate Activities, child workflows, timers, and external interactions.

## Strict Determinism Rules

Temporal workflows execute by event sourcing and history replay. Any non-deterministic behavior will crash replay during worker restarts:
1. **No direct I/O**: Never call `fetch`, `axios`, `requests`, `httpx`, `fs`, `open`, env vars, or SQL databases from workflow code. All I/O belongs in Activities.
2. **Time & randomness via SDK APIs**:
   - TypeScript: the V8 isolate sandbox replaces `Date` and `Math.random` with deterministic versions, so they are safe. Use `uuid4()` from `@temporalio/workflow`; never import `crypto`/`uuid` packages.
   - Python: `workflow.now()`, `workflow.random()`, `workflow.uuid4()`; never `datetime.now()`, `random.*`, `uuid.uuid4()`, `time.sleep()`.
   - Java: `Workflow.currentTimeMillis()`, `Workflow.newRandom()`, `Workflow.randomUUID()`, `Workflow.sleep()`.
   - Go: `workflow.Now(ctx)`, `workflow.SideEffect`, `workflow.Sleep`, `workflow.Go` (never native goroutines).
3. **No global mutable state**: Do not mutate module-level variables shared across workflow instances.
4. **Version every change** to the command sequence of a workflow type with running executions (`patched('change-id')` / `workflow.patched("change-id")`), and replay-test against captured histories.
5. **Continue-As-New** before the history limit (51,200 events / 50 MB) for long loops — see `.claude/standards/temporal-workflow.md` §7.

---

## SDK Implementation Patterns

### 1. TypeScript SDK (`@temporalio/workflow`)
```typescript
import { proxyActivities, condition, defineSignal, defineQuery, setHandler } from '@temporalio/workflow';
import type * as activities from '../activities';

const { debitAccount, creditAccount } = proxyActivities<typeof activities>({
  startToCloseTimeout: '1m',
  retry: { maximumAttempts: 5 }
});

export const approveSignal = defineSignal<[boolean]>('approveTransfer');
export const getStatusQuery = defineQuery<string>('getStatus');

export async function moneyTransferWorkflow(input: { fromId: string; toId: string; amount: number }): Promise<string> {
  let status = 'PENDING_APPROVAL';
  let approved = false;
  let decided = false;

  setHandler(getStatusQuery, () => status);
  setHandler(approveSignal, (isApproved) => { approved = isApproved; decided = true; });

  // Wait for the approval signal, or give up after 24 hours.
  // condition() resolves true as soon as the predicate holds, false on timeout.
  const signalled = await condition(() => decided, '24 hours');
  if (!signalled || !approved) {
    status = 'REJECTED';
    return status;
  }

  status = 'PROCESSING';
  await debitAccount(input.fromId, input.amount);
  await creditAccount(input.toId, input.amount);
  status = 'COMPLETED';
  return status;
}
```

### 2. Python SDK (`temporalio`)
```python
import asyncio
from datetime import timedelta
from temporalio import workflow

with workflow.unsafe.imports_passed_through():
    from activities import debit_account, credit_account

@workflow.defn
class MoneyTransferWorkflow:
    def __init__(self):
        self._status = "PENDING"
        self._approved = False
        self._decided = False

    @workflow.signal
    def approve_transfer(self, approved: bool) -> None:
        self._approved = approved
        self._decided = True

    @workflow.query
    def get_status(self) -> str:
        return self._status

    @workflow.run
    async def run(self, from_id: str, to_id: str, amount: float) -> str:
        # wait_condition raises asyncio.TimeoutError when the timeout elapses
        try:
            await workflow.wait_condition(lambda: self._decided, timeout=timedelta(hours=24))
        except asyncio.TimeoutError:
            self._approved = False
        if not self._approved:
            self._status = "REJECTED"
            return self._status

        await workflow.execute_activity(debit_account, args=[from_id, amount], start_to_close_timeout=timedelta(minutes=1))
        await workflow.execute_activity(credit_account, args=[to_id, amount], start_to_close_timeout=timedelta(minutes=1))
        self._status = "COMPLETED"
        return self._status
```

---

## Saga & Compensation Pattern

Always store compensation closures when executing multi-phase distributed side effects:
```typescript
const compensations: Array<() => Promise<void>> = [];
try {
  await debitAccount(sourceId, amount);
  compensations.push(() => refundAccount(sourceId, amount));

  await transferExternal(targetId, amount);
} catch (err) {
  // Execute compensations in reverse order
  for (const compensate of compensations.reverse()) {
    await compensate();
  }
  throw err;
}
```

Before stating a Temporal concept, SDK API or CLI option from memory, verify it with the `temporal-docs` skill.
