---
name: c7-api-to-camundaclient
license: Proprietary
compatibility: Requires Java and Maven for the migrated app (versions of the target row in .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json) and Python 3.
description: Migrates Camunda 7 engine API calls (RuntimeService, TaskService, /engine-rest) and camunda.bpm.* config to CamundaClient. Use when a C7 Java project calls the engine from its own controllers or services (migration_query engine-api findings). Not for delegates (use c7-delegate-to-worker).
argument-hint: "<slug> [class]"
---

# Engine API to CamundaClient

Goal: replace every C7 engine API call in `projects/<slug>/app/src/main` with a `io.camunda.client.CamundaClient` call from the table, and list what a human must decide. The output is a reviewed first draft. Run through `/migrate-c7-to-c8` (stage rules: `migrate-pipeline`).

Inputs: `projects/<slug>/migration/<slug>-c7-inventory.json`, `projects/<slug>/migration/<slug>-migration-bindings.json`, `projects/<slug>/app/`.
Outputs: edited Java in `app/src/main`, `app/pom.xml`, `application.yaml`, open items in the bindings file.

Command table with caveats: [references/api-mapping.md](references/api-mapping.md). Read it before step 2.

## Steps

1. **Find call sites.**
   - `python .claude/skills/c7-assessment/scripts/migration_query.py --inventory <inv> java --role engine-client`, then the same with `findings --category engine-api`.
   - Done when: one row per class that touches the engine is listed. No rows means skip to step 5.
   - `python .claude/skills/c7-api-to-camundaclient/scripts/class_bindings.py --project projects/<slug> --sync` lists the non-worker C7 classes; each needs a disposition.
   - Port a controller or service under `app/src/main/java/<pkg>/web/` or `service/`, then record it: `class_bindings.py --project projects/<slug> --set <c7 fqcn> ported --target <path under app/src>`. Use `retired --reason "<why>"` or `manual --reason "<why>"` otherwise. `ported` exits 1 when the target path does not exist.
2. **Apply the table per call site.**
   - Inject `CamundaClient` through the constructor instead of `RuntimeService`, `TaskService` and the like. End every command with `.send().join()`.
   - Call with no table row: do not guess a method name. Add an `openItems[]` entry (class, method, the C7 call) and keep the build compiling; a `// TODO(orkest): <C7 call>` is allowed only if it still compiles.
   - Rows under "No C8 equivalent" (suspend/activate, `identityService`, execution-id targeting, history cleanup): open item, the user decides.
3. **Fix id types.** `processInstanceId` (String) becomes `processInstanceKey` (`long`); task id becomes `userTaskKey` (`long`). List every field, DTO and DB column that holds a C7 id as an open item (a schema change is a human decision).
4. **Queries are eventually consistent.** For each C7 query read right after a write (task, variable, process instance and history queries), add one open item "reads may lag: add retry/await or accept". Never add `Thread.sleep`.
5. **Configuration and dependencies.**
   - `pom.xml`: remove every `org.camunda.bpm*` artifact; keep the Camunda artifacts on the pom's `camunda.version` property (written by `c8-worker-app`).
   - `application.yaml`: delete `camunda.bpm.*`; the `camunda.client.*` keys come from `.claude/standards/migration-implementation.md` section 5 (not the legacy `camunda.client.zeebe.*` spellings).
   - `/engine-rest/...` callers: use the client or the `/v2` Orchestration Cluster REST API; never proxy `/engine-rest`.
6. **Verify and repeat.** `python .claude/skills/c7-delegate-to-worker/scripts/code_gate.py --project projects/<slug>`: exit 0 means it compiled and no `org.camunda.bpm` import is left in `src/main`; exit 1 prints the failing check. Fix with `/fix-error` and rerun; after three failed rounds on the same check, record an open item and stop.

## Example

```java
// C7
String id = runtimeService.startProcessInstanceByKey("order-process", businessKey, vars).getId();
// C8
long key = client.newCreateInstanceCommand().bpmnProcessId("order-process").latestVersion()
    .businessId(businessKey).variables(vars).send().join().getProcessInstanceKey();
```

`businessId` exists only when the target is above 8.8 (standard section 4); on an 8.8 target keep the business key as a process variable.

## Decisions for the user (propose, do not decide)

- Message correlation keys (the C7 business key is not the C8 correlation key).
- Schema changes for stored process instance ids.
- Idempotency and transaction behaviour of calls that used to share the caller's DB transaction.
- Anything without a C8 equivalent.

## Done when

- Every `engine-client` row is migrated or listed as an open item.
- `class_bindings.py --project projects/<slug> --sync` lists no `pending` class (a `pending` class fails `readiness.py`).
- `grep -rn "org.camunda.bpm" projects/<slug>/app/src/main projects/<slug>/app/pom.xml` returns nothing, or only recorded exceptions.
- `code_gate.py` exits 0.
- Every query has an eventual-consistency open item and every id-type change is listed.
