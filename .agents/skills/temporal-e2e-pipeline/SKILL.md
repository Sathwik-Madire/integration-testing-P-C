---
name: temporal-e2e-pipeline
description: The 9 approval-gated stages that take BRD requirements to a running, tested Temporal process application. Loaded by the /build-temporal-e2e slash command (.claude/commands/build-temporal-e2e.md); use it when the user asks to build a Temporal application end to end from requirements documents.
argument-hint: "[process domain and requirements sources]"
user-invocable: false
license: Proprietary
compatibility: Requires node, python 3.13 with the repo venv, the Temporal CLI (temporal server start-dev) and the toolchain of the chosen SDK language; PostgreSQL only if persistence is required.
---

# Build Temporal E2E (`/build-temporal-e2e`)

Build a production-ready Temporal application stage by stage from BRD/BDA/PDA documents.

Never advance past a document gate without explicit user approval of the current version.
Use `.claude/skills/orkest-core/scripts/generation-state/engine.js` for every gate and the skills each stage section names (Temporal has no manifest block) for stage-local guidance.

## Context & staleness policy

- Stage 1 runs `scripts/doc_to_graph.py` on all BRD sources, then queries the graph via `scripts/graph_query.py`; never parse the raw BRD after extraction.
- Stage 2 reads the approved plan and queries the req-graph, never raw BRDs.
- Later stages read only approved plans, interface specifications and the code files they change.
- Exclude `.venv/`, `node_modules/`, `target/`, `dist/` and temporary artifacts.

---
- Secrets and settings: declare each needed secret or setting by NAME in `<slug>-required-env.json` with a plain `howToGet`, then run `python .claude/skills/orkest-core/scripts/required_env.py sync-example --project projects/<slug>`. Never handle or ask for a value in the chat: the person types it in the Studio card (`.claude/standards/required-env.md`).

## Bootstrap (Run once before anything else)

When the first message says Studio already did the bootstrap and/or preflight, do not repeat them; continue with Stage 1. Started by hand, do them yourself.

1. **Locate the client BRD/BDA/PDA sources.** Read the document title and primary process heading. Derive the human project name from it; if there is no reliable title, ask the user.
2. **Derive the canonical project slug** in lowercase kebab-case (e.g., `"Money Transfer"` → `money-transfer`). Never from a folder name, filename or label such as `workflow-1`.
3. **Create the project directory**:
   ```bash
   mkdir -p projects/<project-slug>
   ```
4. **Initialize generation state**:
   ```bash
   node .claude/skills/orkest-core/scripts/generation-state/engine.js init --project projects/<project-slug> --engine temporal --name "<BRD Project Title>"
   ```
   When the command received `--agentic ...` (chosen before the run; never ask it in chat), append it to this `init` call exactly as received. `has.aiAgentSubprocess` follows it.
5. Confirm: `"Project directory projects/<project-slug>/ created and generation state initialized. Starting Stage 1."`

---

## Preflight Verification

1. Every skill and standard a stage section names must exist under `.claude/skills/<name>/SKILL.md` or `.claude/standards/<name>.md`.
2. Verify the Python tools compile:
   ```bash
   python -m py_compile .claude/skills/temporal-e2e-pipeline/scripts/doc_to_graph.py .claude/skills/temporal-e2e-pipeline/scripts/graph_query.py .claude/skills/temporal-e2e-pipeline/scripts/graph_check.py .claude/skills/temporal-e2e-pipeline/scripts/temporal_quality_gate.py
   ```
3. Verify the Temporal CLI runs:
   ```bash
   temporal --version
   ```
4. Verify the generation state engine runs.

---

## The 9-Stage Build Sequence

