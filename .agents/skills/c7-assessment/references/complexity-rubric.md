# Complexity rubric and effort model

Used by `c7-assessment` step 6 (complexity) and step 9 (effort). Apply it per executable process, from inventory evidence only. Show the arithmetic in the assessment.

## 1. Hard overrides (checked first)

| Condition (any) | Label |
|---|---|
| At least one `BLOCKER` finding on the process or on a form/decision it uses | **high** |
| The process uses CMMN, an engine plugin, or a custom `IncidentHandler` whose behaviour the process depends on | **high** |
| The process has zero `TASK`, `WARNING` and `BLOCKER` findings and at most 10 flow nodes | **low** (score ignored) |

## 2. Score (when no override applies)

Add the points for every item that applies to the process (elements contained in it, expressions on its elements, Java classes reachable through `implemented-by` / `listens-on`, forms through `uses-form`, decisions through `uses-decision`).

| Item | Points | Evidence source |
|---|---|---|
| Each flow node above 20 | 0.25 | `elements` |
| Each distinct job type (delegate, external topic, expression bean method) | 1 | `java --role java-delegate`, `externalTopic` nodes |
| Each `job-type-collision` group (dispatcher needed) | 3 | findings |
| Each `juel-simple` expression | 0.25 | findings |
| Each `juel-method-call` / `juel-execution-access` expression | 2 | `expressions --classification method-call / execution-access` |
| Each script task or script condition turned into a worker (`script-to-worker`) | 3 | findings |
| Each execution listener (`execution-listener`) | 1.5 | findings |
| Each unsupported listener (`execution-listener-unsupported`, `take` listener, start listener on start event) | 3 | findings |
| Each task listener (`task-listener`) | 2 | findings |
| Each `timeout` task listener | 3 | findings |
| Each `input-output-complex` | 2 | findings |
| Each call activity with `call-activity-unsupported` | 3 | findings |
| Each `message-correlation` finding without a known key | 3 | findings + code search |
| Each `conditional-flow` | 2 | findings |
| Each `error-code-variable` | 2 | findings |
| Each multi-instance with result aggregation in code | 3 | findings + code |
| Each generated form (`form-generated`) | 2 | `forms` |
| Each Camunda Form relink (`form-camunda`) | 0.5 | `forms` |
| Each embedded form to rebuild (after decision) | 5 | `forms` |
| Each external form kept (`form-external`) | 1 | `forms` |
| Each decision used with `dmn-hit-policy` or `dmn-input-variable` | 3 | findings |
| Each decision used with `decision-result-mapping` | 1 | findings |
| Each engine API call site reached from the process' code (`engine-api`) | 2 | findings |
| Each `transaction-boundary` finding | 4 | findings |
| Each `java-serialized-variable` type | 4 | findings |
| `initiator` or `business-key` on the process | 2 each | findings |
| Each C7 test method deploying the process | 0.5 | `tests` |

## 3. Thresholds

| Score | Label |
|---|---|
| 0 – 10 | **low** |
| > 10 – 30 | **medium** |
| > 30 | **high** |

Round the score to one decimal. When the score lands within 2 points of a boundary, say so and name the item that would move it ("medium, 2 points from high: depends on D-3").

## 4. What the labels mean for the plan

| Label | Expected handling |
|---|---|
| low | Converter output plus review; `--auto` is reasonable once the assessment is approved |
| medium | Converter output plus targeted manual resolutions; review every model diff |
| high | Needs user decisions before model conversion can finish; schedule the process last in its batch and review each resolution |

## 5. Effort model (planning ranges, person-days)

These are starting ranges for a team that knows the C7 solution. Report them as ranges, list the multipliers you applied, and state that they are to be calibrated after the first migrated process.

| Work item | Low | High | Notes |
|---|---|---|---|
| Process model review (per executable process) | 0.25 | 0.5 | includes lint/gate loop |
| Each `TASK` model finding resolved in model conversion | 0.1 | 0.5 | gateway insert, listener rewiring, FEEL rework |
| JavaDelegate → job worker (per delegate class) | 0.25 | 0.75 | upper bound when it uses `DelegateExecution` beyond variables |
| External task handler → job worker (per topic) | 0.1 | 0.25 | |
| Dispatcher worker for a collided job type | 0.5 | 1 | |
| Script → worker (per script) | 0.5 | 1.5 | depends on script length and engine access |
| Method-call precompute (per distinct bean method) | 0.25 | 0.75 | |
| Execution/task listener → worker (per listener class) | 0.25 | 1 | |
| Engine API call site → `CamundaClient` (per site) | 0.25 | 1 | queries: add consistency handling |
| Transaction-boundary redesign (per site) | 1 | 3 | idempotency / compensation |
| Java-serialized variable type → JSON (per type) | 0.5 | 2 | plus every reader/writer |
| Generated form (per form) | 0.25 | 0.75 | |
| Embedded HTML form rebuild (per form) | 0.5 | 3 | complex AngularJS forms at the top |
| External form app rewiring (per app) | 2 | 10 | only estimate if in scope |
| DMN decision conversion (per decision) | 0.1 | 0.5 | upper bound with hit-policy redesign |
| Test migration to CPT (per C7 test method) | 0.25 | 0.5 | target ≥ 8.9 only |
| Runtime verification (per process) | 0.25 | 0.5 | scenario authoring + smoke run |

Multipliers (apply to the whole estimate, state them explicitly):

- ×1.2 when no C7 tests exist (`has.c7Tests` false): scenarios must be authored from scratch.
- ×1.3 when the user cannot answer decision questions within the stage (unknown correlation keys, unknown form owners).
- ×1.0 otherwise. Never apply a multiplier below 1.
