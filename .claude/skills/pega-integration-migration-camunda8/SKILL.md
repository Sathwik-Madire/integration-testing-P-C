---
name: pega-integration-migration-camunda8
license: Proprietary
description: Decodes a Pega RAP export (.zip with *_rules.jar) into schedulers, queues, SLAs, connectors, services, listeners, access groups and roles, and plans migration to Camunda 8. Use for Pega integration inventory/planning on Camunda 8 (never Camunda 7).
compatibility: Python 3.9+ (standard library only). No network needed.
metadata:
  version: "0.2.0"
  target: "Camunda 8.9 and 8.10"
---

# Pega to Camunda 8: integration migration (entry point)

Scope: job schedulers, queue processors, SLAs, outbound connectors, inbound services/listeners, access groups and roles for **Camunda 8**. For BPMN/DMN use `pega-camunda8-e2e-pipeline` and the Pega DMN skills; for UI use `pega-ui-foundation`.

## Input and output contract

| | |
|---|---|
| **Input** | A Pega RAP archive (`<app>_<ver>_<ts>_GMT.zip` with `*_rules.jar`), or an extracted folder; optionally `details.json` (`assets/rule-details.template.json`). |
| **Output** | `inventory.json`, `migration-plan.json` + `MIGRATION_PLAN.md`, `details-needed.json`, then per-domain Camunda 8 artifacts (`*-camunda8` skills). |

Full schema contract: read `references/input-output-contract.md` before producing or validating outputs.

## Find the tool

`python .claude/skills/pega-integration-migration-camunda8/scripts/locate_tools.py --rap <RAP.zip> --out-dir parsed` locates `pega_zip_parser.py` in `orkest-core`, `extract_rap_inventory.py`, and Camunda 8 mappers (`pega-connector-to-camunda8`). Reference: `.claude/skills/orkest-core/scripts/README.md`.

## Workflow

1. **Decode settings** (secrets redacted; add `--mask-emails` before sharing):
   `python -I .claude/skills/orkest-core/scripts/pega_zip_parser.py parse <RAP.zip> --out-dir parsed --strict`
   Verify `parsed/parse-report.json` (`failed: 0`, `contents_check.missing: 0, extra: 0`). For lossless XML export of all rules (unredacted—keep private): `python -I .claude/skills/orkest-core/scripts/pega_zip_parser.py extract <rap_folder> <out_dir>`. Read `references/rap-binary-format.md` before trusting new Pega release layouts.
2. **Index and plan (Camunda 8):**
   `python -I .claude/skills/pega-integration-migration-camunda8/scripts/extract_rap_inventory.py <RAP.zip> --out inventory.json`
   `python .claude/skills/pega-integration-migration-camunda8/scripts/plan_camunda_migration.py inventory.json --out-dir plan --details parsed/details.json`
3. **Report** counts, decoded settings, `unresolved` notes, and low-confidence gaps first (JMS, IBM MQ, SOAP service, file/SFTP).
4. **Hand each category to its Camunda 8 skill:**
   - schedulers & queues: `pega-job-scheduler-to-camunda8` (`jobsched_c8_map.py`, `queueproc_c8_map.py`, `schedule_to_camunda.py`)
   - connectors & notifications: `pega-connector-to-camunda8` (`map_connectors.py`, `notify_c8_map.py`, `connector_to_bpmn.py`)
   - services & listeners: `pega-service-to-camunda8` (`service_to_bpmn.py`)
   - access & security: `pega-access-to-camunda8` (`access_to_authorizations.py`)
5. **Verify:** confirm inferred REST methods, access-group roles, auth profile types, and weekly/monthly schedules on the Pega rule forms.

## Gotchas

- No out-of-the-box Camunda 8 connector exists for JMS, IBM MQ, SFTP/file, or inbound SOAP.
- Never assume an inactive rule is active: report `enabled: false` / `Blocked` flags and confirm before migrating.
- Parser outputs may still contain hostnames, email addresses, and operator ids; use `--mask-emails` before sharing.

## Files

- `.claude/skills/pega-integration-migration-camunda8/scripts/locate_tools.py`, `extract_rap_inventory.py`, `plan_camunda_migration.py`.
- `assets/mapping.json`, `assets/rule-details.template.json`.
- `references/input-output-contract.md`, `references/rap-binary-format.md`, `references/rap-format-and-limits.md`, `references/sources.md`.
