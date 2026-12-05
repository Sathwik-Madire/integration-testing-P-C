---
name: pega-to-camunda-integration-migration
description: Decodes a Pega RAP / product-rule export (.zip with *_rules.jar) into the settings of its job schedulers, queue processors, SLAs, connectors, services, listeners, access groups and roles, then plans how each maps to Camunda 8 (or Camunda 7). Use when the user has a Pega application archive or rule list and asks what can be extracted, what integrations exist, how to migrate Pega integrations to Camunda, or wants a migration plan, inventory or gap report, even if they do not name every rule type. Entry point that routes to the four domain skills.
compatibility: Python 3.9+ (standard library only). No network needed. Decoder verified on a Pega 8.24 export (4,177 records); re-verify on other versions.
metadata:
  version: "0.1.0"
  target: "Camunda 8.8 primary, Camunda 7.21 secondary"
license: Proprietary
---

# Pega to Camunda: integration migration (entry point)

Scope: job schedulers, queue processors, SLAs, connectors (outbound), services and
listeners (inbound), access groups and access roles. Not in scope: flows, UI,
decision rules (use `anthropic-skills:c7-to-c8-migration-validator` or Camunda's tooling for BPMN/DMN).

## Input and output contract

| | |
|---|---|
| **Input** | A Pega RAP archive (`<app>_<ver>_<ts>_GMT.zip`, containing `*_rules.jar` and `*_schema.jar`), or an extracted folder. Optionally a *details file* with settings read from Pega (see `assets/rule-details.template.json`). |
| **Output** | `inventory.json` (what exists), `migration-plan.json` + `MIGRATION_PLAN.md` (target per item, confidence, status), `details-needed.json` (the settings still to collect), then per-domain artifacts from the four skills (BPMN fragments, cron/ISO timers, authorization drafts). |
| **Target** | `c8` (default) or `c7`. Ask which if the user's stack is unknown; default to `c8`. |

Full field-level contract: read `references/input-output-contract.md` when producing or validating files.

## Scripts

The Pega-archive readers are bundled in this skill's `scripts/` folder:
`scripts/parser_integration.py` (main tool), `scripts/extract_pega_rap.py` (decoder and full XML export), and
`scripts/extract_rap_inventory.py` (index). Do not rewrite the decoder.

## What the two layers give you

1. **Index** (`META-INF/contents.txt`): every rule's class, name, ruleset, timestamp. `scripts/extract_rap_inventory.py` reads it.
2. **Rule bodies** (`instances_*.bin`): binary records holding the real settings (schedule times, URLs, hosts, roles).
   `scripts/parser_integration.py` decodes them with the strictly-verified decoder `scripts/extract_pega_rap.py`:
   every record is decoded into its exact page/list tree and cross-checked against `contents.txt`. The format is undocumented;
   `references/rap-binary-format.md` lists what is verified, inferred and unknown. Read it before trusting a field on a new
   Pega version, and always read `parse-report.json` first.

## Workflow

1. **Decode settings** (secrets are redacted; add `--mask-emails` before sharing outputs):
   `python -I scripts/parser_integration.py <RAP.zip> --out-dir parsed --strict`
   Check `parsed/parse-report.json`: `failed` must be 0 and `contents_check` must show `missing: 0, extra: 0`. Exit 4 (`--strict`) means some records failed; exit 5 means the decoded keys disagree with `contents.txt`. Both mean the layout differs from the known one: stop and tell the user.
   For a lossless XML export of **every** rule (decision tables, flows, UI rules, anything outside the integration set) run `python -I scripts/extract_pega_rap.py <folder holding the *_rules.jar and *_schema.jar> <out_dir>` (options `--only-decisions`, `--omit-null`, `--no-verify`). That XML is **not redacted**: it contains client secrets and credentials, so keep it private.
2. **Index and plan**:
   `python -I scripts/extract_rap_inventory.py <RAP.zip> --out inventory.json`
   `python scripts/plan_camunda_migration.py inventory.json --out-dir plan --target c8 --details parsed/details.json`
   Items with decoded settings become `ready`; the rest stay `needs-details`. Default scope is every ruleset of the application record; framework workbaskets are counted as out of scope.
3. **Report** from `plan/MIGRATION_PLAN.md` and `parsed/integration-extract.json`: counts per category, decoded settings, `unresolved` notes, and the low-confidence items first (JMS, MQ, SOAP service, file).
4. **Hand each category to its skill**, the one that matches the target (`...8` for Camunda 8.9, `...7` for Camunda 7.24; when the engine is not chosen yet, use the plain name that covers both), feeding it the parser's spec files in `parsed/specs/`:
   - schedulers: `pega-job-scheduler-to-camunda8` or `pega-job-scheduler-to-camunda7`, both engines `pega-job-scheduler-to-camunda` (`schedule_to_camunda.py --spec parsed/specs/schedulers.json`)
   - connectors: `pega-connector-to-camunda8` or `pega-connector-to-camunda7`, both engines `pega-connector-to-camunda` (`connector_to_bpmn.py parsed/specs/connectors.json`)
   - services: `pega-service-to-camunda8` or `pega-service-to-camunda7`, both engines `pega-service-to-camunda` (`service_to_bpmn.py parsed/specs/services.json`)
   - access: `pega-access-to-camunda8` or `pega-access-to-camunda7`, both engines `pega-access-to-camunda-authorizations` (`access_to_authorizations.py parsed/specs/access.json`)
   - queue processors: `pega-queue-processor-to-camunda-c8-9` or `pega-queue-processor-to-camunda-c7-24`
   - activity steps: `pega-activity-to-code` (Camunda 8.9) or `pega-activity-to-code-c7-24`
5. **Verify**: every plan item gets a disposition (converted, replaced, dropped with reason, or open question). Specs contain only what was decoded. Some values are inferred and labelled so (REST methods, an access group's roles when its array is stored inconsistently); auth profile types and weekly/monthly schedules are not decoded and are flagged. Confirm those on the Pega rule form.

## Gotchas

- A rule key looks like `RULE-ASYNC-JOBSCHEDULER DAILYEMAILREMINDER #20261117T071702.924 GMT`; data instances have no `#timestamp`.
- Names like `ACME-DEMOAPP-WORK-ORDER APPROVE!EMAIL` are `<class> <rule>`; the `!EMAIL` suffix is the correspondence type.
- Pega "Service Package" is not a runtime object in Camunda; its auth and access group become webhook auth plus an API client's authorizations.
- No out-of-the-box Camunda connector was found for JMS, IBM MQ or file/SFTP, and none for inbound SOAP. Do not claim one exists; use the alternatives listed in the domain skills.
- The details in `assets/mapping.json` reflect research current at authoring time (Camunda 8.8-era docs). Re-verify connector availability against the user's exact version.
- Secrets are redacted by the parser, but outputs still contain hostnames, mailbox addresses, operator ids and customer rule names. Use `--mask-emails` and review before sharing.
- A disabled rule is still decoded: the Job Scheduler in the reference export had `enabled: false`. Report enabled/blocked flags and do not migrate disabled jobs without asking.

## Files

- `scripts/parser_integration.py`, `scripts/extract_pega_rap.py` (decoder and full XML exporter; the parser imports it, so keep the two together), `scripts/activity_steps.py`, `scripts/extract_rap_inventory.py`.
- `scripts/plan_camunda_migration.py`: builds the plan (`--help` documents flags and exit codes). `scripts/locate_tools.py`: legacy locator.
- `assets/mapping.json`: the Pega-class to Camunda mapping table (edit to add rules; longest prefix wins).
- `assets/rule-details.template.json`: details-file shape.
- `references/input-output-contract.md`, `references/rap-binary-format.md` (decoder findings), `references/rap-format-and-limits.md`, `references/sources.md`.
