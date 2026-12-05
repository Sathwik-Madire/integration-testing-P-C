---
name: camunda7-e2e-pipeline
description: Runs the approval-gated stages from BRD requirements to a tested Camunda 7 application (BPMN, DMN, delegates, database, React). Loaded by /build-camunda7-e2e. Use when building a Camunda 7 app end to end, resuming a build or checking the next stage. Not for Camunda 8 (use camunda-e2e-pipeline).
user-invocable: false
license: Proprietary
compatibility: Requires node (tools/camunda7 after npm install there), the repo Python venv, Java 21 and Maven for the backend, npm for the frontend. Stage 9 uses the app's embedded Camunda 7 engine (Cockpit and Tasklist) or a local Camunda 7 Run a person installed.
---

# Build Camunda 7 E2E (`/build-camunda7-e2e`)

Build the application stage by stage. Never advance past a document gate without explicit approval of the current version. Use `.claude/skills/orkest-core/scripts/generation-state/engine.js` for every gate and `.claude/skill-manifest.json` (`engines.camunda7`) for stage guidance. The stages mirror the Camunda 8 E2E pipeline; this names only Camunda 7 differences. Camunda 7 has Camunda Connect and community mail, but no Hub or templates, no FEEL in BPMN and no agentic option: never load Camunda 8 connector, AI agent, governance, FEEL or command-line skills.

## Camunda 7 in one table

