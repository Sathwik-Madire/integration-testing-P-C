---
name: camunda-e2e-pipeline
description: Approval-gated stages from BRD/BDA/PDA requirements to a tested Camunda 8 application (BPMN/DMN, Spring Boot, PostgreSQL, React). Use when building a Camunda app end to end, resuming a build or checking the next stage. Loaded by /build-camunda-e2e; not for Camunda 7 (use camunda7-e2e-pipeline).
user-invocable: false
license: Proprietary
compatibility: Requires node, the repo Python venv, Java and Maven for the backend, npm for the frontend, and c8ctl with a local Camunda 8 Run cluster (or Camunda SaaS access) for the runtime stages.
---

# Build Camunda E2E (`/build-camunda-e2e`)

Build the application stage by stage. Never advance past a document gate without explicit approval of the current version. Use `.claude/skills/orkest-core/scripts/generation-state/engine.js` for every gate and `.claude/skill-manifest.json` (`engines.camunda`) to load only stage-local guidance.

## Context policy

- Stage 1 runs `doc_to_graph.py` on all BRD sources, then reads the graph only through `graph_query.py`. No stage after extraction reads a raw BRD or parses the graph JSON inline.
- Later stages read the approved implementation plan, the approved BPMN/DMN, the immediately preceding approved design, and only the source files they will change.
- Exclude `.venv/`, `node_modules/`, `target/`, `dist/`, ZIPs, superseded versions and unrelated examples.
- Organization artifacts: when `BRD/<slug>/organization/` exists, follow `.claude/standards/organization-inputs.md` in every stage; the stage references say where each part applies.
- Secrets and settings: when the plan or the code needs a secret or an environment setting, declare it by NAME in `<slug>-required-env.json` with a plain `howToGet` (2 to 5 short steps for a business user), run `python .claude/skills/orkest-core/scripts/required_env.py sync-example --project projects/<slug>` (writes `.env.example` with empty values), never handle a value and never ask for one in the chat: the person types it in the Studio card, per `.claude/standards/required-env.md`.

## Bootstrap (once, before anything else)

When the first message says Studio already did the bootstrap and/or the preflight, do not repeat those steps; continue with Stage 1. Without that statement (started by hand), do them yourself as before.

1. Locate the BRD/BDA/PDA sources before creating any directory. Read the document title and primary heading; the human project name comes from that content, never from an invocation argument, folder, filename or label such as `workflow-1`.
2. The canonical slug is that title in lowercase kebab-case (`"Trade Finance"` becomes `trade-finance`). If the sources show no reliable title, ask for the application name; do not guess.
3. `mkdir -p projects/<project-slug>`. Never reuse a generic numbered directory.
4. Initialize generation state (skip when `projects/<project-slug>/.agents/generation-state.json` exists):
   ```
   node .claude/skills/orkest-core/scripts/generation-state/engine.js init --project projects/<project-slug> --engine camunda --name "<BRD project/application title>" --engine-version <version>
   ```
   `<version>` is the `--engine-version` the command received. It is required for a new project: `init` refuses without it, you never pick one, and you never ask in chat; when invoked by hand without it, ask the person once to choose an id from `scripts/camunda-versions.json`. Append any `--agentic ...` arguments exactly as received; `has.aiAgentSubprocess` then follows the person's choice (Stage 2).
5. From here on the version is `engineVersion` in `engine.js status --project projects/<project-slug> --json`. Starter and dependency coordinates, Java client, Spring Boot, Java, REST API generation and the element-template engine version come from that version's row in `scripts/camunda-versions.json`; never write them from memory. A `null` field is not confirmed: verify it with `camunda-docs` or record an assumption.
6. Verify that the directory name, `projectSlug` in state, graph and bindings `meta.slug` and all artifact prefixes equal the canonical slug. If an earlier run created a generic identity, discard that empty state and restart under the canonical directory.
7. Say "Project directory `projects/<project-slug>/` created and state initialized. Starting Stage 1." Do not continue to Preflight until steps 1 to 6 hold.

## Preflight

1. `.claude/skill-manifest.json`: `engines.camunda.stages` contains exactly `preflight`, `stage-1` through `stage-9`, and `security`; every referenced skill has `.claude/skills/<name>/SKILL.md`, every standard has `.claude/standards/<name>.md`; `phase1-conditional` and `phase2-conditional` of `stage-2` are valid; resolution sources are only `none`, `bootstrap-implementation-plan` and `approved-bpmn`.
2. `python -m py_compile .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py .claude/skills/camunda-e2e-pipeline/scripts/graph_check.py .claude/skills/camunda-bpmn/scripts/bpmn_quality_gate.py` succeeds and `engine.js status` runs.

Before each stage print a resolution receipt: stage, source, required skills, true and skipped conditional skills (Phase 1 and Phase 2 for Stage 2), standards.

## Stage map

Execution order: 1, 2, 3, 4, 5, 6, 7, **8a, 7b, 8b**, 9. Stage 8 is split around the security review: 8a (code phase) passes, Stage 7b (the security review, state stage `security`) needs 8a, 8b (tests phase) needs 7b. Stage 9 stays blocked until a complete `graph_check.py` run (no `--phase`) exits 0. Studio shows Code, Security, Tests, Live run in that order.

