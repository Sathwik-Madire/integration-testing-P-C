---
description: Build a Camunda 8 process application end to end from BRD/BDA/PDA documents through approval-gated stages
argument-hint: "<requirements files...> --engine-version <id from .claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json> [--agentic yes|no --agentic-provider <id> --agentic-model <model-id> --agentic-secret-name <ENV_NAME> [--agentic-base-url <url>] [--agentic-fallback <provider:model:SECRET_NAME[:base-url]>]...] [--resume <project-slug>] [--stage <n>]"
allowed-tools: Read, Write, Edit, Glob, Grep, Agent, Bash(python .claude/skills/*), Bash(node .claude/skills/*), Bash(c8ctl *), Bash(c8 *), Bash(mvn *), Bash(npm ci), Bash(npm ci *), Bash(npm install), Bash(npm install *), Bash(npm run *), Bash(npm test), Bash(npm test *), Bash(npm ls *), Bash(npx --no-install *), Bash(mkdir *)
---

# /build-camunda-e2e

Arguments: `$ARGUMENTS`

Run the Camunda 8 end-to-end build pipeline defined in the pipeline skill below. Follow it exactly, stage by stage. The stage order (8a, Stage 7b, 8b) is the Stage map of the skill.

@.claude/skills/camunda-e2e-pipeline/SKILL.md

## How to interpret the arguments

- **Requirements files** (`.pdf`, `.docx`, `.md`, `.txt`, image paths, or a folder): pass them as `--sources` to `.claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py` in Stage 1.
- **`--engine-version <id>`**: the Camunda 8 version the person chose, one of the ids in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`. It is required for a new project: `engine.js init` refuses without it, no default is assumed, and you never ask for it in chat. When the command was started by hand without it, ask the person once to choose an id, then continue. On `--resume`, read it from state and ignore this argument.
- **`--agentic yes|no`** with `--agentic-provider`, `--agentic-model`, `--agentic-secret-name`, `--agentic-base-url` (OpenAI-compatible providers) and any number of `--agentic-fallback provider:model:SECRET_NAME[:base-url]` (backup providers, in order): whether the process uses an AI agent, as the person chose it before the run (never ask it in chat). Pass all of them to `engine.js init`; it stores the provider, model and the NAME of the environment variable that holds the key, and refuses `yes` on a version without agent support. A key is never an argument and is never written anywhere.
- **`--resume <project-slug>`**: do not re-extract. Run `node .claude/skills/orkest-core/scripts/generation-state/engine.js status --project projects/<project-slug> --json` (`engine` must be `camunda`) and continue from the first stage that is not `approved`, `complete` or `skipped`; a `stale` stage is regenerated first.
- **`--stage <n>`**: jump to stage `n` only if `engine.js check-gate` reports its gate open; otherwise name the upstream stage that blocks it and stop.
- **No arguments**: ask for the requirements documents or a project slug to resume. Never invent requirements.

## Rules for this run

1. Before each stage, read `.claude/skill-manifest.json` and resolve `engines.camunda.stages.<stage>`: load only that stage's `required` skills, the conditional skills whose capability is true in `.claude/skills/camunda-e2e-pipeline/scripts/graph_query.py effective-capability-flags`, and the listed `.claude/standards/*.md`.
2. Document stages end with a stop for explicit approval of that exact version. Silence, a question or approval of an older version is not approval.
3. Code stages and the security review complete only after their tests or gate pass.
4. Stage 8 and the security review pass only on the exit codes of `.claude/skills/camunda-e2e-pipeline/scripts/graph_check.py`, `.claude/skills/camunda-bpmn/scripts/bpmn_quality_gate.py --project projects/<slug>` and `.claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug>`, plus passing backend, process and frontend tests.
5. Stage 9 runs against the local Camunda 8 Run cluster only, and only the install that matches the project's Camunda version. Use the location Studio or the user names; if only another version is installed, say which Camunda 8 Run version is missing in one plain sentence and do not run against another version. Do not search the machine for it. Never deploy to or start instances in any other environment unless asked.
6. At every stop, print `engine.js status --project projects/<slug>` so the person sees where the pipeline stands.
