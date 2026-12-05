# Stages 3 to 6: backend plan, backend, database

## Contents

- [Stage 3 - backend plan](#stage-3---backend-plan)
- [Stage 4 - backend implementation](#stage-4---backend-implementation)
- [Stages 5 and 6 - database](#stages-5-and-6---database)

Read this when you reach Stage 3, 4, 5 or 6. The process-test order of work is in [stage-8-verify.md](stage-8-verify.md).

## Stage 3 - backend plan

Organization artifacts, when present: read `organization/backend-skills/` and `organization/rules/` first and name in the plan which skill and pattern each class, configuration file and migration follows.

0. Planning interview first (`.claude/standards/plan-interview.md`, `--stage backend-plan`): ask, one question at a time with a recommendation and its best practice, only what Stage 1, the approved BPMN/DMN and the graph leave open (usually a few, never one already answered); record each answer; `plan_interview.py complete` (with `--reason` when nothing is left); put `render` into the plan as **Decisions**. `engine.js new-version` refuses the plan until then.
1. Read the approved plan and BPMN/DMN. The backend uses the Java, Spring Boot and Camunda versions of the `camunda7` row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (`.claude/standards/camunda7-implementation.md`, `.claude/docs/lang-java.md` for general Java style).
2. Plan one class per implemented step of `workerBindings[]`: a `JavaDelegate` bean (name equal to the `${beanName}`) or an external-task handler (topic equal to `camunda:topic`), with the variables it reads and writes and the `BpmnError` codes it throws. Plan no class for a step the model does not bind.
3. With `tdd`, name the test seams (delegates, handlers, services, API contract) and an ordered test list per class and endpoint, each traced to a BPMN element id or R-id. Plan the process tests as [stage-8-verify.md](stage-8-verify.md) says.
4. Map process id, topics, bean names, variables, user tasks, candidate groups, DMN ids, form ids, messages and errors to classes, APIs and files. Plan the API that starts processes and completes tasks (`new-api`; it calls the embedded engine's services, `/engine-rest` stays local).
4a. Add a **Process-to-code mapping** section: one table, header `| Process element | Task type | Worker class | Reads | Writes | Errors |`, one row per implemented step (BPMN ids joined by ` / `, topic or bean name, class, variables read and written, error codes or `none`), derived from the BPMN and `workerBindings[]`. Studio's Build screen shows exactly this table.
5. Apply the Stage 3 and 4 rows of `.claude/standards/security-preflight.md` with the Camunda 7 reading.
6. Show the file structure as `.claude/standards/camunda-artifacts.md` says (short tree from `projects/<slug>/`, a `File | What it holds` table, one sentence on the hyphen-free Java package).
7. Write the plan under `projects/<slug>/docs/`, register it as `backend-plan`, wait for approval.

## Stage 4 - backend implementation

1. Implement the approved plan with `new-springboot-app` and `new-api`, adapted to Camunda 7 as `.claude/standards/camunda7-implementation.md` says: `pom.xml` with `camunda-bom` and the starters that standard names, `application.yaml` under `camunda.bpm`, auto-deployed `processes/`, `dmn/`, `forms/`. Follow `camunda7-development` for the delegates and workers.
2. Every bean name, topic, variable name, process id, decision id and form id equals the approved BPMN/DMN. Remove each stub marker from the BPMN as its class lands, and re-run `layout`, `validate` and `lint`.
3. Test-first with `tdd` and `spring-boot-testing` (the Spring mechanics; ignore its Camunda 8 worker parts), one vertical slice at a time. Process tests run in the default `mvn test` ([stage-8-verify.md](stage-8-verify.md)).
4. Compile and run the backend tests; run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` and fix every Critical and High finding.

If your agent has subagents, delegate the coding to the `brickwright` subagent with the approved plan and the standards; you keep every `engine.js` call.

## Stages 5 and 6 - database

1. `has.persistence=false`: skip both with reason `no-persistence`.
2. Stage 5: planning interview first (`--stage db-design`), only what is still open (usually a few questions). Design with `new-database` from the plan, the BPMN variable mapping and the domain model. The engine's own tables are not part of the design. Decide and record in the plan which database the application tables use (H2 with Flyway is the default; PostgreSQL needs a stated reason and Testcontainers). Register and approve `db-design`.
3. Stage 6: Flyway migrations under `src/main/resources/db/migration`, entities, repositories; migration and repository tests per `spring-boot-testing`. Run migration validation, compile and tests before completing.

If your agent has subagents, delegate Stage 6 to `brickwright`.
