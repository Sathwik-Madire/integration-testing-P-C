# Operations on 8.10 and later

## Contents

- [Cancelling instances](#cancelling-instances)
- [Suspending and resuming instances](#suspending-and-resuming-instances)
- [Business ID and priority](#business-id-and-priority)

## Cancelling instances

On 8.10, a process-level `cancel` execution listener (if modeled) runs before the instance reaches its final terminated state. Expect a listener job to be activated during cancellation.

## Suspending and resuming instances

Suspension halts an instance completely: no jobs, events or timers. It resumes exactly where it stopped. If your c8ctl build has no dedicated command, use the Orchestration Cluster REST API (preview the request with c8ctl `--dry-run`, or call it with the profile's credentials). Only on 8.10+ clusters; 8.8/8.9 have no such endpoints.

| Action | Request |
|---|---|
| Suspend one | `POST /v2/process-instances/{processInstanceKey}/suspension` → 204 (409 if not `ACTIVE`) |
| Resume one | `POST /v2/process-instances/{processInstanceKey}/resumption` → 204 (409 if not `SUSPENDED`) |
| Suspend / resume batch | `POST /v2/process-instances/suspension` / `POST /v2/process-instances/resumption` with a filter → returns `batchOperationKey` (async) |

Behavior to know before suspending:
- The instance state becomes `SUSPENDED` (search results also show `suspendedDate`). A filter on `ACTIVE` excludes suspended instances.
- Workers can't complete or fail jobs they already hold. Those jobs are re-activated on resume.
- Timers that came due fire immediately on resume; a cycle timer fires once.
- Messages without a TTL, and all signals, are **discarded** while suspended.
- Variables stay editable, except user-task variables. Cancellation is still allowed.
- Suspension does **not** cascade to or from call-activity children.
- Permission: `PROCESS_DEFINITION:SUSPEND_PROCESS_INSTANCE`.
- Operate also offers suspend/resume for single and batch selections.

## Business ID and priority

- **Business ID** (`businessId` on create-instance, e.g. `c8ctl create pi --businessId=...`, max 256 characters, immutable) can also be passed on message publish/correlate requests. When a message carries both a correlation key and a Business ID, both must match. A root instance created without one can get it later through `POST /v2/process-instances/{key}/business-id-assignment` with `{"businessId": "..."}`. This only works when Business ID uniqueness is disabled, and it applies forward only. Operate and Tasklist can filter by Business ID.
- **Job priority** is modeled in BPMN (`zeebe:jobPriorityDefinition`). It can be changed at runtime through the jobs API, and activated jobs and job search show `priority`. Jobs created before 8.10 report priority 0 and are excluded from priority filters and sorts.
