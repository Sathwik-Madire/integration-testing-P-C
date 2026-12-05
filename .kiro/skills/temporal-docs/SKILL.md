---
name: temporal-docs
license: Proprietary
description: "Documentation, API references, architecture guides and pattern catalogs for Temporal. Use when you need to look up or verify a Temporal concept, SDK API, CLI option or pattern before stating specifics, or when the user asks how Temporal does something."
argument-hint: "[topic or concept]"
---

# Temporal Documentation & Reference Guide

Official documentation reference for Temporal Technologies orchestration platform.

## Key Official Resources
- **Temporal Official Docs**: [https://docs.temporal.io](https://docs.temporal.io)
- **Temporal GitHub Repository**: [https://github.com/temporalio/temporal](https://github.com/temporalio/temporal)
- **Temporal TypeScript SDK**: [https://typescript.temporal.io](https://typescript.temporal.io)
- **Temporal Python SDK**: [https://python.temporal.io](https://python.temporal.io)
- **Temporal Java SDK**: [https://docs.temporal.io/develop/java](https://docs.temporal.io/develop/java)
- **Temporal Go SDK**: [https://docs.temporal.io/develop/go](https://docs.temporal.io/develop/go)

---

## Core Concepts Glossary

| Concept | Definition |
|---|---|
| **Workflow** | Resilient, stateful, deterministic function modeling a business process. Survives process crashes. |
| **Activity** | A unit of non-deterministic work (I/O, network, database) executed by a worker and retried by Temporal Server. |
| **Worker** | A process hosted by you that connects to the Temporal Server, polls task queues, and runs workflows & activities. |
| **Task Queue** | A FIFO routing mechanism in Temporal Server where activities and workflows are dispatched to matching workers. |
| **Event History** | An append-only log of events recorded by the Temporal Cluster that represents the state changes of a workflow execution. |
| **Signal** | An asynchronous message sent to a running workflow instance to alter its state or notify it of an external event. |
| **Query** | A synchronous, read-only inspection of a workflow's state that does not produce any event in history. |
| **Update** | A synchronous call that validates, mutates workflow state, and returns a result in a single request. |
| **Schedule** | A Temporal entity that triggers workflows on recurring intervals or cron expressions with backfill support. |
| **Nexus** | Temporal's cross-namespace and cross-organization orchestration service for distributed teams. |
