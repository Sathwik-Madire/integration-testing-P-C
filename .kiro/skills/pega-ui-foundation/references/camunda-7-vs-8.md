# Camunda 7 vs Camunda 8 - decision guide and full comparison

READ THIS before generating, editing or reviewing any BPMN, worker, REST call or identity setup.
The React code (SurveyJS forms, e-mail components, charts, portal) is the same for both engines.
Everything below is where the two engines differ. The scripts already generate the right variant when you pass
`--camunda 7`, `--camunda 8` or `--camunda both`; use this file to review, extend or hand-edit the output correctly.

## 1. Which version? (decide first, never guess)
1. Ask the user: "Is the target Camunda 7 (`camunda:` namespace, engine-rest) or Camunda 8 (`zeebe:` namespace, Zeebe)?
   Which minor version (e.g. 7.22, 8.6, 8.8)?" If they do not know, look at their BPMN files: `xmlns:camunda=` means 7,
   `xmlns:zeebe=` means 8. If there are none yet, generate `both` and say so.
2. Pass the answer: `run_ui_migration.py <RAP> <out> --camunda 7|8`. Use `both` only for comparison or when undecided.
3. Never mix the two in one file: a Camunda 7 file must not contain `zeebe:` elements, and a Camunda 8 file must not
   contain `camunda:` attributes. Camunda 8 never uses `camunda:formKey`, `camunda:type="external"`, JUEL `${...}`.
4. Record the version in your hand-off. Several Camunda 8 APIs only exist from a given minor version (section 5).

## 2. Side by side
| Concern | Camunda 7 | Camunda 8 |
|---|---|---|
| Namespace on BPMN extensions | `xmlns:camunda="http://camunda.org/schema/1.0/bpmn"` | `xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"` |
| Execution platform marker | `modeler:executionPlatform="Camunda Platform"` | `modeler:executionPlatform="Camunda Cloud"` |
| Expression language | JUEL `${ValidationOutcome == 'Valid'}` | FEEL `=ValidationOutcome = "Valid"` (leading `=`) |
| Equality / and / or / not | `==`, `&&`, `\|\|`, `!` | `=`, `and`, `or`, `not(...)` |
| Strings | single quotes | double quotes |
| Nested variable | Spin JSON: `S(Page).prop("X").value()` (needs Spin) | path `Page.X`; list item `List[1].X` (1-based) |
| User task + SurveyJS form | `camunda:formKey="surveyjs:<FormId>"` | `<zeebe:userTask/>` + `<zeebe:formDefinition externalReference="surveyjs:<FormId>"/>` |
| Candidate group (work queue) | `camunda:candidateGroups="a,b"` | `<zeebe:assignmentDefinition candidateGroups="a,b"/>` |
| Assignee = case creator | `camunda:assignee="${pxCreateOperator}"` | `<zeebe:assignmentDefinition assignee="=pxCreateOperator"/>` |
| Service task for a worker | `camunda:type="external" camunda:topic="<t>"` | `<zeebe:taskDefinition type="<t>" retries="3"/>` |
| Static input for the worker | `<camunda:inputOutput><camunda:inputParameter name=..>` | `<zeebe:taskHeaders><zeebe:header key=.. value=..>` |
| Timer (schedule) | ISO 8601 `R/P1D` | same ISO 8601 `R/P1D` |
| Worker library | `camunda-external-task-client-js` (long polling topics) | `@camunda8/sdk` job worker (gRPC/REST) |
| List my tasks | `GET /engine-rest/task?candidateGroups=a&includeAssignedTasks=true` | `POST /v2/user-tasks/search` `{filter:{state,candidateGroup\|assignee}}` |
| Read task variables | `GET /task/{id}/variables` | `POST /v2/user-tasks/{key}/variables/search` |
| Claim | `POST /task/{id}/claim {userId}` | `POST /v2/user-tasks/{key}/assignment {assignee}` |
| Complete | `POST /task/{id}/complete {variables:{n:{value,type}}}` | `POST /v2/user-tasks/{key}/completion {variables:{n:value}}` |
| Start a case | `POST /process-definition/key/{key}/start` | `POST /v2/process-instances {processDefinitionId}` |
| Variable typing | typed: String, Integer, Long, Double, Boolean, Json | plain JSON values |
| Task form reference field | `task.formKey` | `task.externalFormReference` |
| Reporting source (history) | History REST: `/history/process-instance`, `/history/variable-instance` | `POST /v2/process-instances/search`, `/v2/variables/search` |
| Identity | groups, users, memberships, authorizations (`/group/create`, `/authorization/create`) | roles, groups, memberships, authorizations (`/v2/roles`, `/v2/groups`, `/v2/authorizations`) |
| Tasklist and candidate groups | Tasklist shows tasks of the user's groups | Tasklist does not use candidate groups for visibility: the React inbox must filter by group |
| E-mail sending | external task worker (SMTP in the worker) | job worker, or worker renders + Email connector sends (`RENDER_ONLY=true`) |

