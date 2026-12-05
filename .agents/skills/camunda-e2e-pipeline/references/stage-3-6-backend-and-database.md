# Stages 3 to 6: backend plan, backend, database

## Contents

- [Stage 3 - backend plan](#stage-3---backend-plan)
- [Stage 4 - backend implementation](#stage-4---backend-implementation)
- [Stages 5 and 6 - database](#stages-5-and-6---database)

Read this when you reach Stage 3, 4, 5 or 6. The process-test order of work is in [stage-8-verify.md](stage-8-verify.md).

## Stage 3 - backend plan

Organization artifacts, when present: read `organization/backend-skills/` and `organization/rules/` first, and name in the plan which skill and pattern each class, configuration file and migration follows (`.claude/standards/organization-inputs.md`).

0. Planning interview first (`.claude/standards/plan-interview.md`, `--stage backend-plan`): put to the person, one question at a time with a recommendation and its best practice, only what Stage 1 and the approved BPMN/DMN and the graph do not already settle (usually a few questions, never one already answered), record each answer, run `plan_interview.py complete` (with `--reason` when nothing is left to ask), and put `render` into the plan as **Decisions**. `engine.js new-version` refuses the backend plan until then.
1. Read the approved plan and the approved BPMN/DMN. The backend is Java/Spring Boot by default (`.claude/docs/lang-java.md`); read `.claude/docs/lang-nodejs.md` instead when the user asks for a Node.js backend.
2. Implement only the workers present in `workerBindings[]`. Generate no worker class for a connector-backed task. Plan custom connector code only when `has.customConnectors=true`.
3. With `tdd`, name the test seams (worker handlers, services, API contract) and an ordered test list per worker and endpoint, each traced to a BPMN element ID or requirement ID, so plan approval also confirms the seams. Plan the process tests as [stage-8-verify.md](stage-8-verify.md) says.
4. Map process ID, task types, variables, user tasks, candidate groups, DMN IDs, messages and errors to APIs, classes and files.
4a. Add a **Process-to-code mapping** section: one table, header `| Process element | Task type | Worker class | Reads | Writes | Errors |`, one row per implemented step (BPMN ids joined by ` / `, job type, class, variables read and written, error codes or `none`), derived from the BPMN and `workerBindings[]`. Studio's Build screen shows exactly this table.
5. Apply the Stage 3 and 4 rows of `.claude/standards/security-preflight.md` in the plan (configuration, limits, logging, dependency scanning and SBOM, `.gitignore`). Do not reload the AI-agent or governance skills here.
6. Show the file structure in the plan as `.claude/standards/camunda-artifacts.md` says ("How a plan shows the file structure"): a short tree from `projects/<slug>/` (hyphenated slug), folders and files only, at most about 80 characters a line, no right-hand comments; a separate `File | What it holds` table; one sentence that the Java package is the slug without hyphens because Java does not allow hyphens.
7. Write the plan under `projects/<slug>/docs/`, register it as `backend-plan`, wait for approval.

## Stage 4 - backend implementation

Organization artifacts, when present: follow the backend skills and rules named in the plan; the review states what was reused and adapted.

1. Implement the approved plan with `new-springboot-app` and `new-api`. Load `camunda-job-workers` only when service workers exist and `camunda-connectors-development` when `has.customConnectors=true`.
2. Every `@JobWorker(type=...)`, variable name, process ID and DMN ID must equal the approved BPMN/DMN mapping.
3. Work test-first with `tdd` and `spring-boot-testing`, one vertical slice (worker or endpoint) at a time: see each test fail before implementing. Process tests run in the default `mvn test`; write them as [stage-8-verify.md](stage-8-verify.md) says.
4. Compile and run the backend tests.
5. Run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` and fix every Critical and High finding it prints.

If your agent has subagents, delegate the coding of this stage to the `brickwright` subagent with the approved plan and the standards to follow. You keep every `engine.js` call, the summary and the decisions.

## Stages 5 and 6 - database

Organization artifacts, when present: apply the SQL and database standards of `organization/backend-skills/` and its rules (naming, types, keys, migration style) and say so in the review.

1. When `has.persistence=false`, skip both stages with reason `no-persistence`.
2. Stage 5: Planning interview first (`.claude/standards/plan-interview.md`, `--stage db-design`): put to the person, one question at a time with a recommendation and its best practice, only what Stage 1, the BPMN variable mapping and the backend plan and the graph do not already settle (usually a few questions, never one already answered), record each answer, run `plan_interview.py complete` (with `--reason` when nothing is left to ask), and put `render` into the plan as **Decisions**. `engine.js new-version` refuses the database design until then. Then design from the approved plan, the BPMN variable mapping and the backend domain model with `new-database`; write the design under `projects/<slug>/docs/`; register and approve `db-design`.
3. Stage 6: implement migrations, entities and repositories inside the project; repository and migration tests follow `spring-boot-testing` (Testcontainers PostgreSQL, no H2). Run the migration validation, compile and tests before completing.

If your agent has subagents, delegate the Stage 6 implementation to `brickwright`, as in Stage 4.
