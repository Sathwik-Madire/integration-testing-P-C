---
description: Build a Kogito (Apache KIE) BPMN application end to end from BRD/BDA/PDA/PRD documents through 9 approval-gated stages
argument-hint: "<requirements files...> [--runtime quarkus|spring-boot|auto] [--resume <project-slug>] [--stage <n>]"
allowed-tools: Read, Write, Edit, Glob, Grep, Agent, Bash(python .claude/skills/*), Bash(node .claude/skills/*), Bash(mvn *), Bash(./mvnw *), Bash(java -version), Bash(java -jar *), Bash(npm ci), Bash(npm ci *), Bash(npm install), Bash(npm install *), Bash(npm run *), Bash(npm test), Bash(npm test *), Bash(npm ls *), Bash(npx --no-install *), Bash(curl *http://localhost*), Bash(curl *http://127.0.0.1*), Bash(mkdir *)
---

# /build-kogito-e2e

Arguments: `$ARGUMENTS`

Run the Kogito end-to-end build pipeline defined in the pipeline skill below. Follow it exactly, stage by stage.

@.claude/skills/kogito-e2e-pipeline/SKILL.md

## How to interpret the arguments

- **Requirements files** (any `.pdf`, `.docx`, `.md`, `.txt`, image paths): pass them as `--sources` to `.claude/skills/kogito-e2e-pipeline/scripts/doc_to_graph.py` in Stage 1.
- **`--runtime quarkus|spring-boot|auto`**: the backend runtime, passed to `engine.js init --runtime` at bootstrap. With `quarkus` or `spring-boot` never ask and never second-guess it. With `auto` (or no `--runtime` on a new project) decide once by the rule in the pipeline skill, record the runtime and the reason in generation state, and tell the user. Never ask the runtime in chat. On `--resume`, read the runtime from state and ignore this argument.
- **`--resume <project-slug>`**: do not re-extract. Run `node .claude/skills/orkest-core/scripts/generation-state/engine.js status --project projects/<project-slug>` and continue from the first stage that is not `approved`, `complete`, or `skipped` (a `stale` stage must be regenerated first).
- **`--stage <n>`**: jump to stage `n` only if `engine.js check-gate` reports the gate open for it; otherwise report which upstream stage blocks it and stop.
- **No arguments**: ask the user for the requirements documents (or a project slug to resume). Do not invent requirements.

## Non-negotiable rules for this run

1. Before each stage, load only the skills and `.claude/standards/*.md` that stage's section of the `kogito-e2e-pipeline` skill names (there is no `kogito` block in `.claude/skill-manifest.json`), plus the conditional skills whose capability is true in `.claude/skills/kogito-e2e-pipeline/scripts/graph_query.py effective-capability-flags`. For skills with runtime references, load only the reference for the runtime recorded in generation state.
2. Every document stage (1, 2, 3, 5) ends with `engine.js new-version`, a summary to the user, and **a stop to wait for explicit approval**. Run `engine.js approve` only after the user approves that exact version. Silence, a question, or approval of an older version is not approval.
3. Every code stage (4, 6, 7 and 7b, the security review) starts with `engine.js start` and ends with `engine.js complete` only after its tests pass.
4. Stage 2 writes BPMN, DMN and DRL only under `projects/<slug>/backend/src/main/resources/`, and runs no `mvn`. Build the Kogito BPMN only through this command, so every model is gated and traceable to the graph.
5. Stage 8 passes only when `.claude/skills/kogito-e2e-pipeline/scripts/graph_check.py` and `.claude/skills/kogito-e2e-pipeline/scripts/kogito_quality_gate.py --project projects/<slug> --build` both exit 0 and the backend and frontend tests pass. It runs in two phases around Stage 7b: the code phase (`graph_check.py --phase code`, the quality gate, lint, compile) first, then the security review, then the tests and `graph_check.py --phase tests` (a complete run without `--phase` is the final result).
6. Stage 9 starts the Kogito application on its own, with no Docker, broker or external service, and only on the local machine. Never deploy to or start instances in any other environment unless the user asks.
7. A requirement for an AI agent is a blocking open question; never invent a model for it.
8. At every stop, print `engine.js status --project projects/<slug>` so the user can see where the pipeline stands.
7b. Stage 7b (state stage `security`) runs after the code phase of Stage 8 has passed and before the tests are run, and completes only when `python .claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug>` exits 0 after every finding is triaged; Stage 8 and 9 keep their numbers.
