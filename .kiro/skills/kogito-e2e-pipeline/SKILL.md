---
name: kogito-e2e-pipeline
description: Nine approval-gated stages from BRD/PRD requirements to a tested Kogito (Apache KIE) BPMN application (Quarkus or Spring Boot, optional PostgreSQL, React). Use when building a Kogito application end to end. Loaded by /build-kogito-e2e; not for Camunda builds (use camunda-e2e-pipeline).
argument-hint: "[process domain and requirements sources]"
user-invocable: false
license: Proprietary
compatibility: Requires node, python 3.13 with the repo venv, a JDK and Maven (versions in .claude/standards/kogito-implementation.md) and npm for the frontend. No Docker, database server or broker needed.
---

# Build Kogito E2E (`/build-kogito-e2e`)

Build the application stage by stage. Never advance past a document gate without explicit approval of the current version. Use `.claude/skills/orkest-core/scripts/generation-state/engine.js` for every gate and the skills each stage section below names (Kogito has no manifest block) for stage-local guidance. Versions, coordinates and the port come from `.claude/standards/kogito-implementation.md`; never write them from memory or copy them from an example.

## Context policy

- Stage 1 runs `doc_to_graph.py` on all requirement sources, then queries the resulting graph via `graph_query.py`. It does NOT read raw documents inline after extraction.
- Stage 2 reads the approved plan and queries the req-graph, never raw documents.
- Later stages read the approved implementation plan, approved BPMN/DMN/DRL, the immediately preceding approved design, and only the source files they will change.
- Never load whole requirement documents after Stage 1; use `graph_query.py`.
- Exclude `.venv/`, `node_modules/`, `target/`, `dist/`, ZIPs, superseded versions and unrelated examples.
- Secrets and settings: when the plan or the code needs a secret or an environment setting, declare it by NAME in `<slug>-required-env.json` with a plain `howToGet` (2 to 5 short steps for a business user), run `python .claude/skills/orkest-core/scripts/required_env.py sync-example --project projects/<slug>` (writes `.env.example` with empty values), never handle a value and never ask for one in the chat: the person types it in the Studio card, per `.claude/standards/required-env.md`.

## Bootstrap (run once, before anything else)

When the first message says Studio already did the bootstrap and/or preflight, do not repeat them; continue with Stage 1. Started by hand, do them yourself.

When `/build-kogito-e2e` is invoked:

1. **Locate the requirement sources before creating any project directory.** Read the document title and primary application/process heading. Derive the human project name from that content. An invocation argument may help locate the sources but is not authoritative for identity.
2. **Derive the canonical project slug only from that human title** by converting it to lowercase kebab-case. Never from a folder, upload directory, filename or label such as `workflow-1`. If the sources do not reveal a reliable title, ask the user for the application name; do not guess.
3. **Create the canonical project directory**: `mkdir -p projects/<project-slug>`. Never a generic numbered directory.
4. **Resolve the runtime (Quarkus or Spring Boot). Never ask the user in chat.**
   - If `projects/<project-slug>/.agents/generation-state.json` exists, the runtime is the recorded one (`engine.js status --project projects/<project-slug> --json`, `runtime`). Use it and skip the rest of this step.
   - Otherwise, with `--runtime quarkus` or `--runtime spring-boot`, use that value and never second-guess it.
   - With `--runtime auto` or no `--runtime`, decide once by this rule and keep the reason:
     1. An existing backend decides: `projects/<project-slug>/backend/pom.xml` with `io.quarkus:quarkus-bom` or `quarkus-maven-plugin` is Quarkus; `spring-boot-starter-parent` or `spring-boot-maven-plugin` is Spring Boot. This applies only when resuming or extending a project that already has a backend.
     2. Otherwise the requirements decide when they name a stack: Spring, Spring Boot, Spring Security or Spring Data point to Spring Boot; Quarkus or GraalVM native point to Quarkus.
     3. Otherwise Quarkus, Kogito's primary runtime.

     The reason names which rule applied and, for rule 1 or 2, the evidence (the file or the requirement). Tell the user the runtime and the reason in one line; no confirmation.
5. **Initialize generation state** (skip if the state file already exists):
   ```
   node .claude/skills/orkest-core/scripts/generation-state/engine.js init --project projects/<project-slug> --engine kogito --name "<project/application title>" --runtime <runtime> --runtime-reason "<rule applied and evidence>"
   ```
   `<runtime>` is `quarkus` or `spring-boot`. Pass `--runtime-reason` only when the pipeline chose the runtime. This creates `projects/<project-slug>/.agents/generation-state.json`.
