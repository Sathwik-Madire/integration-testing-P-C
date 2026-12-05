---
name: c7-intake
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema (.claude/skills/migrate-pipeline/scripts/requirements.txt). Reads files only.
description: Asks the up-front questions of a Camunda 7 to 8 migration (target, scope, code, tests, data, deployment) in short batches, skipping what the C7 folder answers. Use when /migrate-c7-to-c8 starts (Stage 0) or choices change. Not for running migration steps (use migrate-pipeline).
argument-hint: "<path to C7 project> [slug]"
---

# C7 intake (up-front Q&A)

Goal: one short, grouped interview; every answer recorded once in `projects/<slug>/migration/<slug>-intake.json` and reused by later stages. Nothing is asked that the folder already shows. No credential is ever asked for in chat or stored in the intake file.

Inputs: the C7 path. Outputs: `migration/<slug>-intake.json` (`discovered` + `answers`).
Tool: `python .claude/skills/c7-intake/scripts/intake.py {discover,questions,record,show}`.

## Steps
1. Discover (read-only): `python .claude/skills/c7-intake/scripts/intake.py discover --source <path> [--project projects/<slug>]` -> JSON with build tool, model/Java/test counts, the masked JDBC URL and vendor, C7 history level, data files, tenancy hint. Done when it prints JSON. Run it again with `--project` once the slug exists (after `c7_inventory.py`).
2. Ask: `python .claude/skills/c7-intake/scripts/intake.py questions --project projects/<slug>` -> groups 1 to 5; each has `ask` (questions to put to the user) and `skippedBecauseDiscovered` (say in one line what was found instead of asking).
   - Use your question tool, one group per prompt, at most 4 questions per prompt; options exactly as listed; "Other" stays available.
   - Group order: 1 scope and target, 2 code and tests, 3 data migration, 4 deployment, 5 safety and ownership. Skip a group with nothing to ask.
   - Never infer a choice from `--auto`, from silence or from a default (tests run, data migration, deployment are explicit choices).
3. Record each answer: `python .claude/skills/c7-intake/scripts/intake.py record --project projects/<slug> --set key=value ...`. The tool refuses keys or values that look like credentials.
4. Data branch (group 3):

| Situation | Do |
|---|---|
| DB configuration or dump found | say so (masked URL, vendor) and offer it as the source |
| Nothing found and the user wants data migrated | say: "No C7 data found to migrate"; ask for the location (JDBC target, dump, export folder or engine REST URL); credentials go to the secrets file only |
| User says no or "plan only" | record it; the outcome report states it |

5. Deployment branch (group 4): `deployAfter=yes` means the `c8-deploy` skill runs at the end; the cluster address and credentials are collected there, from environment or a local-only file.
6. Repeat step 2 after any change to target, scope or data answers: answered questions disappear, invalidated ones return.

## Decisions for the user
Target version, SaaS vs Self-Managed, whether data is migrated, whether history must stay queryable, in-flight volume, tenants, who approves data migration and deployment.

## References
Best practices for the data questions: `.claude/skills/c7-data-migration/references/best-practices.md`.

## Done when
- `intake.py show --project projects/<slug>` lists an answer or a discovered value for target, platform, scope, data and deployment.
- No question was asked whose answer was in `discovered`.
- The intake file contains no password, token or secret (the tool enforces key names; check values by eye).