## 3. Differences per feature
### Questionnaire (SurveyJS)
- Survey JSON, conditions inside the form, React rendering: identical.
- Only the user task element and its assignment differ (rows "User task", "Candidate group", "Assignee" above).
- Submit: Camunda 7 needs typed variables (the client types them); Camunda 8 takes plain JSON.
- Conditions on BPMN gateways (not inside SurveyJS) are JUEL in 7 and FEEL in 8; use `pegaxml.translate()`, never hand-translate.

### Correspondence
- Components, templates, subjects, fidelity test: identical.
- Send step: external task (7) vs job worker (8); params are input parameters (7) vs task headers (8).
- Guard conditions: JUEL (7) vs FEEL (8). On Camunda 8 prefer a gateway before the send task; the generated fragment contains the guard as a comment.

### Reports
- Specs, SQL, report API, charts: identical.
- Only the sync that fills the reporting tables differs (History REST vs v2 search). Camunda does not keep queryable
  business data in either engine, so the reporting table is required in both.
- Camunda 8 history is retained for a limited time by the cluster configuration; sync before it expires.

### Portals
- Routes, role gating, inbox UI: identical.
- Identity objects differ (groups + authorizations vs roles + groups + authorizations).
- The inbox call differs inside `camundaClient.js` only.

## 4. Pitfalls agents repeat (check each)
1. FEEL string compared with single quotes - wrong; use double quotes.
2. `=` missing at the start of a Camunda 8 expression - it is then treated as a literal string.
3. `camunda:candidateGroups` copied into a Camunda 8 file - ignored silently; use `zeebe:assignmentDefinition`.
4. JSON variable sent untyped to Camunda 7 - becomes a string; use type `Json` (the client does this).
5. Camunda 7 `S(...)` Spin expressions need the Spin plugin enabled on the engine.
6. Camunda 8 list indexes are 1-based in FEEL; Pega `(1)` is the first item, our paths use 0-based JSON paths in JS and
   1-based in FEEL (the translator handles it).
7. Treating Tasklist as the UI: it cannot render `surveyjs:` form keys in either version. The React app is the UI.
8. Putting passwords in BPMN or seeds: never. Use engine secrets / environment.

## 5. Version requirements and what is NOT verified
| Item | Requirement | Status |
|---|---|---|
| `zeebe:userTask` (native user tasks) | Camunda 8.5 or later | check your cluster |
| `/v2/user-tasks/*`, `/v2/process-instances/*` | Orchestration Cluster REST API (8.6+ in this package's assumptions) | not run against a live cluster |
| `/v2/roles`, `/v2/groups`, `/v2/authorizations` | Camunda 8.8 or later; on 8.6/8.7 create the same objects in Identity/Keycloak | not run against a live cluster |
| Camunda 8 before 8.5 | older Tasklist v1 API | not generated |
| Camunda 7 REST shapes | long-stable | request shapes tested, not run against a live engine |
Before shipping: deploy one generated demo process (`questionnaires/camunda7|8/form_*.bpmn`), open the form in the
React app, complete the task, and confirm the variable arrives with the right type.

## 6. How to check generated files quickly
- Camunda 7 file: `grep -c "zeebe:" file.bpmn` must be 0 (apart from namespace declarations), `grep "camunda:formKey"` finds forms.
- Camunda 8 file: `grep -c "camunda:" file.bpmn` must be 0, `grep "externalReference"` finds forms.
- Run `python tests/run_tests.py --rap <zip>`: it fails if a file mixes the two vocabularies or uses Camunda Forms.
