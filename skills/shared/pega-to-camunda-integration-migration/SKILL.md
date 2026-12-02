---
name: pega-to-camunda-integration-migration
description: Decodes a Pega RAP / product-rule export (.zip with *_rules.jar) into the settings of its job schedulers, queue processors, SLAs, connectors, services, listeners, access groups and roles, then plans how each maps to Camunda 8 (or Camunda 7). Use when the user has a Pega application archive or rule list and asks what can be extracted, what integrations exist, how to migrate Pega integrations to Camunda, or wants a migration plan, inventory or gap report, even if they do not name every rule type. Entry point that routes to the four domain skills.
compatibility: Python 3.9+ (standard library only). No network needed. Decoder verified on a Pega 8.24 export (4,177 records); re-verify on other versions.
metadata:
  version: "0.1.0"
  target: "Camunda 8.8 primary, Camunda 7.21 secondary"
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

## Find the tool

The Pega-archive readers live in the package-level `tools/` folder (outside `skills/`), so every skill shares one copy:
`tools/parser_integration.py` (main tool), `tools/extract_pega_rap.py` (decoder and full XML export) and
`tools/extract_rap_inventory.py` (index). Locate them first and use the printed paths as `$TOOLS`:

`python scripts/locate_tools.py --rap <RAP.zip> --out-dir parsed`

It prints `tools_dir`, `parser` and a ready-to-run `command` (searches `<package>/tools`, `PEGA_CAMUNDA_TOOLS`,
`~/.claude/tools/pega-to-camunda`, `./tools`). If it exits 1, ask the user to copy `tools/` next to `skills/` or set
`PEGA_CAMUNDA_TOOLS`; do not rewrite the decoder. Tool reference: `tools/README.md`.

## What the two layers give you

1. **Index** (`META-INF/contents.txt`): every rule's class, name, ruleset, timestamp. `$TOOLS/extract_rap_inventory.py` reads it.
2. **Rule bodies** (`instances_*.bin`): binary records holding the real settings (schedule times, URLs, hosts, roles).
   `$TOOLS/parser_integration.py` decodes them with the strictly-verified decoder `extract_pega_rap.py` (same folder):
   every record is decoded into its exact page/list tree and cross-checked against `contents.txt`. The format is undocumented;
   `references/rap-binary-format.md` lists what is verified, inferred and unknown. Read it before trusting a field on a new
   Pega version, and always read `parse-report.json` first.

## Workflow

1. **Decode settings** (secrets are redacted; add `--mask-emails` before sharing outputs):
   `python -I $TOOLS/parser_integration.py <RAP.zip> --out-dir parsed --strict`
   Check `parsed/parse-report.json`: `failed` must be 0 and `contents_check` must show `missing: 0, extra: 0`. Exit 4 (`--strict`) means some records failed; exit 5 means the decoded keys disagree with `contents.txt`. Both mean the layout differs from the known one: stop and tell the user.
   For a lossless XML export of **every** rule (decision tables, flows, UI rules, anything outside the integration set) run `python -I $TOOLS/extract_pega_rap.py <folder holding the *_rules.jar and *_schema.jar> <out_dir>` (options `--only-decisions`, `--omit-null`, `--no-verify`). That XML is **not redacted**: it contains client secrets and credentials, so keep it private.
2. **Index and plan**:
   `python -I $TOOLS/extract_rap_inventory.py <RAP.zip> --out inventory.json`
   `python scripts/plan_camunda_migration.py inventory.json --out-dir plan --target c8 --details parsed/details.json`
   Items with decoded settings become `ready`; the rest stay `needs-details`. Default scope is every ruleset of the application record; framework workbaskets are counted as out of scope.
3. **Report** from `plan/MIGRATION_PLAN.md` and `parsed/integration-extract.json`: counts per category, decoded settings, `unresolved` notes, and the low-confidence items first (JMS, MQ, SOAP service, file).
4. **Hand each category to its skill** (the `-c8` skills live in `skills/c8_9/`, the `-c7` skills in `skills/c7_24/`; use the one matching the target), feeding it the parser's spec files in `parsed/specs/`:
   - schedulers: `pega-job-scheduler-to-camunda-c8-9` or `-c7` (`schedule_to_camunda.py --spec parsed/specs/schedulers.json`)
   - connectors: `pega-connector-to-camunda-c8-9` or `-c7` (`connector_to_bpmn.py parsed/specs/connectors.json`)
   - services: `pega-service-to-camunda-c8-9` or `-c7` (`service_to_bpmn.py parsed/specs/services.json`)
   - access: `pega-access-to-camunda-authorizations-c8-9` or `-c7` (`access_to_authorizations.py parsed/specs/access.json`)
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

- `tools/` (package level, found with `scripts/locate_tools.py`): `parser_integration.py`, `extract_pega_rap.py` (decoder and full XML exporter, written by a colleague and included unmodified; the parser imports it, so keep the two together), `extract_rap_inventory.py`, `README.md`.
- `scripts/locate_tools.py`: finds the tools folder; `scripts/plan_camunda_migration.py`: builds the plan. `--help` documents flags and exit codes.
- `assets/mapping.json`: the Pega-class to Camunda mapping table (edit to add rules; longest prefix wins).
- `assets/rule-details.template.json`: details-file shape.
- `references/input-output-contract.md`, `references/rap-binary-format.md` (decoder findings), `references/rap-format-and-limits.md`, `references/sources.md`.