```
BRD / BDA / PDA  ──►  doc_to_graph.py  ──►  Temporal Requirements Graph (immutable)
                                                        │
                                                        ▼
        ┌────────────────────────────────────────────────────────────────────────┐
        │                 /build-temporal-e2e  (approval-gated)                  │
        │                                                                        │
        │  1. Implementation Plan       (graph extraction + query)               │
        │  2. Workflow Specification    (activity matrix → interface contracts)  │
        │  3. Worker & Service Plan     (worker topology + TDD seams)            │
        │  4. Workflow & Activity Code  (deterministic workflows + activities)   │
        │  5. Database Design           (skippable if has.persistence=false)     │
        │  6. Database Implementation   (migrations + repository tests)          │
        │  7. Frontend / Client UI      (React + Vite workflow controls)         │
        │  8. Validation & Quality Gate (graph_check + determinism quality gate) │
        │  9. Runtime Verification      (dev server + live representative run)   │
        └────────────────────────────────────────────────────────────────────────┘
                                                        │
                                                        ▼
                        Deployable Temporal Process Application 🎉
```

### Stage 1 — Implementation Plan (Graph-first)

Organization Artifacts, when `BRD/<slug>/organization/` exists (Studio copies the organization's library there before each run): follow `.claude/standards/organization-inputs.md`. Rules are binding on every stage (a clash with the BRD is an open question); backend skills are read before stages 3, 4 and 6; frontend guidance before stage 7.

1. Extract requirements bundle:
   ```bash
   python .claude/skills/temporal-e2e-pipeline/scripts/doc_to_graph.py --sources <files> --project-name "<BRD Project Title>" --prepare-extraction
   ```
2. Read `projects/<slug>/requirements/<slug>-extraction-input.json` once. Using the current agent session, apply its extraction instructions to every source and write `projects/<slug>/requirements/<slug>-semantic-extraction.json` matching `outputContract`, copying each source's SHA-256 into `sourceSha256`. Do not call an external LLM API, and never use `--dry-run` for a client workflow (it is test-only).
3. Emit graph and initial design bindings:
   ```bash
   python .claude/skills/temporal-e2e-pipeline/scripts/doc_to_graph.py --sources <files> --project-name "<BRD Project Title>" \
     --semantic-extraction projects/<slug>/requirements/<slug>-semantic-extraction.json
   ```
   Also pass `--model-id <the model you are running as>` so the graph records the real extraction model.
4. Generate the standalone HTML Architecture Viewer:
   ```bash
   node .claude/skills/temporal-e2e-pipeline/scripts/req-graph-viewer/serve.js projects/<slug>/requirements/<slug>-req-graph.json --no-open
   ```
4b. Read `agentic` from `engine.js status --json` and record it in the plan as a decision (`Agentic workflow: yes (provider, model, secret name)` or `no`, chosen by the user). `doc_to_graph.py` seeds `has.aiAgentSubprocess` in the bindings from it. When `yes`, end the plan with a section `Before you run`: set the environment variable named by the secret name to the key in the window that starts the worker (PowerShell: `$env:NAME = "<your key>"`; macOS or Linux: `export NAME="<your key>"`); never put the key in a file. Studio never sets it. Never write a key.
5. Query graph summary and open blocking questions:
   ```bash
   python .claude/skills/temporal-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json summary
   python .claude/skills/temporal-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json open-questions --filter severity=blocking
   ```
5b. Planning interview, before any plan is drafted. Follow `.claude/standards/plan-interview.md` with `--stage implementation-plan`: register every open point (each with its recommendation and the best practice behind it), ask them one at a time and stop after each until the person answers. Do not write the plan while a question is open, and never answer for the person. Its questions come from the blocking open questions above, from anything low-confidence, unverified or in conflict, from the rows of the security table (`.claude/standards/security-preflight-temporal.md`, "Decide in the plan") that the sources do not settle, and from the Organization context.
6. Only when `plan_interview.py complete` has succeeded, write the implementation plan to `projects/<slug>/docs/<slug>-implementation-plan-v1.md`. It contains the interview's `render` output as its **Decisions** section and no list of questions waiting for the person; whatever they put off is listed under **Assumptions**. It also has a `Security decisions` section that answers each row of the "Decide in the plan" table of `.claude/standards/security-preflight-temporal.md` in one line, from the sources or from the person's answers; the plan must not pass approval with an unanswered row. Register it as `implementation-plan` (the engine refuses before the interview is complete) and await explicit user approval.

---

### Stage 2 — Workflow & Activity Specification

Check gate:
```bash
node .claude/skills/orkest-core/scripts/generation-state/engine.js check-gate --project projects/<slug> --stage workflow-spec
```

#### Phase 1: Activity & Integration Decision Matrix
- Load `temporal-development`.
- Choices: `python .claude/skills/temporal-e2e-pipeline/scripts/choices_pending.py --graph <req-graph>` (exit 1: stop, send the person to Studio). Bind the person's choice (`temporal-activity` default, `temporal-local-activity`, `temporal-signal`); `agent` picks only among these ([3b] enforces).
- For each activity node in the graph, resolve:
  - Normal Activity vs Local Activity.
  - Timeout configuration (`startToCloseTimeout`, `scheduleToCloseTimeout`, `heartbeatTimeout`).
  - Retry policy (`maximumAttempts`, `backoffCoefficient`, `nonRetryableErrorTypes`).
- Verify Phase 1 completion:
  ```bash
  python .claude/skills/temporal-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json phase1-pending
  ```
  Must exit 0 before Phase 2.

#### Phase 2: Workflow Interface Specification
- Load `temporal-workflow` and conditional skills (`temporal-activity`, `temporal-schedule`, `temporal-ai-agents`, `temporal-agentic-governance`). Run `effective-capability-flags` first; the last two load only when `has.aiAgentSubprocess` is true (the person's agentic choice).
- When it is true, audit the specification with `temporal-agentic-governance` and write `projects/<slug>/<slug>-governance-report.json`; fix CRITICAL and HIGH findings before presenting.
- Author `projects/<slug>/docs/<slug>-workflow-spec-v1.md` containing:
  - Workflow signatures, input types, return types, and task queue name.
  - Activity signatures and timeout profiles.
  - Signals, Queries, and Updates specifications.
  - Saga compensation definitions.
  - Mermaid sequence diagram showing the workflow event flow.
- Check unbound steps gate:
  ```bash
  python .claude/skills/temporal-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json --bindings projects/<slug>/requirements/<slug>-design-bindings.json unbound-steps
  ```
- Security preflight: follow the Stage 2 rows of `.claude/standards/security-preflight-temporal.md`, then run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` and fix what it prints before asking for approval.
- Register and await approval:
  ```bash
  node .claude/skills/orkest-core/scripts/generation-state/engine.js new-version --project projects/<slug> --stage workflow-spec --file projects/<slug>/docs/<slug>-workflow-spec-v1.md
  ```

---

### Stage 3 — Worker & Service Architecture Plan

Check gate:
```bash
node .claude/skills/orkest-core/scripts/generation-state/engine.js check-gate --project projects/<slug> --stage worker-plan
```
- Load `new-temporal-app`, `temporal-worker`, and `tdd`.
- Plan the code layout for the target SDK (TypeScript, Python, Java/Spring Boot, or Go).
- Show the file structure as `.claude/standards/temporal-artifacts.md` says ("How a plan shows the file structure"): a short tree from `projects/<slug>/`, no right-hand comments, plus a `File | What it holds` table.
- Define worker topology, task queues, activity dependency injection, and test seams.
- Follow the Stage 3 rows of `.claude/standards/security-preflight-temporal.md` (configuration, TLS, payload codec, logging, dependency scanning), then run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` and fix what it prints.
- Planning interview first (`.claude/standards/plan-interview.md`, `--stage worker-plan`): ask, one at a time with recommendation and best practice, only what Stage 1 and the approved workflow specification do not already settle (usually few, never one already answered); run `plan_interview.py complete`; the plan carries `render` as **Decisions**. `engine.js new-version` refuses the plan until then.
- Write `projects/<slug>/docs/<slug>-worker-plan-v1.md`, register as `worker-plan`, and await user approval.

---

### Stage 4 — Workflow & Activity Implementation

Check gate:
```bash
node .claude/skills/orkest-core/scripts/generation-state/engine.js check-gate --project projects/<slug> --stage worker-implementation
node .claude/skills/orkest-core/scripts/generation-state/engine.js start --project projects/<slug> --stage worker-implementation
```
- Load `temporal-workflow`, `temporal-activity`, `temporal-worker`, `temporal-testing`, and `tdd`.
- Implement test-first:
  1. Write time-skipping unit tests.
  2. Implement strictly deterministic workflows.
  3. Implement resilient activities with error handling and retry logic.
  4. Implement worker process.
- Run tests and verify 100% pass rate.
- Security preflight: follow the Stage 4 rows of `.claude/standards/security-preflight-temporal.md`, run `python .claude/skills/camunda-security-review/scripts/security_preflight.py --project projects/<slug>` and fix every Critical and High finding before the stage is marked complete; say in the summary which **read** rows you checked by reading.
- If your agent has subagents, delegate the coding in this stage to the `brickwright` subagent, giving it the approved specification and plan. You keep every `engine.js` call, the summary and the decisions. Both subagents run without `CLAUDE.md` (`omitClaudeMd`), so every delegation request names the approved plan, the stage's standards and skills (resolve them from the manifest), the project folder and, when `BRD/<slug>/organization/` exists, `.claude/standards/organization-inputs.md`, and restates the rules they do not see: never write or read a secret or `.env` (environment variable names only), deploy or start nothing outside the local development environment, invent no requirement (an unknown goes back as a question), and never call `engine.js`. Model and effort are set when the session or stage starts and are not changed mid-stage (changing them breaks the prompt cache): `brickwright` runs on Sonnet at medium effort and `plumbline` on Haiku, as their files say.
- Mark complete:
  ```bash
  node .claude/skills/orkest-core/scripts/generation-state/engine.js complete --project projects/<slug> --stage worker-implementation --summary "Implemented workflows, activities, workers, and unit tests"
  ```

---

### Stage 5 & 6 — Database Persistence (Design & Implementation)

When `has.persistence=false`, skip both stages:
```bash
node .claude/skills/orkest-core/scripts/generation-state/engine.js skip --project projects/<slug> --stage db-design --reason "no-persistence"
node .claude/skills/orkest-core/scripts/generation-state/engine.js skip --project projects/<slug> --stage db-implementation --reason "no-persistence"
```
Otherwise:
- Stage 5: Planning interview first (`.claude/standards/plan-interview.md`, `--stage db-design`, only what Stage 1 and the worker plan do not already settle; `new-version` is refused until `plan_interview.py complete` succeeds). Design database tables, entities, and migration files. Register `projects/<slug>/docs/<slug>-db-design-v1.md` and await approval.
- Stage 6: Implement migration scripts, repository queries, and integration tests. Mark complete. If your agent has subagents, delegate the implementation to `brickwright`, as in Stage 4.

---

### Stage 7 — Frontend UI & Client Gateway

Organization Artifacts, when present: read `organization/frontend/` first and apply it as `.claude/standards/organization-inputs.md` says; rules still bind this stage.

Once the screens run, record and report their addresses as `.claude/standards/live-urls.md` says.

Check gate:
```bash
node .claude/skills/orkest-core/scripts/generation-state/engine.js check-gate --project projects/<slug> --stage frontend-ui
node .claude/skills/orkest-core/scripts/generation-state/engine.js start --project projects/<slug> --stage frontend-ui
```
- Load `new-react-app` (clone a UI template per its ui-quality.md), `vercel-react-best-practices`, and `tdd`.
- Build the React + Vite SPA:
  - Form to start workflows.
  - Live execution status timeline and query polling.
  - Interactive signal approval buttons.
  - Update dispatch forms.
- Build and pass its ui-quality.md checks.
- If your agent has subagents, delegate building the frontend to `brickwright`, as in Stage 4.
- Mark complete.

---

### Stage 7b — Security Review

Stage 7b is the state stage `security` (Stage 8 and 9 keep their numbers). It runs after the code phase of Stage 8 (8a) has passed and before the tests are run (8b): the security gate refuses while `<slug>-graph-check-report.jsonl` is missing or records an error. Follow `.claude/skills/camunda-security-review/references/orkest-pipeline.md` (**read it when you reach Stage 7b**): `engine.js start --stage security`, run `python .claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug>`, triage every finding into `projects/<slug>/security/triage.json`, fix confirmed Critical and High findings through `brickwright`, run the gate until it exits 0, then `engine.js complete --stage security`. No login is reviewed (owner decision, shown as an accepted risk). Temporal coverage is partial (workers in TypeScript, Python and Go are checked by pattern search only) and the report says so.

---

### Stage 8 — Cross-Layer Validation & Quality Gates

Stage 8 runs in two phases around Stage 7b, and the order is real: **8a, the code phase** (`graph_check.py --phase code`, the quality gate, lint, compile and build; no test is run yet) writes the Code row; **Stage 7b, the security review**, starts only once 8a passes (its gate refuses otherwise); **8b, the tests phase** runs the tests and then `graph_check.py --phase tests`, and a complete `graph_check.py` run (no `--phase`) is the final result. Stage 9 is blocked until it exits 0. Studio shows Code, Security, Tests, Live run in that order.

Run all automated quality gates:
1. **Traceability Validator**, code phase (8a, before the security review):
   ```bash
   python .claude/skills/temporal-e2e-pipeline/scripts/graph_check.py \
     --req-graph projects/<slug>/requirements/<slug>-req-graph.json \
     --bindings projects/<slug>/requirements/<slug>-design-bindings.json \
     --project projects/<slug> \
     --phase code
   ```
   Must exit 0. It runs every direction except the execution of the tests (check [8] only checks that every step, activity, interaction and timer is covered by a declared scenario). Then run Stage 7b.
   Check [9] validates the governance report written in Stage 2 when `has.aiAgentSubprocess` is true; do not re-run the governance skill here.
2. **Determinism & Timeout Quality Gate** (8a):
   ```bash
   python .claude/skills/temporal-e2e-pipeline/scripts/temporal_quality_gate.py --project projects/<slug>
   ```
   Must exit 0 (zero determinism violations, all activities have timeouts).
3. **Replay & Test Suite Execution** (8b, only after Stage 7b has passed):
   Run full test suite (unit tests, mock tests, replay tests). If your agent has subagents, delegate these runs to the `plumbline` subagent, naming the exact commands; you run the gates above yourself and judge every result.
4. **Traceability Validator**, tests phase (8b): `python .claude/skills/temporal-e2e-pipeline/scripts/graph_check.py --req-graph ... --bindings ... --project projects/<slug> --phase tests` must exit 0 (check [8], test execution: every declared scenario has an executed, passing result). Then run `graph_check.py` once without `--phase` as the final result.

---

### Stage 9 — Runtime Verification

- Load `temporal-cli` and `temporal-workflow-mgmt`.
- Ensure Temporal local development cluster is running:
  ```bash
  temporal server start-dev
  ```
  Web UI accessible at `http://localhost:8233`, gRPC at `localhost:7233`.
- Start the generated application worker.
- Execute a representative test workflow run using `temporal workflow start`, and once through the frontend.
- Inspect execution status and history in Web UI and via `temporal workflow show`.
- Report live verification results and URLs. Record and report the application's addresses and the backend's address and start steps (the `backend` object), and leave servers running when a live run was asked for, as `.claude/standards/live-urls.md` says.
