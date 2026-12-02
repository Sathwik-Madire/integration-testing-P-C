---
name: pega-rap-reverse-engineer
description: Reverse engineer a Pega RAP export into an evidence-backed inventory of rule settings, runtime behavior, integrations, security, and operational configuration. Use when asked to inspect a Pega RAP or explain its jobschedulers, queue processors, services, connectors, access groups/roles, email, SLAs, or other integration details.
compatibility: Python 3.9+ (standard library only); uses the sibling pega-to-camunda-skills/tools package.
metadata:
  version: "1.0.0"
---

# Reverse engineer a Pega RAP

Treat the archive as evidence. Report what the decoded rules say, identify inferred values and missing rule types, and do not infer behavior from names alone. Do not generate migration artifacts unless requested.

## Workflow

1. Use `scripts/parser_integration.py`, `scripts/extract_pega_rap.py`, and `scripts/extract_rap_inventory.py` in this skill's `scripts/` folder. Use Python 3.9+ and the standard library; do not replace or modify the decoder.
2. Run the strict parser with email masking:

   ```powershell
   python -I scripts/parser_integration.py <RAP.zip> --out-dir <output>/parsed --strict --mask-emails
   python -I scripts/extract_rap_inventory.py <RAP.zip> --out <output>/inventory.json
   ```

3. Read `parsed/parse-report.json` first. Require zero failed records and zero `contents_check.missing`/`extra`. If either check fails, report the decoder limitation and do not present incomplete results as complete.
4. Read `parsed/integration-extract.json` and `inventory.json`. Preserve evidence keys and quote the relevant rule key for every finding. Use the full `properties` tree when a summary omits details.
5. Write a readable report and keep parser outputs alongside it. Cover the archive/application identity, rule counts and decode status, then all present categories: job schedulers, queue processors, SLAs, connectors, data pages/invocation sites, activities, services, service packages, listeners, email accounts/correspondence/notifications, access groups/roles, OAuth clients, operators, work groups, and workbaskets. Mark empty categories explicitly.
6. For each runtime or integration item, report its configured state and key settings: enabled/blocked, schedule and timezone, processing mode/retries/threads, endpoint/method/auth reference/timeout, service package/auth/access group, listener/account, SLA values, and invocation path when present. Never expose credential values; parser outputs redact secret-like properties. Keep hostnames and identifiers private and use `--mask-emails`.
7. List warnings, interpretation caveats, and follow-up checks. Clearly mark parser-inferred REST/service methods and inconsistent access-role arrays. Distinguish “not present in selected rules” from “not in the archive.” Do not claim an access role's object-level grants from its role name: the export may only contain role names/inheritance, not grant rules.

## Output

Use `<archive-stem>-reverse-engineering/` unless the user specifies another location. Include `REVERSE_ENGINEERING.md`, `inventory.json`, and `parsed/` outputs. Avoid `extract_pega_rap.py` XML output unless explicitly needed: it is lossless but **not redacted** and may contain credentials.

## Evidence and limitations

The RAP rule-body layout is undocumented. The bundled decoder has a known verification baseline; the parser's report is authoritative for the current archive. Some extracted fields may be inferred and are labelled. Do not fill gaps by guessing. For a requested complete rule dump, explain the unredacted XML risk before exporting it.
