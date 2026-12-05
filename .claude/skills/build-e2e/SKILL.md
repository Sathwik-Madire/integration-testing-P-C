---
name: build-e2e
license: Proprietary
description: "Hands a BRD, BDA or PDA build request to /build-camunda-e2e so exactly one Camunda 8 pipeline runs. Use when asked to build, generate or resume a workflow application from requirements documents without naming the command. Not for running stages itself (use camunda-e2e-pipeline)."
argument-hint: "<requirements files...> --engine-version <id> [--resume <project-slug>] [--stage <n>] [--agentic ...]"
---

# Build E2E: entry point

This skill only hands off. It never runs a stage itself.

1. For `--resume <project-slug>`, check the project first: `node .claude/skills/orkest-core/scripts/generation-state/engine.js status --project projects/<project-slug> --json`. If `engine` is not `camunda`, stop and tell the person which pipeline owns the project (a migration project resumes with `/migrate-c7-to-c8`).
2. Read `.claude/commands/build-camunda-e2e.md` and follow it exactly, passing every argument unchanged (including `--engine-version` and any `--agentic*` argument). It loads the pipeline skill, the gates and the tools.

A request to convert a Camunda 7 project is not for this skill: use `/migrate-c7-to-c8`.
