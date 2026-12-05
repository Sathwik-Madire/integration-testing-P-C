# Commands (PowerShell, run from this folder)

## 1. Set up

```powershell
uv sync
```

## 2. Extract everything from a Pega export (one run)

```powershell
uv run python extract_application.py `
    .\exported-zips\Payment-Exception.zip `
    --output .\output\Payment-Exception
```

Any exported project zip works the same way, for example:

```powershell
uv run python extract_application.py `
    ..\BankProc_010101_20260820T103201_GMT.zip `
    --output .\output\BankProc
```

The last line printed is the decode summary:

```
Decoded 5800 | partial 0 | not decoded 0 (of 5800 instances); 5800 XML files written
```

## 3. What it writes (under `--output`)

| Path | Contents |
|---|---|
| `xml\decode_report.md` | Open this first: decoded / partial / not decoded counts, per-class table, every record that needs attention with its reason, binary layout seen |
| `xml\decode_report.json` | The same report as data |
| `xml\manifest.csv` | One row per instance: file, status, reasons, class, key |
| `xml\other\<class>\`, `xml\decision_tables\`, `xml\decision_trees\` | Every record as an XML file |
| `xml\schema_xml\` | Schema jar XML, byte for byte |
| `parsed\parsed_results.json` | Parsed archives; `record_catalog` has `decode_status` and `decode_reasons` per record, `pr7d_format` the layout fingerprint |
| `analysis\analysis_results.json` | Inventory, detected Pega version and line, workflows |
| `analysis\case_design.md`, `.json` | Case types: stages, processes, steps, assignments, stage jumps, approvals, screens and fields, service levels, statuses, data model, and what the reader could not take |
| `graph\graph_results.json` | The application graph |
| `projects\<target>\` | Migrated projects: `camunda7`, `camunda8-8.9`, `camunda8-8.10`, `temporal`, `java`, `kogito`, each with `MIGRATION.md` |
| `projects\ui-preview.html` | The screens and the stage chevron, viewable in a browser |
| `conversions\summary.json` | Status of the three conversions; each has `conversions\<kind>.result.json` (files, counts, issues to review) |
| `conversions\integrations\` | Schedulers, connectors, services, access -> Camunda 8.9 / 8.10 and 7.24 (`parsed\`, `mapped\`, `converted\`, `plan\`) |
| `conversions\dmn\` | `camunda7\*.dmn`, `camunda8\*.dmn` and a report per rule |
| `conversions\ui\` | `questionnaires\`, `correspondence\`, `reports\`, `portals\`, `MIGRATION_REPORT.md` |

Status meaning: `decoded` = fully read and the XML round-trips exactly; `partial` = content kept but part of it is an unverified layout variant or an uninterpreted binary value; `not_decoded` = no XML could be written. A zip from a Pega release not seen before is never an error: anything unfamiliar shows up as `partial` or `not_decoded` with the reason.

## 4. Tests

```powershell
$env:PYTHONPATH = "<original monorepo>\.claude\skills\orkest-core\scripts"   # the folder that holds pega_graph.py
uv run python -m pytest -q
```

Without `pega_graph`, add `--ignore=` for `tests/test_p2c_api.py`, `test_p2c_graph.py`, `test_p2c_operational_facts.py` and `test_p2c_service_level_attachment.py`. Two tests of `test_p2c_api.py` also read files of the monorepo layout (`configuration\ports.json`, `apps\studio`), and `test_p2c_export_checks.py::test_the_report_has_the_check_sections_near_the_top_and_reads_coverage_and_documents` was already failing before the case design work.

Real-export tests (`test_p2c_*_real_exports.py`, `test_p2c_whole_pipeline.py`) use the zips in `S:\projects` (`PEGA_TEST_EXPORTS`) up to `PEGA_TEST_EXPORTS_MAX_MB` (default 3); set it to `100` to include HSBCPaym and BankProc (minutes each). They skip when no zip is found. The React/SurveyJS runtime check of `ui_migration` needs Node and `PEGA_UI_NODE_MODULES`; without them it skips.

Run the conversions again over a finished run (for example after changing a mapping):

```powershell
uv run python conversions.py .\output\BankProc
```

Regenerate only the migrated projects from an earlier extraction (its decisions are read from `xml\` beside `analysis\`):

```powershell
uv run python -m migration.generate --analysis .\output\BankProc\analysis\analysis_results.json --out .\output\BankProc\projects
```

## 5. Record a real export as evidence for a Pega version line

Lines are `8.8`, `23`, `24`, `25`, `26`. A line becomes `verified` only after a real export of that line passes:

```powershell
uv run python -m versions.conformance `
    --export .\exported-zips\Payment-Exception.zip `
    --line 24 `
    --approver "Your Name"
```

## 6. Reproduce the standalone-script bug (binary values dropped from its XML)

```powershell
uv run python docs\prove_orphan_blob_loss.py `
    ..\test\pega_zip_parser.py `
    <path to>\<export>_rules.jar
```

Write-up: `docs\standalone-orphan-blob-bug.md`.

## 7. Run the API, and the separate web app

This folder holds only the parser and the API. The web app is its own project, `pega-case-design-frontend` (Node 20.19+ or 22.12+).

```powershell
$env:PEGA_DATA_DIR = "<folder for projects>"
$env:PEGA_CORS_ORIGINS = "http://localhost:8888,http://127.0.0.1:8888"
uv run uvicorn api:app --host 127.0.0.1 --port 8000
```

In a second PowerShell, in the web app's folder:

```powershell
npm ci
$env:PEGA_UI_PROXY_TARGET = "http://127.0.0.1:8000"
$env:PEGA_UI_DEV_PORT = "8888"
npm run dev -- --host 0.0.0.0 --port 8888
```

Open `http://localhost:8888/`.

Checks: `npm test` in the web app's folder; `uv run python -m pytest -q tests/test_p2c_api_frontend.py` for the routes.
