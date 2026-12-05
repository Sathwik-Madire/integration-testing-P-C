---
name: pega-ui-foundation
description: Entry point for migrating the user-facing parts of a Pega application (questionnaires/forms, correspondence/e-mails, reports/charts, role-based portals) to React + SurveyJS on Camunda 7 or Camunda 8. Use when given a Pega RAP/export zip, a folder with *_rules.jar, or XML already extracted by pega_zip_parser.py, and asked to convert, inventory or report on any of those four features. One command runs extraction and all four converters and writes MIGRATION_REPORT.md. It flags anything it cannot map with certainty (exit codes 0/1/2/3, --allow-review) instead of guessing.
license: Proprietary
compatibility: Python 3.9+ (standard library only). Node 18+ optional (React fidelity test, workers). Generates for Camunda 7.x and Camunda 8.6+ (choose with --camunda 7|8|both; see "Choose the Camunda version FIRST").
metadata:
  version: "1.0.0"
  feature-skills: "pega-questionnaire-to-surveyjs, pega-correspondence-to-react-email, pega-reports-to-react-charts, pega-portals-to-react"
---

# Pega UI migration - foundation

Scripts do the work; you run them, read their JSON output, and report. Do not re-implement a decoder,
parser or converter by hand, and do not hand-type generated JSON.

## Design principle and exit codes (mandatory - read before running or editing)
If something cannot be mapped with certainty the converter **stops or flags it**; it never guesses silently and never
invents business logic, API contracts, configuration or dependencies. Every flag names the **rule**, the **field/method**
and the **exact reason** (`issues.json`, `REVIEW_REQUIRED.md`, `MIGRATION_REPORT.md`).

| Exit | Meaning | Converted files |
|---|---|---|
| 0 | converted; nothing to review | written |
| 1 | conversion error, unsupported rule type, unrecognised Pega structure | not written unless `--allow-review` |
| 2 | human review required | not written unless `--allow-review` |
| 3 | nothing to convert (empty/placeholder rules, or none of this feature) | none |

`--allow-review` writes the files for inspection but never changes the exit code (a reviewed run is still 1 or 2).
Severity -> exit: `error` 1, `defect`/`warning` 2, `info` none. Never treat exit 2 as success: report each flag to the user.
Full catalogue of every flag and how to resolve it: `pega-ui-foundation/references/review-flags.md`.

The pipeline adds an extraction gate: records/files that could not be decoded stop the run with exit 1 before any converter runs
(`--allow-review` continues on what did decode); the overall code is the worst step (1 > 2 > 0 > 3). Flags are listed in `MIGRATION_REPORT.md`.
When you implement or extend a converter: flag with `issues.add(severity, kind, reason, rule, where=...)`, write into the staging directory,
finish with `PX.finalize(...)`, never emit a plausible default, and add the new kind to `references/review-flags.md` (a test enforces it).

## Choose the Camunda version FIRST (7 or 8) - never guess
1. Ask the user: "Camunda 7 (`camunda:` namespace, `/engine-rest`) or Camunda 8 (`zeebe:` namespace, `/v2`)? Which minor version?"
   If unsure, look at their BPMN: `xmlns:camunda=` means 7, `xmlns:zeebe=` means 8. If there is none, use `both` and say so.
2. Run with `--camunda 7`, `--camunda 8` (or `both`). The React output is identical; the BPMN, workers, REST calls and identity differ.
3. Never mix vocabularies in one file: no `zeebe:` in Camunda 7 files; no `camunda:`, JUEL `${}` or `formKey` in Camunda 8 files.
4. Conditions: Camunda 7 = JUEL `${A == 'x'}`; Camunda 8 = FEEL `=A = "x"`. Translate with `pegaxml.translate()` - it returns both.
5. Quick map (full table and pitfalls: `references/camunda-7-vs-8.md`):

| Concern | Camunda 7 | Camunda 8 |
|---|---|---|
| Form on user task | `camunda:formKey` | `zeebe:formDefinition externalReference` (+ `<zeebe:userTask/>`) |
| Queue / creator | `camunda:candidateGroups` / `camunda:assignee` | `zeebe:assignmentDefinition` |
| Worker task | `camunda:type="external"` + topic | `zeebe:taskDefinition type` |
| Task API | `/engine-rest/task`, typed variables | `/v2/user-tasks/search`, plain JSON |
| Identity | groups + authorizations | roles + groups + authorizations (8.8+) |
| Reports data | History REST | v2 search APIs |