6. Verify that the directory basename, `projectSlug` in generation state, graph `meta.slug`, bindings `meta.slug`, and generated artifact prefixes all equal the canonical slug. If a pre-Stage-1 run created `workflow-*` or another generic identity, discard that empty bootstrap state and restart under the canonical directory before producing artifacts.
7. Confirm: "Project directory `projects/<project-slug>/` created and state initialized (Kogito, <runtime>). Starting Stage 1."

Do **not** proceed to Preflight or Stage 1 until steps 1-6 are complete.

---

## Preflight

1. Validate every skill a stage section names has `.claude/skills/<name>/SKILL.md` and every standard `.claude/standards/<name>.md`.
2. Verify graph tools are present and executable:
   ```
   python -m py_compile .claude/skills/kogito-e2e-pipeline/scripts/doc_to_graph.py .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py .claude/skills/kogito-e2e-pipeline/scripts/graph_check.py .claude/skills/kogito-e2e-pipeline/scripts/kogito_quality_gate.py
   ```
6. Verify the generation-state engine runs and that `status` shows the runtime.
7. Verify the toolchain the later stages need: `java -version` and `mvn -v` (JDK and Maven minimums are in the standard). Docker, a database server and a message broker are not prerequisites; do not check for them.

Before each stage, print a short resolution receipt: stage, source, runtime, required skills, true conditional skills (Phase 1 and Phase 2 where applicable), skipped conditional skills, and standards.

---

## Stages

### 1 - Implementation plan (Graph-first)

