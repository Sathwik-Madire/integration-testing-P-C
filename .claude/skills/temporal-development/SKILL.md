---
name: temporal-development
license: Proprietary
description: Temporal architectural decision matrix. Use when deciding between Workflows vs Activities, Normal vs Local Activities, Signals vs Queries vs Updates, Child Workflows vs Activities, and Sagas vs Retries.
argument-hint: "[integration point or architectural decision]"
---

# Temporal Architectural Decision Matrix

Use this matrix to make deterministic, high-performance architectural choices during Stage 2 Phase 1 of the build pipeline.

---

## Decision Matrix Walkthrough

### 1. Workflow vs Activity
- **Workflow**: Coordinates business logic, sequencing, branch decisions, timers, and orchestrates calls. Must be strictly deterministic.
- **Activity**: Interacts with the real world (HTTP, SQL, Stripe, Twilio, OpenAI, email, filesystem, random, system time).

### 2. Normal Activity vs Local Activity
```
Is the operation strictly internal, non-blocking, and executes in < 1-2 seconds?
  ├── YES ──► Is it idempotent and avoids external RPC calls?
  │             ├── YES ──► LOCAL ACTIVITY (No server history roundtrip; lowest latency)
  │             └── NO  ──► NORMAL ACTIVITY
  └── NO  ──► NORMAL ACTIVITY (Dispatched via task queue, full retry policy & heartbeating)
```

### 3. Signal vs Query vs Update
```
What is the nature of the caller's interaction?
  ├── Read-only inspection of workflow state?
  │     └──► QUERY (Synchronous, zero history cost, returns state immediately)
  │
  ├── External event notification where caller does not wait for a return value?
  │     └──► SIGNAL (Asynchronous fire-and-forget, recorded in history)
  │
  └── Caller sends input, workflow validates it, mutates state, and returns a value?
        └──► UPDATE (Synchronous validated mutation, returns result in a single RPC)
```

### 4. Child Workflow vs Activity
```
Does the sub-operation require:
  - Its own independent event history (to avoid overflowing a single workflow's 50,000 event limit)?
  - Its own isolated cancellation scope?
  - Independent lifecycle / ownership?
      ├── YES ──► CHILD WORKFLOW
      └── NO  ──► ACTIVITY
```

### 5. Temporal Schedule vs Workflow Sleep
- **Temporal Schedule**: For standing, recurring cron jobs (e.g. "Run daily at midnight", "Every 15 minutes"). Survives cluster restarts and has built-in pause, backfill, and jitter.
- **Workflow Sleep (`sleep('7 days')`)**: For temporal delays scoped to a specific business instance (e.g. "Wait 7 days for user response before escalating").

### 6. Automatic Retry vs Saga Compensation
- **Automatic Retry**: For transient infrastructure glitches (network timeouts, rate limits, 503s). Handled automatically by Activity RetryPolicy.
- **Saga Compensation**: For business rejections occurring after previous permanent mutations have succeeded across multiple independent microservices (e.g. undoing inventory reservation when credit card charge fails).

Before stating a Temporal concept, SDK API or CLI option from memory, verify it with the `temporal-docs` skill.