6. Each converter also writes `<feature>/CAMUNDA_NOTES.md` for the chosen version; read it before editing generated files.
7. Version limits (state them to the user): `zeebe:userTask` needs 8.5+, the identity API needs 8.8+; nothing was run against a live engine.

## 1. Run everything (default)

```bash
python scripts/run_ui_migration.py <RAP.zip | jar folder | xml folder> <out> --camunda both \
       [--node-modules <dir>]     # optional: proves React e-mail output == Pega template
```
`--camunda 7`, `8` or `both` chooses which BPMN snippets / identity seeds are written (React code serves both).
Works on any Pega export: jars are found by content (any name, nested zips, split exports); a record or rule that
cannot be read is quarantined/reported and the run continues - check "problems" in MIGRATION_REPORT.md.
Exit codes: see "Design principle and exit codes" (0 clean, 1 error, 2 review required, 3 nothing to convert). On 1 or 2 report every flag; do not call the migration done.

Output: `<out>/MIGRATION_REPORT.md` (read this first), `run_summary.json`, `_xml/` (extracted XML) and one folder per feature:
`questionnaires/`, `correspondence/`, `reports/`, `portals/` - each with its own `issues.json`.

## 2. Then use the feature skill for follow-up work

| Feature | Skill | Main output |
|---|---|---|
| Forms, question pages, flow-action screens | `pega-questionnaire-to-surveyjs` | `questionnaires/surveys/*.json` (SurveyJS) |
| Correspondence (e-mail/SMS templates) | `pega-correspondence-to-react-email` | `correspondence/emails/*.jsx` |
| Report definitions, insights, charts | `pega-reports-to-react-charts` | `reports/specs/*.json`, `reports.sql.json` |
| Portals, personas, access groups | `pega-portals-to-react` | `portals/portalConfig.json`, `identity/` |

## 3. Reporting results to the user

Summarise from `MIGRATION_REPORT.md`, keeping its severities:
- **error** - not converted (e.g. unmapped control). List each one.
- **defect** - a bug in the *Pega* app (e.g. mail guarded by the wrong condition). The business must decide; never copy it silently.
- **warning** - converted with an assumption to confirm.
- **info** - for the record.

## Rules that always apply
- Forms are **SurveyJS** rendered in React. Never Camunda Forms / form-js / `formId`.
- Mail, report and portal UIs are **React**. Mail bodies are converted from the stored template, never retyped.
- Never copy secrets: Pega passwords (`{pr}`, `{br}`, bcrypt hashes) are excluded by the scripts; configure via env/secret store.
- Personal data (operator e-mail ids) is only emitted with `--include-users`; mention consent.

## Single steps (re-runs, debugging)
- Extract only: `python -I .claude/skills/orkest-core/scripts/pega_zip_parser.py extract <rap_folder> <xml_out>` -> also writes `extraction_audit.json`.
- Prove nothing was dropped: `python scripts/audit_coverage.py <xml_out> <out>` -> `coverage_audit.json` + `COVERAGE.md`. Lists every source rule of the four features (correspondence, PegaQ questions, reports/insights, portals/access groups) as converted, flagged or UNACCOUNTED (silently dropped -> exit 2). Works on any export; nothing is app-specific.
- Inspect a folder: `python scripts/pegaxml.py <xml_out>` (application, rulesets, rule counts per class).
- Translate one Pega condition: `python scripts/pegaxml.py x --expr ".Age > 17 AND .Country = \"IN\""` -> JS, SurveyJS, FEEL (C8), JUEL (C7).
- Each converter: `python ../<feature-skill>/scripts/convert_*.py <xml_out> <out> --camunda both`.

## References (load only when needed)
- `references/extraction-accuracy.md` - what the extractor proves, what it fixed, what is not in a RAP at all.
- `references/camunda-7-vs-8.md` - every place the generated code differs between Camunda 7 and 8.
- `references/pega-xml-cheatsheet.md` - XML layout, versions, scoping, expression syntax.
