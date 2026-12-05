---
description: Build a Camunda 7 process application end to end from BRD/BDA/PDA documents through approval-gated stages
argument-hint: "<requirements files...> --engine-version 7.24.0 [--resume <project-slug>] [--stage <n>]"
allowed-tools: Read, Write, Edit, Glob, Grep, Agent, Bash(python .claude/skills/*), Bash(node .claude/skills/*), Bash(mvn *), Bash(npm ci), Bash(npm ci *), Bash(npm install), Bash(npm install *), Bash(npm run *), Bash(npm test), Bash(npm test *), Bash(npm ls *), Bash(npx --no-install *), Bash(mkdir *)
---

# /build-camunda7-e2e

Arguments: `$ARGUMENTS`

Run the Camunda 7 end-to-end build pipeline defined in the pipeline skill below. Follow it exactly, stage by stage. The stage order (8a, Stage 7b, 8b) is the Stage map of the skill.

@.claude/skills/camunda7-e2e-pipeline/SKILL.md

## How to interpret the arguments

- **Requirements files** (`.pdf`, `.docx`, `.md`, `.txt`, image paths, or a folder): pass them as `--sources` to `.claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py` in Stage 1.
- **`--engine-version <id>`**: the Camunda 7 version the person chose (7.24.0). It is required for a new project: `engine.js init` refuses without it, no default is assumed, and you never ask for it in chat. When the command was started by hand without it, ask the person once, then continue. On `--resume`, read it from state and ignore this argument. There is no agentic option, connector or Hub for Camunda 7.
- **`--resume <project-slug>`**: do not re-extract. Run `node .claude/skills/orkest-core/scripts/generation-state/engine.js status --project projects/<project-slug> --json` (`engine` must be `camunda7`) and continue from the first stage that is not `approved`, `complete` or `skipped`; a `stale` stage is regenerated first.
- **`--stage <n>`**: jump to stage `n` only if `engine.js check-gate` reports its gate open; otherwise name the upstream stage that blocks it and stop.
- **No arguments**: ask for the requirements documents or a project slug to resume. Never invent requirements.

## Rules for this run

1. Before each stage, read `.claude/skill-manifest.json` and resolve `engines.camunda7.stages.<stage>`: load only that stage's `required` skills, the conditional skills whose capability is true in `.claude/skills/camunda-e2e-pipeline/scripts/graph_query.py effective-capability-flags`, and the listed `.claude/standards/*.md`.
2. Document stages end with a stop for explicit approval of that exact version. Silence, a question or approval of an older version is not approval.
3. Code stages and the security review complete only after their tests or gate pass.
4. Stage 8 and the security review pass only on the exit codes of the checks the Stage 8 reference names, `.claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug>` and passing backend, process and frontend tests.
5. Stage 9 runs against the project's own embedded engine (Cockpit and Tasklist of the app) or a local Camunda 7 Run a person installed; fetch and install nothing. Never deploy to or start instances in any other environment unless asked.
6. At every stop, print `engine.js status --project projects/<slug>` so the person sees where the pipeline stands.
