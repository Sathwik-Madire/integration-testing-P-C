# Process management in a Camunda 7 to 8 migration (Stage 8, runtime verification)

Loaded only by `/migrate-c7-to-c8` Stage 8 (`.claude/skills/migrate-pipeline`, with `start`). Greenfield builds never use it.

Stage 8 shows that the converted solution runs on a live local cluster. The gate is `python .claude/skills/migrate-pipeline/scripts/runtime_smoke.py --project projects/<slug> [--rest <REST address from .claude/docs/env-c8run.md>] [--deploy]`: it deploys `projects/<slug>/resources/`, runs every `testScenarios[]` entry, and asserts the end events and zero incidents. Use this skill to prepare the cluster and to triage what the smoke run reports.

- Start a local cluster with `camunda-c8ctl` (`c8ctl cluster start <target minor>`, the built-in local profile of camunda-c8ctl) and run the migrated `app/` so its job workers are connected before the smoke run (`start`, migration mode).
- Deploy only `projects/<slug>/resources/` (`c8ctl deploy ./projects/<slug>/resources --profile=<profile>`). Never deploy the read-only `c7-source/` snapshot or the Camunda 7 input. Only the local cluster is used: the guard of this repository refuses other profiles.
- When a scenario fails, triage with the commands in `SKILL.md`, fix the root cause in the model (record a finding resolution) or in the worker, then rerun `runtime_smoke.py`. Never resolve incidents only to make the run green.
- A green smoke run shows that the scenarios you gave it completed. It does not show that the migration is correct.
