---
name: c7-outcome-report
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema (.claude/skills/migrate-pipeline/scripts/requirements.txt). Reads the files the pipeline already wrote.
description: Writes MIGRATION_OUTCOME_REPORT.md, the final human-review report of a Camunda 7 to 8 migration: confidence, converted vs not converted, review checklist, actions. Use when /migrate-c7-to-c8 reaches Finish or the user asks what was migrated. Not for running gates (use migrate-pipeline).
argument-hint: "<slug>"
---

# C7 outcome report

Goal: a deterministic story a developer can act on: what the agent converted, what it did not, what a person must review and why. Never overstate: automation coverage is not correctness.

The report is generated from files, not written by you. `MIGRATION_REPORT.md` is not replaced or edited by this skill.

## Steps
1. Refresh the inputs you can: `python .claude/skills/c7-outcome-report/scripts/change_summary.py --project projects/<slug>`, `python .claude/skills/c7-test-to-cpt/scripts/cpt_safeguards.py --project projects/<slug> status`, `python .claude/skills/c7-data-migration/scripts/data_migrate.py --project projects/<slug> result` (only when data migration was prepared), `python .claude/skills/c8-deploy/scripts/deploy_preflight.py --project projects/<slug>`. Done when each exits 0 or you note why it was skipped.
2. Generate: `python .claude/skills/c7-outcome-report/scripts/outcome_report.py --project projects/<slug> generate` -> prints verdict, confidence and counts; writes `projects/<slug>/MIGRATION_OUTCOME_REPORT.md` and `migration/<slug>-outcome-report.json`.
3. Check: `python .claude/skills/c7-outcome-report/scripts/outcome_report.py --project projects/<slug> check` -> `OK`. `STALE` means a pipeline file changed after generation: generate again.
4. Read it to the user in this order: verdict and confidence, section 4 (not converted), section 5 P1 rows, section 6 actions, data and deployment status. Do not soften a verdict; quote the file.
5. Add one line to `MIGRATION_REPORT.md` pointing to the outcome report (append only).

## What the sections mean
| Section | Source |
|---|---|
| 2 to 4 | `elementMappings`, `jobTypeBindings`, `classBindings`, `formBindings`, `decisionBindings` |
| 5 | findings (inventory and converter) grouped by category with the recorded verdicts and a fixed why/risk catalog |
| 7 | data-migration result, state, static prediction, intake answers |
| 8 | deployment result and the offline deploy preflight |
| 9 | the evidence gate, quality gate, parity and runtime files |

Confidence is `LOW` unless the evidence gate is READY; `MEDIUM-HIGH` also needs the official converter, a CPT run recorded twice with identical results, no open items and no stub workers.

## Rules
- Never edit the generated report by hand; fix the source file and regenerate.
- A missing input is shown as "not run" or "not computed", never filled in.
- A verdict `fixed` or `accepted-risk` is shown as a recorded decision, not as proof.

## Done when
- `outcome_report.py ... check` prints `OK`.
- The user was told the verdict, the P1 review rows and the first three recommended actions.
- Data migration and deployment each have a stated status (done, prepared, not requested, not deployed, no data found).
