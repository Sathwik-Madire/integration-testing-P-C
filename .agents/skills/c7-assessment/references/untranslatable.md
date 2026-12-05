# C7 constructs that cannot be converted mechanically

Read in c7-assessment step 5 to tell the user what needs a person. Column `Disposition`:
`direct-replacement` (a C8 construct exists; a person or a worker still applies it), `redesign` (different structure needed), `manual` (code/rewrite by hand, no 1:1 equivalent), `unsupported` (no C8 equivalent).

`Basis` says where the row comes from: `std §n` = `.claude/standards/migration.md` (this repo's authority, what the tools implement); a URL = the docs.camunda.io page the row was read from. A row with `UNVERIFIED:` has no repo or docs basis; do not assign a disposition from memory, check with the `camunda-docs` skill, and record an `openItems[]` entry. Never invent a disposition for a construct not listed here.

## Verified (docs.camunda.io `guides/migrating-from-camunda-7/conceptual-differences/`)

URL: https://docs.camunda.io/docs/guides/migrating-from-camunda-7/conceptual-differences/

| C7 construct | Disposition | Action | Inventory signal |
|---|---|---|---|
| Process engine plugins (`ProcessEnginePlugin`) | unsupported | docs: "Process engine plugins are not available in Camunda 8"; some use cases may use exporters or interceptors (UNVERIFIED: which use case maps to which). Record per plugin: purpose, keep/drop, owner | `has.processEnginePlugin`, finding `engine-plugin` |
| Cockpit / Tasklist plugins | unsupported | docs: "cannot be migrated"; ask the user whether the function is needed | UNVERIFIED: no inventory flag |
| Desktop Modeler plugins | direct-replacement | docs: can generally be migrated; outside this tool | none |
| Spin / Java-serialized / file variables | redesign | docs: C8 stores only primitive types or JSON; Spin is not available. Map each variable type to JSON in the worker | finding `java-serialized-variable` |
| Bean access from expressions (JUEL beans) | redesign | docs: FEEL reads only process variables. Precompute in a worker (see `juel-to-feel`) | findings `juel-method-call`, `juel-execution-access` |
| Shared technical transaction between delegate code and engine | redesign | docs: ACID transactions cannot be shared; make workers idempotent, decide per delegate | finding `transaction-boundary` |
| Embedded engine in the Spring Boot app | redesign | docs: engine config leaves the app; delegates become workers | `has.springBoot`, `has.javaDelegates` |
| Jakarta EE container-managed engine, CDI, OSGi | unsupported | docs: no integration; add the Zeebe client manually / no CDI or OSGi support | UNVERIFIED: no inventory flag |
| Multi-tenancy (tenant per engine, shared resources, null tenant) | redesign | docs: one engine per tenant not possible; no shared resources; C7 null tenant = C8 `<default>`; tenant checks cannot be disabled; C8 needs `tenantId` explicitly. Security/tenancy is a user decision | UNVERIFIED: no inventory flag; ask the user |
| Out-of-the-box C7 connectors | redesign | docs: C8 connectors are a different codebase; re-model with the C8 connector (`camunda-connectors`) | `has.connectors`, finding `connector` |

## From this repo's standard (what the converter does or refuses)

| C7 construct | Disposition | Action | Basis |
|---|---|---|---|
| Cancel event, transaction subprocess, multiple / parallel-multiple events, complex gateway, compensation event subprocess, `standardLoopCharacteristics` | redesign | BLOCKER: stop and ask which redesign (gateway/loop/multi-instance) | std §4 |
| CMMN (cases) | redesign | BLOCKER: manual redesign in BPMN | std §4, finding `cmmn` |
| Conditional flow leaving an activity | direct-replacement | `fix_models.py insert-gateways` inserts a gateway | std §4 |
| Script tasks in Groovy/JavaScript/Python/JRuby | manual | becomes job type `script-<process>-<element>`; port script to a worker (or FEEL when it is a pure expression) | std §5.4 |
| Script resource (`camunda:resource`) | manual | same as above, content copied to worker comments | std §5.4 |
| Execution listener `take`, or on a start event (`start`) | redesign | move logic to enclosing scope/first task | std §5.11, finding `execution-listener-unsupported` |
| Execution listener on a multi-instance body | UNVERIFIED: no row in the standard; the docs list `beforeAll` for multi-instance bodies only. Check `camunda-docs` for the target version | | https://docs.camunda.io/docs/components/concepts/execution-listeners/ |
| Task listener `timeout` | redesign | use a non-interrupting boundary timer | std §5.5 |
| `HistoryService`, `ManagementService`, `IdentityService` calls | manual | no 1:1 equivalent, one TASK per call site | std §6, finding `engine-api` |
| `RuntimeService` / `TaskService` / `RepositoryService` calls | direct-replacement | `CamundaClient` commands (stage `c7-api-to-camundaclient`); queries become eventually consistent | std §6, finding `eventual-consistency` |
| Custom `IncidentHandler` | manual | no 1:1 equivalent | std §6, finding `incident-handler` |
| Custom REST endpoints / `/engine-rest` callers | manual | user decides keep / redirect to C8 REST API / drop (assessment question 7) | std §7 `http-topology`; target API mapping UNVERIFIED |
| `camunda:errorCodeVariable` / `errorMessageVariable` | manual | worker must set the variables itself | std §5.10 |
| `camunda:initiator` | manual | caller passes the starter as a variable | std §5.1 |
| `execution.processBusinessKey` in expressions | manual | pass as variable; 8.9+ business id; call-activity inheritance 8.10+ | std §5.2, §5.7 |
| PRIORITY / OUTPUT ORDER hit policy | redesign | user picks the ordering (COLLECT + FEEL, or FIRST with sorted rules) | std §5.6 |
| DMN `camunda:inputVariable`, `javascript`/`groovy` expression language | manual | rewrite entries in FEEL | std §5.6 |
| Call activity `local`, `variableMappingClass`, `variableMappingDelegateExpression`, numeric `calledElementVersion` | manual | one TASK each | std §5.7 |
| Embedded HTML form, expression form key | redesign | user decision (rebuild `.form` vs external) | std §5.9 |
| Message correlation key unknown | manual | find `correlateMessage` call; else user decides | std §5.10 |
| Signal throw with `camunda:in variables="all"` | manual | one TASK | std §5.10 |
| Conditional event `variableName` filter / `variableEvents="delete"` | unsupported | finding, no conversion | std §4 (target 8.9+) |
| Running instances, history, identity | UNVERIFIED: advisory only; see std §8 and `c7-data-migration` | | std §8 |
| Suspend / activate process definition or instance, process instance modification, job definition priorities/overrides | UNVERIFIED: neither the standard nor the pages read cover them; do not state a disposition. List them in the assessment as "needs docs check" | | none |
| Job executor tuning, async continuation semantics (`asyncBefore/After`, `exclusive`) | direct-replacement (attributes removed, INFO) but the transaction consequence is a decision | see `transaction-boundary` | std §5.1, §6 |
| Non-FEEL script languages in tasks other than script task (listener scripts, condition scripts) | UNVERIFIED: not covered by a standard row | | none |
