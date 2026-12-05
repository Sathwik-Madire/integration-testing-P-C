---
name: temporal-workflow-mgmt
license: Proprietary
compatibility: Requires the Temporal CLI and a running Temporal server.
description: "Inspect, query, signal, update and manage running Temporal workflow executions via the CLI and client SDKs. Use when the user wants to list, describe, start, signal, query, update, cancel, terminate or reset a workflow execution."
argument-hint: "[workflow ID or management operation]"
---

# Temporal Workflow Management

Manage active and completed Temporal workflow executions from the command line or scripts.

---

## 1. Starting a Workflow

```bash
temporal workflow start \
  --task-queue money-transfer-tasks \
  --type moneyTransferWorkflow \
  --workflow-id transfer-101 \
  --input '{"fromId": "acc-1", "toId": "acc-2", "amount": 250}'
```

To start and wait for completion in one command:
```bash
temporal workflow execute \
  --task-queue money-transfer-tasks \
  --type moneyTransferWorkflow \
  --workflow-id transfer-101 \
  --input '{"fromId": "acc-1", "toId": "acc-2", "amount": 250}'
```

---

## 2. Inspecting State & Event History

```bash
# Get current execution status, task queue, and pending activities
temporal workflow describe --workflow-id transfer-101

# Inspect complete event history table
temporal workflow show --workflow-id transfer-101

# Export event history to JSON (useful for replay testing!)
temporal workflow show --workflow-id transfer-101 --output json > history.json
```

---

## 3. Querying Workflow State (Read-Only)

Queries inspect internal state without writing any history events:
```bash
temporal workflow query \
  --workflow-id transfer-101 \
  --type getStatus
```

---

## 4. Sending Signals (Asynchronous Events)

Signals send external notifications (e.g. human manager approval):
```bash
temporal workflow signal \
  --workflow-id transfer-101 \
  --name approveTransfer \
  --input 'true'
```

---

## 5. Dispatching Updates (Synchronous Mutations)

Updates synchronously validate, mutate state, and return a result:
```bash
temporal workflow update \
  --workflow-id transfer-101 \
  --name updateBeneficiary \
  --input '{"newBeneficiary": "acc-99"}'
```

---

## 6. Canceling or Terminating

- **Cancel** (Graceful): Delivers a cancellation request to the workflow, allowing it to execute cleanup or saga compensations:
  ```bash
  temporal workflow cancel --workflow-id transfer-101
  ```
- **Terminate** (Forced): Immediately halts workflow execution without running cleanup:
  ```bash
  temporal workflow terminate --workflow-id transfer-101 --reason "Fraud suspected"
  ```
