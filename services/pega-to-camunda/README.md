# pega-to-camunda service

FastAPI service that turns a Pega export into a workflow graph.

## Run its tests

The service has its own environment (`fastapi`, `httpx`, `pyyaml` are not in the repository's tooling environment).

```
cd services/pega-to-camunda
uv sync                                  # creates .venv from pyproject.toml and uv.lock
.venv/Scripts/python.exe -m pytest -q    # Windows; .venv/bin/python on macOS and Linux
```

With any other Python, `tests/test_p2c_api.py` is skipped (reason: needs the service environment) instead of
failing the collection, so the other tests of the service still run; the API tests only run in the service `.venv`.
These tests are not part of `python -m pytest tools -q`.


## Pega archive extraction scope

The service accepts an exported Pega application ZIP through the project workflow.
The ZIP is unpacked into the project output area, then the scanner reads its
contained artifacts (including rules and schema JARs). No Pega runtime, Pega API,
or Pega credentials are required by this parsing pipeline.

### Rule inventories

`parsers.jar_parser.parse_jar()` exposes two deliberately different indexes:

- `instance_index`: every instance listed in `contents.txt` (rules, data, and other
  indexed records).
- `all_rule_index`: every indexed `RULE-*` instance, including rule families such
  as `RULE-DECLARE-*`.
- `rule_index`: the existing `RULE-OBJ-*` subset retained for compatibility with
  the workflow-specific parser.

The generic `record_catalog` attempts to match every indexed instance to a PR7d
record and reports `decoded: true` only when a matching binary record was found.
The analysis inventory counts all `RULE-*` families and reports per-class counts.
A rule being indexed is not proof that its complete definition was decoded.

### Binary decoding

`instances_NNNNN.bin` files are read **structurally** by `parsers/pr7d.py` (the PR7d record layout: P/S/L/M/H sections, string table, pages, page
lists, type descriptors), not by scanning for text. Each instance in `contents.txt` is paired with its record by exact key
(`pzInsKey`), so no guessing or scoring is involved. Java-serialized values (for example `ValidationMap`) are decoded by `parsers/java_serial.py`,
which only parses and never runs code. The raw bytes are always kept next to the decoded structure.

Every record in `record_catalog` carries `decode_status`:

- `decoded`: read with the known layout, every value interpreted, XML round-trips exactly.
- `partial`: content kept, but part of it is a layout variant not yet verified or a binary value this reader cannot interpret (kept as base64). `decode_reasons` says which.
- `not_decoded`: no record could be read for the instance. `decode_reasons` says why.

The family-specific readers (flow topology, SLA, decision-table layout) still work from the record bytes and are unchanged.

### Version tolerance (Pega 8.8, and Infinity '23 to '26, stamped 8.23 to 8.26)

The decoder does not branch on version. Differences in layout that do not lose content (an extra section, a non-empty M section, an unknown page flag
or type mode, shared or unreachable pages) are kept and reported as a warning code instead of aborting. A record whose content cannot be read fails
alone; the rest of the file still decodes. `pr7d_format` in the parsed results (and `layout` in `xml/decode_report.json`) is a content-free
fingerprint of the layout variants each file used, so an export from a new release can be compared with the ones already seen.

**What has been checked against real exports:** only Pega 8.24 (three exports, 10,258 instances, all `decoded`). 8.8, 8.23, 8.25 and 8.26 are
covered by the tolerance above and by synthetic tests, **not** by a real export of those lines. Their evidence level stays `not_verified` until a real
export is run through `python -m versions.conformance`. The 8.25 and 8.26 internal stamps are listed as *unsourced* (stated by the project owner).

## Rule XML and the decode report

Like `pega_zip_parser.py`, the extraction writes every record as an XML file, plus a report of what was and was not decoded:

```
<output>/xml/schema_xml/          schema jar XML, byte for byte
<output>/xml/decision_tables/     Rule-Declare-DecisionTable records
<output>/xml/decision_trees/      Rule-Declare-DecisionTree records
<output>/xml/other/<class>/       one folder per pxObjClass
<output>/xml/manifest.csv         one row per instance: file, status, reasons, identity
<output>/xml/decode_report.md     counts, per-class status, every partial / not-decoded record with its reason, layout seen
<output>/xml/decode_report.json   the same as data
```

It also fixes a gap in the standalone script: binary values in a record's string table that no property references are written to the XML
(`<orphanBlobs>`) instead of being counted and dropped. See `docs/standalone-orphan-blob-bug.md`.

### Tests

Run the service tests from this directory with:

```bash
python -m pytest -q
```

Some graph/API tests in this service expect the sibling monorepo package
`.claude/skills/orkest-core/scripts/pega_graph.py` and the API environment declared in `pyproject.toml`.
Those dependencies are not included in this service ZIP; run those tests in the
original monorepo or install/provide the corresponding sibling package.

## Standalone Pega archive extraction (parser-only)

The archive extraction workflow does **not** require a running Pega instance, Pega credentials, APIs, or runtime access. It reads the exported application ZIP and its contained JAR archives directly. One run parses, analyses and generates the migrated projects (see *Case design and migration* below).

Run it from the project root:

```bash
python extract_application.py path/to/Payment-Exception.zip --output output/payment-exception
```

The extraction output contains:

- `scan/archive_inventory.json` — every entry in the outer application ZIP and nested ZIP/JAR archives, including entries not semantically decoded.
- `scan/scan_results.json` — discovered files.
- `parsed/parsed_results.json` — parsed archive metadata, full `contents.txt` index, rule-family index, matched binary records, extracted properties, flow structures, and schema objects.
- `xml/` — every record as XML, `manifest.csv` and `decode_report.md` (decoded / partial / not decoded, with reasons).
- `analysis/analysis_results.json` — consolidated inventory, counts, version evidence, dependencies and workflow analysis.

The plain-English descriptions are evidence-bounded: a rule being indexed or matched to a binary record does not mean its executable behavior was fully reconstructed. The report labels metadata-only, partially decoded, and decoded structures separately.

## Current extraction boundaries

The parser inventories all entries and all `RULE-*` families found in the archive index. Specialized semantic decoding remains rule-family-specific. In particular, Activity step sequences, Data Transform steps, When condition expressions, and full Decision Table row/column layouts may remain unavailable even when their records are matched. The report states these gaps instead of inventing behavior.

## Case design and migration

One run of `extract_application.py` (or `worker.py`) writes `analysis/case_design.md` and `.json` (every case type's stages, processes, steps, assignments, stage jumps, approvals, screens, service levels) and `projects/<target>/` for Camunda 7.24, Camunda 8.9 and 8.10, Temporal, plain Java and Apache KIE Kogito. Each project's `MIGRATION.md` lists how every Pega element was carried over, which Pega platform rules were rebuilt from their settings, and what a person still has to implement. The parser reads Pega property names only; nothing is specific to an application or a release, and `case_design.json` lists under `version_reader` what it could not read.

## Conversions (integrations, decisions, screens, mails, reports, portals)

The same run also converts from the rule XML in `xml/` (the export is decoded once; none of these packages has a decoder of its own). Each writes to `<output>/conversions/<kind>/`, and `conversions/<kind>.result.json` and `conversions/summary.json` hold its status, exit code, counts and the issues a person must review (`conversions.py`).

| Kind | Package | What it writes |
|---|---|---|
| `integrations` | `integration_migration/` | job schedulers, queue processors, SLAs, connectors (REST, SOAP, SQL, JMS, MQ, email, Kafka, GenAI), services, listeners, access groups and roles -> Camunda 8.9 / 8.10 and Camunda 7.24 BPMN, mappings, authorizations and a migration plan |
| `dmn` | `dmn_migration/` | every decision table and tree of the application -> DMN for Camunda 7 and 8, with a report per rule |
| `ui` | `ui_migration/` | questionnaires -> SurveyJS, correspondence -> React e-mail + workers, reports -> charts/SQL/API, portals -> React shell + identity seeds (React and Node files are generated output; this repository holds no frontend for them) |

The decisions in the migrated projects (`projects/<target>/`) come from `dmn_migration` too (`migration/dmn_source.py`). A rule that needs review is kept but not deployed and is listed in `MIGRATION.md`; a blank or failed rule is listed as not converted.

Status and exit code follow the packages' own rule: `ok` 0, `review` 2 (a person must confirm something), `error` 1, `empty` 3. A package that fails is recorded and never stops the others or the pipeline.

Ids made from Pega names (groups, roles, work queues, portals) all use `identity.slug`, so an access group has the same id in `integrations` and `ui`. `integrations` owns access groups, roles and authorizations; `ui` owns work-queue groups and the portal claims.

Run them alone over a finished run: `python conversions.py <output folder> [--kind integrations --kind dmn --kind ui]`; each package also has a command line (`python -m integration_migration|dmn_migration|ui_migration ...`).

Routes: `GET /v1/projects/{slug}/conversions`, `.../conversions/{kind}` (result and issues), `.../conversions/{kind}/download` (zip).

## Web app

The React web app is a separate project (`pega-case-design-frontend`, beside this folder) that calls this API: projects, upload, run with live progress and cancel, the case design, data model, activities, connectors, and each migration project's `MIGRATION.md` with a zip download. This service serves no pages. Run the app with its dev server and set `PEGA_CORS_ORIGINS` to its origin; commands are in `command-to-run.md`.

Read routes added for it (no key needed): `GET /v1/projects`, `GET /v1/projects/{slug}`, `.../design`, `.../design/cases/{index}`, `.../design/data-model`, `.../design/activities[/{index}]`, `.../design/connectors[/{index}]`, `.../targets`, `.../targets/{target}/migration`, `.../targets/{target}/download`.

| Setting | Default | Meaning |
|---|---|---|
| `PEGA_DATA_DIR` | the repository's `projects` folder | Where projects are stored |
| `PEGA_CORS_ORIGINS` | none | Comma-separated exact origins allowed to call the API from a browser (`*` is ignored). For the separate web app |
| `PEGA_MAX_VIEW_MB` | 100 | Largest result file that is read to be shown |
| `PEGA_MAX_DOWNLOAD_MB` | 200 | Largest migrated project (uncompressed) that can be downloaded |

The service takes no key, so run it on `127.0.0.1` only and never expose its port; put your own authentication and TLS in front of it before exposing it. Exports can hold credentials; the parser redacts the ones it recognises, but activity Java, connector settings and the generated projects should be treated as confidential. `POST` requests that a browser marks as coming from another site are refused.