| Topic | Camunda 7 (this engine) | Not here (Camunda 8) |
|---|---|---|
| Extension namespace | `camunda:` (`http://camunda.org/schema/1.0/bpmn`) | `zeebe:` |
| Expressions | JUEL `${...}`; FEEL only in DMN | FEEL `=expr` |
| Service task | `JavaDelegate` bean, or external task (`camunda:topic`) with a worker | `@JobWorker`, C8 |
| Tests | JUnit 5, `camunda-bpm-junit5`, `camunda-bpm-assert` | Camunda Process Test |
| Engine at run time | embedded in the Spring Boot app, Cockpit and Tasklist at `/camunda/app/` | Camunda 8 Run |
| BPMN location | `backend/src/main/resources/processes` (auto-deployed) | `resources/` |
| Version | the `camunda7` block of `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (Camunda, Spring Boot, Java) | 8.6 to 8.10 |

Rules: `.claude/standards/camunda7-bpmn.md`, `camunda7-implementation.md`; engine-neutral naming and layout: `bpmn.md`, `camunda-implementation.md`, `camunda-artifacts.md`.

## Context policy

- Stage 1 runs `doc_to_graph.py` on all BRD sources, then reads the graph only through `graph_query.py`. No later stage reads a raw BRD or parses the graph JSON inline.
- Later stages read the approved plan, the approved BPMN/DMN, the preceding approved design and only the files they change.
- Exclude `.venv/`, `node_modules/`, `target/`, `dist/`, ZIPs, superseded versions and unrelated examples.
- Organization artifacts: when `BRD/<slug>/organization/` exists, follow `.claude/standards/organization-inputs.md` in every stage.
- Secrets and settings: when the plan or the code needs a secret or an environment setting, declare it by NAME in `<slug>-required-env.json` with a plain `howToGet` (2 to 5 short steps for a business user), run `python .claude/skills/orkest-core/scripts/required_env.py sync-example --project projects/<slug>` (writes `.env.example` with empty values), never handle a value and never ask for one in the chat: the person types it in the Studio card, per `.claude/standards/required-env.md`.

## Bootstrap (once)

When the first message says Studio already did the bootstrap or preflight, skip those steps. Otherwise:

1. Locate the BRD sources; read the title and primary heading. The human name and the canonical lowercase kebab-case slug come from that content, never from a folder, filename or label such as `workflow-1`. No reliable title: ask for the application name.
2. `mkdir -p projects/<slug>`, then, unless `projects/<slug>/.agents/generation-state.json` exists:
   ```
   node .claude/skills/orkest-core/scripts/generation-state/engine.js init --project projects/<slug> --engine camunda7 --name "<BRD title>" --engine-version <version>
   ```
   The version is the `--engine-version` received; `init` refuses without it. Never pass `--agentic`.
3. The version is `engineVersion` in `engine.js status --project projects/<slug> --json`. Dependency versions come from the `camunda7` block of `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` and other coordinates from the Camunda 7 documentation, never memory; a fact neither shows is an assumption in the plan.
4. Directory name, `projectSlug`, graph and bindings `meta.slug` and artifact prefixes all equal the slug. Then say "Project directory `projects/<slug>/` created and state initialized. Starting Stage 1."

## Preflight

1. `.claude/skill-manifest.json`: `engines.camunda7.stages` contains exactly `preflight`, `stage-1` through `stage-9`, and `security`; every referenced skill has `.claude/skills/<name>/SKILL.md` and every standard has `.claude/standards/<name>.md`.
2. `python -m py_compile .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py` succeeds, `engine.js status` runs, and `node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs lint` on a sample file runs (if it prints "Cannot find package", run `npm install` in `tools/camunda7` once).

Before each stage print a resolution receipt: stage, source, required skills, true and skipped conditional skills, standards.

## Stage map

Execution order: 1, 2, 3, 4, 5, 6, 7, **8a, 7b, 8b**, 9. Stage 7b (state stage `security`) needs 8a; 8b needs 7b; Stage 9 stays blocked until the complete Stage 8 check exits 0. Studio shows Code, Security, Tests, Live run.

| Stage | State stage | Kind | Read when you reach it |
|---|---|---|---|
| 1 Implementation plan | `implementation-plan` | document | [references/stage-1-plan.md](references/stage-1-plan.md) |
| 2 BPMN/DMN/forms | `bpmn` | document | [references/stage-2-bpmn.md](references/stage-2-bpmn.md); run `scripts/choices_pending.py` first, the person's Studio connector choice decides the integration |
| 3 Backend plan | `backend-plan` | document | [references/stage-3-6-backend-and-database.md](references/stage-3-6-backend-and-database.md) |
| 4 Backend | `backend-implementation` | code | same file |
| 5 Database design | `db-design` (skipped with `no-persistence`) | document | same file |
| 6 Database implementation | `db-implementation` | code | same file |
| 7 Frontend | `frontend-ui` | code | [references/stage-7-9-frontend-security-runtime.md](references/stage-7-9-frontend-security-runtime.md) |
| 8a Code phase | derived Code row | validation | [references/stage-8-verify.md](references/stage-8-verify.md) |
| 7b Security review | `security` | code | the Stage 7 file, then `.claude/skills/camunda-security-review/references/orkest-pipeline.md` |
| 8b Tests phase | derived Tests row | validation | [references/stage-8-verify.md](references/stage-8-verify.md) |
| 9 Runtime | derived Live run row | live run | the Stage 7 file |

Rules for all stages:

- A document stage ends with `engine.js new-version`, a summary and a stop for explicit approval; run `engine.js approve` only for that exact version. A code stage starts with `engine.js start` and ends with `engine.js complete` after its tests pass. A skipped stage uses `engine.js skip` with its reason.
- Every plan and design stage (`implementation-plan`, `backend-plan`, `db-design`) is written after the planning interview of `.claude/standards/plan-interview.md`; `engine.js new-version` refuses it until `plan_interview.py complete` succeeds, and `--auto` never answers it.
- Turn continuity and the closing report of every stage (files, gates with exit codes, what waits): `.claude/standards/turn-continuity.md`. Intake channel and form prefill: `.claude/standards/intake-and-prefill.md`.
- A turn never ends on a promise to continue: nothing resumes you and background work stops with the turn. Start what a step needs and poll it inside the same turn (a few seconds apart, up to three minutes); if it does not answer, say so and stop with one question. End every turn on a finished stage, a document waiting for approval, or a question.
- After a code stage completes, say in one short message what was built and what comes next, then continue unless the next step needs approval or an answer. When the person asks to start the tests, run the missing prerequisites in order (8a, 7b) then 8b.
- If your agent has subagents (otherwise do the work yourself): the `brickwright` subagent writes the code of Stages 4, 6 and 7 and the security fixes; the `plumbline` subagent runs the Stage 8 commands you name. A helper request covers one module (workers, API or tests), not this conversation. You keep every `engine.js` call and every gate result. Both subagents run without `CLAUDE.md` (`omitClaudeMd`), so every delegation request names the approved plan, the stage's standards and skills (resolve them from the manifest), the project folder and, when `BRD/<slug>/organization/` exists, `.claude/standards/organization-inputs.md`, and restates the rules they do not see: never write or read a secret or `.env` (environment variable names only), deploy or start nothing outside the local development environment, invent no requirement (an unknown goes back as a question), and never call `engine.js`. Model and effort are set when the session or stage starts and are not changed mid-stage (changing them breaks the prompt cache): `brickwright` runs on Sonnet at medium effort and `plumbline` on Haiku, as their files say.
- Never invent a requirement: an unknown is an open question or an explicit assumption. Never deploy or start instances outside the local development environment unless asked.

## Naming

Every generated artifact stays under `projects/<slug>/`. Review artifacts are `<slug>-<artifact-type>-vN.<ext>`; deployable BPMN/DMN/forms keep stable names under `backend/src/main/resources/`; every `new-version` of `bpmn` snapshots all models into `projects/<slug>/versions/bpmn/vN/` (see them with `engine.js show`).
