---
description: Build a Temporal process application end to end from BRD/BDA/PDA documents through 9 approval-gated stages
argument-hint: "<requirements files...> [--agentic yes|no --agentic-provider <id> --agentic-model <model-id> --agentic-secret-name <ENV_NAME> [--agentic-base-url <url>]] [--resume <project-slug>] [--stage <n>]"
allowed-tools: Read, Write, Edit, Glob, Grep, Agent, Bash(python .claude/skills/*), Bash(node .claude/skills/*), Bash(temporal *), Bash(npm ci), Bash(npm ci *), Bash(npm install), Bash(npm install *), Bash(npm run *), Bash(npm test), Bash(npm test *), Bash(npm ls *), Bash(npx --no-install *), Bash(mkdir *)
---

# /build-temporal-e2e

Arguments: `$ARGUMENTS`

Run the Temporal end-to-end build pipeline defined in the pipeline skill below. Follow it exactly, stage by stage.

@.claude/skills/temporal-e2e-pipeline/SKILL.md

## How to interpret the arguments

- **Requirements files** (any `.pdf`, `.docx`, `.md`, `.txt`, image paths): pass them as `--sources` to `.claude/skills/temporal-e2e-pipeline/scripts/doc_to_graph.py` in Stage 1.
- **`--agentic yes|no`** with `--agentic-provider`, `--agentic-model`, `--agentic-secret-name` and, for an OpenAI-compatible provider, `--agentic-base-url`: whether the workflow uses an AI agent, as the person chose it before the run (never ask it in chat). Pass all of them to `engine.js init` at bootstrap; `engine.js` stores the provider, model and the NAME of the environment variable that holds the key. A key is never an argument and is never written anywhere.
- **`--resume <project-slug>`**: do not re-extract. Run `node .claude/skills/orkest-core/scripts/generation-state/engine.js status --project projects/<project-slug>` and continue from the first stage that is not `approved`, `complete`, or `skipped` (a `stale` stage must be regenerated first).
- **`--stage <n>`**: jump to stage `n` only if `engine.js check-gate` reports the gate open for it; otherwise report which upstream stage blocks it and stop.
- **No arguments**: ask the user for the requirements documents (or a project slug to resume). Do not invent requirements.

## Non-negotiable rules for this run

1. Before each stage, load only the skills and `.claude/standards/*.md` that stage's section of the `temporal-e2e-pipeline` skill names (there is no `temporal` block in `.claude/skill-manifest.json`), plus the conditional skills whose capability is true in `.claude/skills/temporal-e2e-pipeline/scripts/graph_query.py effective-capability-flags`.
2. Every document stage (1, 2, 3, 5) ends with `engine.js new-version`, a summary to the user, and **a stop to wait for explicit approval**. Run `engine.js approve` only after the user approves that exact version. Silence, a question, or approval of an older version is not approval.
3. Every code stage (4, 6, 7 and 7b, the security review) starts with `engine.js start` and ends with `engine.js complete` only after its tests pass.
4. Stage 8 passes only when `.claude/skills/temporal-e2e-pipeline/scripts/graph_check.py` and `.claude/skills/temporal-e2e-pipeline/scripts/temporal_quality_gate.py --project projects/<slug>` both exit 0 and replay tests pass. It runs in two phases around Stage 7b: the code phase (`graph_check.py --phase code`, the quality gate, lint, compile) first, then the security review, then the tests and `graph_check.py --phase tests` (a complete run without `--phase` is the final result).
5. Stage 9 runs against the local dev server only (`temporal server start-dev`). If `temporal` is not on the PATH, use the copy in the `bin/` folder at the repository root and do not search the machine for it. Never start or signal workflows in any other environment unless the user asks.
6. At every stop, print `engine.js status --project projects/<slug>` so the user can see where the pipeline stands.
7b. Stage 7b (state stage `security`) runs after the code phase of Stage 8 has passed and before the tests are run, and completes only when `python .claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug>` exits 0 after every finding is triaged; Stage 8 and 9 keep their numbers.