Organization Artifacts, when `BRD/<slug>/organization/` exists (Studio copies the organization's library there before each run): follow `.claude/standards/organization-inputs.md`. Rules are binding on every stage (a clash with the BRD is an open question); backend skills are read before stages 3, 4 and 6; frontend guidance before stage 7.

Steps 1 to 6 (project name, extraction with `doc_to_graph.py`, requirements-graph viewer, `graph_query.py` slices, blocking open questions, capability flags table, plan v1) are in `references/stage-1-plan.md`. **Read it when you reach Stage 1.** Always: never parse the graph JSON inline, never call an external model API, every open point is put to the person first, one question at a time with a recommendation and its best practice (`.claude/standards/plan-interview.md`; the engine refuses to register the plan until the interview is complete), blocking questions yield `pending-user-input` bindings with no placeholder BPMN element, and register the plan as `implementation-plan` and wait for explicit approval. AI agents are out of scope for Kogito: a requirement for one is a blocking open question (details in the reference).

### 2 - BPMN/DMN/DRL (Two-Phase Integration Resolution)

Check the `bpmn` gate. Print separate Phase 1 and Phase 2 resolution receipts. In this stage `backend/` holds resources only: no `pom.xml`, no Java, no Maven run.

Phase 1 and Phase 2 procedure (integration matrix, effective flags and skill re-resolution, traceability table, raw file authoring under `backend/src/main/resources/`, decomposition limits, bean and handler tasks, decisions, submission gate, pre-presentation checks) is in `references/stage-2-bpmn.md`. **Read it when you reach Stage 2.** Always:

- Print separate Phase 1 and Phase 2 resolution receipts.
- Phase 1 (when `has.integrationCandidates == true`) loads only `kogito-bpmn`, `kogito-expressions`, `kogito-development`; `graph_query.py ... --bindings ... phase1-pending` must exit 0 before Phase 2.
- Phase 2 computes `effective-capability-flags`, then loads the focused skills.
- Models are raw files under `projects/<slug>/backend/src/main/resources/`, never Markdown or fenced XML; no `zeebe:*` extension, no FEEL; create nothing else under `backend/` in this stage.
- Submission gate: `graph_query.py ... --bindings ... unbound-steps` must exit 0; an unresolved blocking open question always stops Stage 2 approval.
- Run `kogito_quality_gate.py --project projects/<slug>` (no `--build`, no Maven yet) with zero errors before presenting; register the main process file as `bpmn` and wait for approval.

### 3 - Backend plan

Planning interview first (`.claude/standards/plan-interview.md`, `--stage backend-plan`): ask, one at a time with recommendation and best practice, only what Stage 1 and the approved models do not already settle (usually few, never one already answered); run `plan_interview.py complete`; the plan carries `render` as **Decisions**; `engine.js new-version` refuses the plan until then.

Read the approved plan and models. The runtime is the one in generation state; load only its references from `new-kogito-app` and the focused skills. Implement only the beans and handlers present in `integrationBindings[]`. Using `tdd`, name the test seams (beans, handlers, process tests, REST contract) and an ordered test list per bean/handler/endpoint, tracing each test to a BPMN element ID or requirement ID, so plan approval also confirms the seams. Produce an explicit mapping of process ID, `drools:packageName`, service task operations, handler task names, variables, user tasks and groups, DMN/DRL models, signals, messages and errors to classes and files. Include the scaffold inputs for `new-kogito-app`: group id (ask the user if the project has none), base package and application class, with the port from the standard. Show the file structure as `.claude/standards/kogito-artifacts.md` says ("How a plan shows the file structure"): a short tree from `projects/<slug>/`, no right-hand comments, a `File | What it holds` table, and one sentence that the base package is the slug without hyphens. Write it under `projects/<slug>/docs/`, register it as `backend-plan`, and wait for approval.
Security preflight: apply the Stage 3 and 4 rows of `.claude/standards/security-preflight.md` (Kogito reading: `kogito-implementation.md`, Security) in the plan (configuration, limits, logging, dependency scanning and SBOM, `.gitignore`) so the code needs no rework at the security review. Do not reload the AI-agent or governance skills here.

### 4 - Backend implementation

1. Scaffold `projects/<slug>/backend/` with `new-kogito-app` for the recorded runtime, into the existing folder. It adds the pom, configuration and (Spring Boot) the application class around the approved resources and never overwrites them. Its `{{tokens}}` come from the standard, the plan and the user.
2. Verify the scaffold with `mvn -B clean package -DskipTests` in `backend/`, which also validates and generates the approved processes.
3. Implement the approved plan with `kogito-service-tasks`, `kogito-user-tasks`, `kogito-decisions` and `kogito-eventing` as the manifest resolves them. Every bean method, handler task name, variable name, process ID and DMN/DRL model name must exactly match the approved model. Work test-first with `tdd` and `kogito-testing`: observe each test fail (red) before implementing, one vertical slice at a time. Record executed tests in `testScenarios[]` (test class and method) so Stage 8 can verify them.
4. Compile and run the backend tests before marking complete.

Before marking this stage complete, run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` and fix every Critical or High finding it prints; apply the Stage 3 and 4 rows of `.claude/standards/security-preflight.md` while writing the code.

If your agent has subagents, delegate steps 1 to 4 to the `brickwright` subagent, giving it the approved plan and the standards to follow. A helper request covers one module (workers, API or tests), not this conversation. You keep every `engine.js` call, the summary and the decisions. Both subagents run without `CLAUDE.md` (`omitClaudeMd`), so every delegation request names the approved plan, the stage's standards and skills (resolve them from the manifest), the project folder and, when `BRD/<slug>/organization/` exists, `.claude/standards/organization-inputs.md`, and restates the rules they do not see: never write or read a secret or `.env` (environment variable names only), deploy or start nothing outside the local development environment, invent no requirement (an unknown goes back as a question), and never call `engine.js`. Model and effort are set when the session or stage starts and are not changed mid-stage (changing them breaks the prompt cache): `brickwright` runs on Sonnet at medium effort and `plumbline` on Haiku, as their files say.

### 5-6 - Database

When `has.persistence=false`, skip both stages with reason `no-persistence`; instances then stay in memory, as the standard describes. Otherwise run the planning interview for `db-design` first (`.claude/standards/plan-interview.md`, only what Stage 1 and the backend plan do not already settle; `new-version` is refused until `plan_interview.py complete` succeeds), then design from the approved plan, BPMN variables and the backend domain model, following `kogito-persistence` and `new-database`. PostgreSQL is an opt-in; connection details come from environment variables and are never hardcoded. Write the database design under `projects/<slug>/docs/`, register and approve `db-design`, then implement inside the project. Restart tests follow `kogito-testing`. Run migration validation, compile and tests before completing.

If your agent has subagents, delegate the Stage 6 implementation to `brickwright`, as in Stage 4.

### 7 - Frontend

Organization Artifacts, when present: read `organization/frontend/` first and apply it as `.claude/standards/organization-inputs.md` says; rules still bind this stage. Clone a UI template: `new-react-app/references/ui-quality.md`.

Once the screens run, record and report their addresses as `.claude/standards/live-urls.md` says.

Derive process-start fields from the generated REST schema and approved BPMN variables. Derive task forms from BPMN user tasks and the task API (`kogito-user-tasks`). Verify the process ID base path, the user task ids and completion payloads exactly match the approved model and backend. Apply `vercel-react-best-practices` client-side rules (not `server-*`; no SWR unless approved) without changing model-bound identifiers, and cover hooks and completion payloads test-first with `tdd`. Build the frontend, render workflow screens and obtain approval.

If your agent has subagents, delegate building the frontend to `brickwright`, as in Stage 4.

### 7b - Security review

Stage 7b is the state stage `security` (Stage 8 and 9 keep their numbers). It runs after the code phase of Stage 8 (8a) has passed and before the tests are run (8b): the security gate refuses while `<slug>-graph-check-report.jsonl` is missing or records an error. Follow `.claude/skills/camunda-security-review/references/orkest-pipeline.md` (**read it when you reach Stage 7b**): `engine.js start --stage security`, run `python .claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug>`, triage every finding into `projects/<slug>/security/triage.json`, fix confirmed Critical and High findings through `brickwright`, run the gate until it exits 0, then `engine.js complete --stage security`. No login is reviewed (owner decision, shown as an accepted risk). Kogito coverage is partial and the report says so.

### 8 - Validation

Stage 8 runs in two phases around Stage 7b, and the order is real: **8a, the code phase** (`graph_check.py --phase code`, the quality gate, lint, compile and build; no test is run yet) writes the Code row; **Stage 7b, the security review**, starts only once 8a passes (its gate refuses otherwise); **8b, the tests phase** runs the tests and then `graph_check.py --phase tests`, and a complete `graph_check.py` run (no `--phase`) is the final result. Stage 9 is blocked until it exits 0. Studio shows Code, Security, Tests, Live run in that order.

Run the code phase of `graph_check.py` first:
```
python .claude/skills/kogito-e2e-pipeline/scripts/graph_check.py \
  --req-graph  projects/<slug>/requirements/<slug>-req-graph.json \
  --bindings   projects/<slug>/requirements/<slug>-design-bindings.json \
  --project    projects/<slug> \
  --phase code
```
→ Must exit 0 before Stage 7b. It makes nine checks: staleness, step coverage, integration coverage, reverse BPMN, decision coverage, user task coverage, test coverage (declared), runtime conformance, open questions. The tenth direction, test execution (from the surefire reports), runs in the tests phase (`--phase tests`, 8b), and a complete run (no `--phase`) is the final result.

Then run the rest of the code phase (8a):
```
python .claude/skills/kogito-e2e-pipeline/scripts/kogito_quality_gate.py --project projects/<slug> --build
```
- Identifier matrix comparison across models, beans/handlers, API, DB, frontend and tests.
- Backend and process tests (`mvn -B verify` in `backend/`). They run inside the application: no Docker, broker or external cluster.
- Database migration validation when applicable.
- Frontend lint/test/build.

Any identifier/type mismatch, failed command, or `graph_check.py` error blocks Stage 9. Warnings must be reported with an owner and disposition.

If your agent has subagents, delegate the backend and process test, migration and frontend test, lint and build runs to the `plumbline` subagent, naming the exact commands. You run the gates above yourself and judge every result.

### 9 - Runtime verification

Start the application on its own, in dependency order, with the runtime's run command from `.claude/docs/env-kogito-local.md` (use `kogito-process-mgmt` for endpoints) and the port from the standard. Spring Boot starts only now because a process exists. Check the health endpoint, then a representative process path (start an instance, resume a user task or signal if the model has one, confirm the end state). Start the frontend and run that path through it too. Stop what you started by the process listening on its port, unless a live run was asked for. Report a URL only after checking it live in the same turn. Record and report the application's addresses and the backend's address and start steps (the `backend` object), and leave servers running when a live run was asked for, as `.claude/standards/live-urls.md` says. Finish with stage status, artifact paths, validation results, unresolved assumptions and any skipped stages.

## Naming

Use a short project slug. Every generated artifact stays under `projects/<project-slug>/`. Review artifacts are `<project-slug>-<artifact-type>-vN.<ext>`. Executable BPMN/DMN/DRL filenames remain stable and version-free under `projects/<project-slug>/backend/src/main/resources/`; every `new-version` of `bpmn` snapshots all models into `projects/<project-slug>/versions/bpmn/vN/`; see `.claude/standards/kogito-artifacts.md`.
