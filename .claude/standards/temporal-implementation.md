# Temporal Implementation Standards

Authoritative implementation conventions for workflows, activities, workers, database persistence, frontend UI, and test suites across all supported Temporal SDKs (TypeScript, Python, Java, Go).

---

## 0. Java Base Package

Java base package: the project slug without hyphens (`it-support-ticket-triage` gives `itsupporttickettriage`), directly under `src/main/java` and `src/test/java`; never `com` or an organization segment.

## 1. Multi-SDK Language Stacks

### A. TypeScript / Node.js Stack (Default Modern Stack)
| Component | Technology | Version / Rule |
|---|---|---|
| Runtime | Node.js | >= 20.x |
| Temporal SDK | `@temporalio/workflow`, `@temporalio/activity`, `@temporalio/worker`, `@temporalio/client` | ^1.11.x |
| Workflow Sandbox | V8 Isolates | Strict determinism enforced by Temporal bundler |
| Backend Gateway | Express or Fastify with TypeScript | REST endpoints that trigger/query/signal workflows |
| Testing | `@temporalio/testing`, `jest` or `vitest` | `TestWorkflowEnvironment.createTimeSkipping()` |

### B. Python Stack (`temporalio`)
| Component | Technology | Version / Rule |
|---|---|---|
| Runtime | Python | >= 3.10 |
| Temporal SDK | `temporalio` | ^1.7.x |
| Backend Gateway | FastAPI + Pydantic v2 | Async endpoints communicating with Temporal Client |
| Testing | `temporalio.testing`, `pytest`, `pytest-asyncio` | `WorkflowEnvironment.start_time_skipping()` |

### C. Java / Spring Boot Stack
| Component | Technology | Version / Rule |
|---|---|---|
| Runtime | Java (JDK) | 21 |
| Framework | Spring Boot | 3.3.x |
| Temporal SDK | `io.temporal:temporal-sdk` | ^1.25.x |
| Testing | `temporal-testing`, `junit-jupiter`, `testcontainers` | `TestWorkflowEnvironment` |

### D. Go Stack
| Component | Technology | Version / Rule |
|---|---|---|
| Runtime | Go | >= 1.22 |
| Temporal SDK | `go.temporal.io/sdk` | ^1.29.x |
| Testing | `go.temporal.io/sdk/testsuite` | `testsuite.WorkflowTestSuite` |

---

## 2. Activity Implementation Patterns

1. **Idempotency by Default**:
   - Because Temporal retries failed activities automatically, activities must be idempotent.
   - Use the workflow run ID, workflow ID, or business request ID as an idempotency key when mutating downstream databases or calling payment gateways.
2. **Context & Heartbeating**:
   - For activities that take longer than 30 seconds, invoke `activity.heartbeat()` periodically.
   - Listen for activity cancellation context so workers stop promptly if a workflow cancels the activity.
3. **Structured Errors**:
   - Categorize errors into:
     - **Transient Errors**: Network timeouts, 503s, DB deadlock — let Temporal retry automatically.
     - **Terminal Business Errors**: Wrap in non-retryable application failure (e.g. `ApplicationFailure.nonRetryable(...)`).

---

## 3. Worker Implementation Pattern

Workers are long-running processes that poll task queues and execute workflows/activities:
- **Dedicated Task Queues**: Assign canonical kebab-case task queue names, e.g. `<project-slug>-tasks`.
- **Worker Configuration**:
  ```typescript
  const worker = await Worker.create({
    connection,
    namespace: 'default',
    taskQueue: 'my-project-tasks',
    workflowsPath: require.resolve('./workflows'),
    activities,
  });
  await worker.run();
  ```
- **Graceful Shutdown**: Always wire SIGINT/SIGTERM handlers to close worker polling loops cleanly.

---

## 4. Frontend & Client Gateway

- **Temporal Client Integration**: The frontend (React + Vite) communicates with a lightweight backend gateway or Next.js API routes that utilize the Temporal Client SDK.
- **Workflow Life Cycle Endpoints**:
  - `POST /api/workflow/start`: Launches a workflow execution with `workflowId` and input payload.
  - `GET /api/workflow/:id/status`: Queries current status, execution history, and state variables.
  - `POST /api/workflow/:id/signal/:signalName`: Sends an asynchronous signal (e.g. human approval).
  - `POST /api/workflow/:id/update/:updateName`: Sends a synchronous update and awaits the validated return value.

---

## 5. Database & Persistence Standards

- When application state needs dedicated relational storage beyond Temporal workflow event history:
  - PostgreSQL 16+ as the persistence store.
  - Versioned SQL migrations (Flyway `V<n>__<desc>.sql` or Prisma migrations).
  - Activities encapsulate all SQL queries and transactions; workflows never touch database connections directly.

---

## Agentic option

`agentic` in generation state (`engine.js init --agentic`) decides `has.aiAgentSubprocess`. The LLM Activity reads its key from the environment variable named by `agentic.secretName`; a key is never written to code, state, logs or documents.

---

## 6. Testing Conventions (TDD Loop)

1. **Time-Skipping Test Environment**:
   - Temporal provides an in-memory test server with time-skipping capabilities.
   - A workflow sleeping for 30 days (`workflow.sleep('30 days')`) completes in milliseconds during test runs!
2. **Activity Mocking**:
   - Unit test workflow branching, signal handling, and compensation logic by mocking activity implementations.
3. **Replay Testing**:
   - Save workflow event histories as JSON and execute replay tests (`WorkflowReplayer.runReplayHistory(...)`) to guarantee code changes don't break backward compatibility.
