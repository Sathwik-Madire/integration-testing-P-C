---
name: pega-integration-migration-camunda7
license: Proprietary
description: Decodes a Pega RAP export (.zip with *_rules.jar) into schedulers, queues, SLAs, connectors, services, listeners, access groups and roles, and plans migration to Camunda 7.24. Use for Pega integration inventory/planning on Camunda 7 (never Camunda 8).
compatibility: Python 3.9+ (standard library only). No network needed.
metadata:
  version: "0.2.0"
  target: "Camunda 7.24"
---

# Pega to Camunda 7.24: integration migration (entry point)

Scope: job schedulers, queue processors, SLAs, outbound connectors, inbound services/listeners, access groups and roles for **Camunda 7.24**. For BPMN/DMN use `pega-camunda7-e2e-pipeline` and the Camunda 7 Pega DMN skills; for UI use `pega-ui-foundation`.

## Input and output contract

| | |
|---|---|
| **Input** | A Pega RAP archive (`<app>_<ver>_<ts>_GMT.zip` with `*_rules.jar`), or an extracted folder; optionally `details.json` (`assets/rule-details.template.json`). |
| **Output** | `inventory.json`, `migration-plan.json` + `MIGRATION_PLAN.md`, `details-needed.json`, then per-domain Camunda 7 artifacts (`*-camunda7` skills). |

Full schema contract: read `references/input-output-contract.md` before producing or validating outputs.

## Find the tool

`python .claude/skills/pega-integration-migration-camunda7/scripts/locate_tools.py --rap <RAP.zip> --out-dir parsed` locates `pega_zip_parser.py` in `orkest-core`, `extract_rap_inventory.py`, and Camunda 7 mappers (`pega-connector-to-camunda7`). Reference: `.claude/skills/orkest-core/scripts/README.md`.

## Workflow

1. **Decode settings** (secrets redacted; add `--mask-emails` before sharing):
   `python -I .claude/skills/orkest-core/scripts/pega_zip_parser.py parse <RAP.zip> --out-dir parsed --strict`
   Verify `parsed/parse-report.json` (`failed: 0`, `contents_check.missing: 0, extra: 0`). Read `references/rap-binary-format.md` before trusting new Pega release layouts.
2. **Index and plan (Camunda 7.24):**
   `python -I .claude/skills/pega-integration-migration-camunda7/scripts/extract_rap_inventory.py <RAP.zip> --out inventory.json`
   `python .claude/skills/pega-integration-migration-camunda7/scripts/plan_camunda_migration.py inventory.json --out-dir plan --details parsed/details.json`
3. **Report** counts, decoded settings, `unresolved` notes, and items requiring External Task workers vs Camunda Connect.
4. **Hand each category to its Camunda 7 skill:**
   - schedulers & queues: `pega-job-scheduler-to-camunda7` (`schedule_to_camunda.py`)
   - connectors & mail: `pega-connector-to-camunda7` (`c7_map_connectors.py`, `connector_to_bpmn.py`)
   - services & listeners: `pega-service-to-camunda7` (`service_to_bpmn.py`)
   - access & security: `pega-access-to-camunda7` (`access_to_authorizations.py`)
5. **Verify:** confirm inferred REST methods, access-group roles, auth profile types, and weekly/monthly schedules on the Pega rule forms.

## Gotchas

- Camunda 7.24 uses Quartz cron (`?`), External Tasks or Camunda Connect (`http-connector`, `soap-http-connector`, `mail-send`).
- Never migrate `enabled: false` or `Blocked` listeners/schedulers without owner confirmation.
- Parser outputs may still contain hostnames, email addresses, and operator ids; use `--mask-emails` before sharing.

## Files

- `.claude/skills/pega-integration-migration-camunda7/scripts/locate_tools.py`, `extract_rap_inventory.py`, `plan_camunda_migration.py`.
- `assets/mapping.json`, `assets/rule-details.template.json`.
- `references/input-output-contract.md`, `references/rap-binary-format.md`, `references/rap-format-and-limits.md`, `references/sources.md`.