| Stage | Kind | Registered artifact | Read when you reach it |
|---|---|---|---|
| 1 Implementation plan | document | `implementation-plan` | [references/stage-1-plan.md](references/stage-1-plan.md) |
| 2 BPMN/DMN | document | `bpmn` | [references/stage-2-bpmn.md](references/stage-2-bpmn.md) |
| 3 Backend plan | document | `backend-plan` | [references/stage-3-6-backend-and-database.md](references/stage-3-6-backend-and-database.md) |
| 4 Backend | code | none | same file |
| 5 Database design | document (skipped with `no-persistence`) | `db-design` | same file |
| 6 Database implementation | code (skipped with stage 5) | none | same file |
| 7 Frontend | code | none | [references/stage-7-9-frontend-security-runtime.md](references/stage-7-9-frontend-security-runtime.md) |
| 8a Code phase | validation | none | [references/stage-8-verify.md](references/stage-8-verify.md) |
| 7b Security review | code | none | the Stage 7 file above, then `.claude/skills/camunda-security-review/references/orkest-pipeline.md` |
| 8b Tests phase | validation | none | [references/stage-8-verify.md](references/stage-8-verify.md) (also the process-test rules for Stages 3 and 4) |
| 9 Runtime verification | live run | none | the Stage 7 file above |

Rules for all stages:

- A document stage ends with `engine.js new-version`, a summary, and a stop for explicit approval; run `engine.js approve` only for that exact version. A code stage starts with `engine.js start` and ends with `engine.js complete` after its tests pass.
- A skipped stage uses `engine.js skip` with its reason.
- Turn continuity and the closing report of every stage (files, gates with exit codes, what waits): `.claude/standards/turn-continuity.md`. Intake channel and form prefill: `.claude/standards/intake-and-prefill.md`.
- A turn never ends on a promise to continue: nothing resumes you, and what you started in the background stops with the turn. When a step waits for the local cluster, start it and poll it inside the same turn (a few seconds apart, up to three minutes); if it does not answer, say so plainly and stop with one question. End every turn on a finished stage, a document waiting for approval, or a question.
- After a code stage completes, tell the person in one short message what was built and which stage comes next, then continue to it in the same turn unless it needs approval or an answer. When the person asks to start the tests, run the missing prerequisites in order (8a code phase, 7b security review) and then 8b; say which one is missing instead of stopping silently.
- If your agent has subagents (otherwise do the work yourself): the `brickwright` subagent writes the code of Stages 4, 6 and 7 and the security fixes; the `plumbline` subagent runs the Stage 8 commands you name. A helper request covers one module (workers, API or tests), not this conversation. You keep every `engine.js` call and every gate result. Both subagents run without `CLAUDE.md` (`omitClaudeMd`), so every delegation request names the approved plan, the stage's standards and skills (resolve them from the manifest), the project folder and, when `BRD/<slug>/organization/` exists, `.claude/standards/organization-inputs.md`, and restates the rules they do not see: never write or read a secret or `.env` (environment variable names only), deploy or start nothing outside the local development environment, invent no requirement (an unknown goes back as a question), and never call `engine.js`. Model and effort are set when the session or stage starts and are not changed mid-stage (changing them breaks the prompt cache): `brickwright` runs on Sonnet at medium effort and `plumbline` on Haiku, as their files say.

### Stage 1 and 2 essentials

- Stage 1: `doc_to_graph.py` extracts (never an external model API, never `--dry-run`), `graph_query.py` slices feed the plan, every open point is put to the person first, one question at a time with a recommendation and its best practice (`.claude/standards/plan-interview.md`; the engine refuses to register the plan until the interview is complete), a blocking open question yields a `pending-user-input` binding and no placeholder BPMN element until it is answered, and the plan carries the interview's decisions, the capability flags, the agentic choice, the security decisions and the Organization context.
- Handed over from Pega: when Studio's first message and `engine.js status` show `implementation-plan` already approved at v1 from the Pega plan, do not write a plan or run the Stage 1 interview; do Stage 1 steps 2 to 3 (extraction, graph, checks) and go to Stage 2 (see "Handed over from Pega" in `references/stage-1-plan.md`).
- Stage 2: the person's Studio connector choice decides each integration; `phase1-pending` is how you read it. Phase 1 (when `has.integrationCandidates == true`) loads only `camunda-bpmn` and `camunda-development`; `graph_query.py ... phase1-pending` must exit 0 before Phase 2, which computes `effective-capability-flags` and loads the focused skills. BPMN is raw XML at `projects/<slug>/resources/<processId>.bpmn`. `unbound-steps` must exit 0 and `bpmn_quality_gate.py` and `bpmn-layout-audit.mjs` must report no errors before approval is requested.

## Naming

Every generated artifact stays under `projects/<project-slug>/`. Review artifacts are `<project-slug>-<artifact-type>-vN.<ext>`; deployable BPMN/DMN filenames are stable and version-free under `resources/`; every `new-version` of `bpmn` snapshots all models into `projects/<slug>/versions/bpmn/vN/` (see them with `engine.js show`).
