# tools/ - read a Pega RAP archive

Command-line tools that turn a Pega RAP export (`<app>_<ver>_<ts>_GMT.zip`, or the folder holding its `*_rules.jar` and
`*_schema.jar`) into data. The skills in `../skills/` call them; you can also run them by hand. Python 3.9+, standard library only.
Layout: `c8_9_tools/` holds the Camunda 8 code and data, `c7_24_tools/` the Camunda 7 code (no imports between them); the parser and extractors stay in this folder and feed both.

Keep the files together: `parser_integration.py` imports `extract_pega_rap.py`; `map_connectors.py` imports the
`connector_map_*.py` modules and reads `c8_9-connector-catalog.json`.

| Tool | What it does | Typical command |
|---|---|---|
| `parser_integration.py` | **Main tool.** Decodes job schedulers, queue processors, SLAs, connectors, correspondence, email accounts, services, service packages, listeners, access groups, access roles, work groups, operators and OAuth clients. Redacts secrets. Writes summaries, the full rule tree and generator specs. | `python -I parser_integration.py MyApp.zip --out-dir parsed --strict` |
| `extract_pega_rap.py` | The verified binary decoder (imported by the parser). Run directly it writes **every** rule as XML (decision tables, flows, UI ...), schema XML and a manifest. XML is **not redacted**. | `python -I extract_pega_rap.py <rap_folder> <out_dir> [--only-decisions] [--omit-null] [--no-verify]` |
| `map_connectors.py` | **Pega -> Camunda 8 connector mapping (deterministic).** Maps each connector / e-mail send / notification / Kafka instance from `integration-extract.json` to its Camunda 8 connector field by field, for Camunda **8.9** (default; the new connector matching is 8.9 only for now). | `python -I map_connectors.py parsed/integration-extract.json --out-dir mapped --camunda 8.9` |
| `connector_map_rest.py`, `_soap`, `_sql`, `_genai`, `_email`, `_kafka`, `_no_ootb` | One mapper per Pega connector type (each module's docstring lists its Pega field -> template input table). `connector_map_common.py`: shared helpers; `connector_map_template.py`: writes and lints inputs like Camunda Modeler (FEEL casting of Number/Boolean, template defaults incl. hidden inputs, conditions, dropdown choices, required inputs); `connector_map_bpmn.py`: BPMN writer. | imported by `map_connectors.py` |
| `connector_match.py`, `connector_map_generic.py`, `c8_9_connector_index.py`, `c8_9-pega-connect-kinds.json`, `c8_9-marketplace-connectors.json` | **Evidence-based connector choice.** `c8_9_connector_index.py` discovers every outbound connector Camunda ships (all templates at the release tag) into `c8_9-connector-index.json`. `connector_match.py` scores each (plus the Marketplace listings) on *identity* (every word of the connector's name or file key evidenced by the Pega rule type, its values and the records it links to) and *field coverage* (its required inputs vs the Pega rule's fields), giving `one_to_one` / `partial` / `none`. Connect-REST first looks for a dedicated connector the endpoint URL names, else falls back to REST. No match -> job-worker task + custom-connector spec; `connector-support.md` lists direct vs custom. Add Pega kinds or Marketplace listings in the two JSON files, not in code. | `python -I connector_match.py --matrix --md`; tests `python -I ../scripts/c8_9/test_connector_match.py` |
| `sql_schema_gen.py` | **Creates the database a mapped Connect-SQL rule runs against, as-is from Pega.** Reads the RAP's `*_schema.jar` (columns, types, sizes, primary keys, class -> table map), picks the tables the rules' SQL names, writes DDL with Pega's exact table/column names (PostgreSQL, MySQL, SQL Server, Oracle, SQLite) and with `--sqlite` builds a real SQLite file. Structure only: no rows, indexes or views (not in a RAP). Also run by `map_connectors.py --schema <RAP> [--sqlite] [--db-dialect ...]`. | `python -I sql_schema_gen.py app.zip --extract parsed/integration-extract.json --out-dir db --sqlite db/pega.sqlite` |
| `queueproc_c8_9_map.py`, `queueproc_c8_9_bpmn.py`, `queueproc_c8_9_worker.py` | **Pega Queue Processor -> Camunda 8.9 (message start design).** The mapper writes one process per queue processor (message start event `pega.queue.<Name>`, a timer only for Delayed, one service task with retries = max attempts), `worker-config.json`, `handlers_stub.py` and a field-by-field mapping of all form fields (enabled, node types, immediate/delayed, threads, auto optimize, max attempts, initial delay, delay factor, long-running / interrupt / backlog thresholds) and wires every `Queue-For-Processing` step found in an activity. The worker applies what Camunda lacks: growing retry delays, threads per queue, auto-scaling, interrupt, the alerts, `enqueue`, `requeue-broken` (incident = Pega broken queue), `status`. The activity's own steps are application logic: implement the generated handler. | `python -I queueproc_c8_9_map.py parsed/integration-extract.json --out-dir q`; `python -I queueproc_c8_9_worker.py run --config q/worker-config.json --handlers handlers.py`; tests `../scripts/c8_9/test_queueproc_c8_9.py`, live `../scripts/c8_9/c8run_queueproc_test.py --c8run-dir <c8run 8.9>` |
| `activity_steps.py`, `activity_py.py`, `pega_runtime.py` | **Pega activity steps -> Python.** The parser's new `activity_logic` category holds every activity's normalised steps; `activity_py.py` converts Property-Set (expressions), Page-New/Remove/Copy, Obj-Open-By-Handle/Browse/Save, Commit, calls between activities, preconditions; connector calls, external activities, named when rules and Queue-For-Processing are hooks; Java, for-each and unsupported expressions raise `NotConverted` (never skipped). `queueproc_c8_9_map.py` uses it to write `activities.py` + `handlers.py` (the queue worker's handlers) and `activity-conversion.json`. **Java:** `activity_java.py` + `java_runtime/` (same decisions, `activity_gen.py` is shared) generate `Activities.java` and the runtime for the Spring Boot services; the three `gen_springboot*.py` take `--activities integration-extract.json` and the `@JobWorker` runs the converted activity. | `python -I queueproc_c8_9_map.py parsed/integration-extract.json --out-dir q`; `python -I activity_py.py parsed/integration-extract.json --out-dir out`; tests `../scripts/c8_9/test_activity_py.py`, `../scripts/c8_9/test_activity_java.py`, live `../scripts/c8_9/c8run_activity_queue_test.py --c8run-dir <c8run 8.9>`, `../scripts/c8_9/c8run_springboot_activity_test.py` |
| `c8_9_connector_catalog.py` | Rebuilds `c8_9-connector-catalog.json` (template id, version, job type and allowed inputs per release) from the `camunda/connectors` release tags. Needs network. | `python -I c8_9_connector_catalog.py --tags 8.9.23,8.10.9` |
| `notify_c8_9_map.py` (+ `notify_c8_9_bpmn.py`, `notify_c8_9_dmn.py`) | **Pega notification (e-mail channel) -> Camunda 8.9 (deterministic).** Shared delivery process per sender account (per-recipient preference: Instant e-mail / Daily or Weekly digest / Disable), digest collector process, preference and operator e-mail DMN, one call activity per notification. Values a RAP lacks (recipients, saved preferences, digest schedule and layout) come from `--supplement`. | `python -I notify_c8_9_map.py parsed/integration-extract.json --out-dir mapped-notify --supplement notify.json` |
| `jobsched_c8_9_map.py` (+ `jobsched_c8_9_schedule.py`, `jobsched_c8_9_bpmn.py`) | **Pega Job Scheduler -> Camunda 8.9 (deterministic).** One process per scheduler: timer start event with a deploy-time FEEL cycle in the rule's zone, none start event for disabled rules, activity as job worker task. Verified pattern: Daily every N days; others reported. | `python -I jobsched_c8_9_map.py parsed/integration-extract.json --out-dir mapped-jobs` |
| `connector_map_jsp.py` | Exact JSP -> FEEL translation (whitelisted subset) for e-mail correspondence. | imported by `connector_map_email.py` |
| `c7_24_map_connectors.py` | **Pega -> Camunda 7.24 mapping (deterministic, separate code).** Camunda Connect `http-connector` / `soap-http-connector`, camunda-platform-7-mail `mail-send` (+ generated `mail-config.properties`), external tasks for everything else. | `python -I c7_24_map_connectors.py parsed/integration-extract.json --out-dir mapped-c7` |
| `c7_24_map_rest.py`, `_soap`, `_email`, `_genai`, `_worker`, `_common`, `_bpmn` | One module per Pega connector type for Camunda 7 (docstrings list the field mapping). No imports from the Camunda 8 modules. | imported by `c7_24_map_connectors.py` |
| `c7_24_connector_catalog.py` | Rebuilds `c7_24-connector-catalog.json` from primary sources: Maven Central, camunda-bpm-platform @7.24.0 (connector ids, parameter names, request-config option types), the connectors-all jar (relocated classes), camunda-platform-7-mail @7.23.0. | `python -I c7_24_connector_catalog.py` |
| `extract_rap_inventory.py` | Fast index only (class, name, ruleset, timestamp per rule) from `contents.txt`. Input to the planner. | `python -I extract_rap_inventory.py MyApp.zip --out inventory.json` |

## parser_integration.py outputs (in `--out-dir`)
- `integration-extract.json`: items per category, each with a curated `summary` and the full nested `properties` tree.
- `details.json`: `{"CLASS NAME": summary}`, for `plan_camunda_migration.py --details`.
- `specs/schedulers.json`, `specs/connectors.json`, `specs/services.json`, `specs/access.json`: inputs for the Camunda generators in the skills.
- Also two invocation-site categories: `data_pages` (data pages whose source is a connector: REST method, request/response
  data transforms) and `integration_activities` (activity steps that send e-mail or call a connector). They feed `map_connectors.py`.
  E-mail senders are recognised by behaviour, not only by name: an application activity that opens a `Data-EmailAccount`,
  creates a `Data-Corr-Email` or streams an Email correspondence is an e-mail sender, and calls to it are e-mail sends
  (parameters include `Param.X` set by earlier Property-Set steps when the parameter page is passed).
  REST endpoints also come from Pega's embedded URL (`pyEmbeddedURL`): literal base or application setting
  (`base_url_setting`) + resource-path segments (`url_path`). `correspondence_fragments` (Rule-Corr-Fragment) are kept so
  `<pega:include>` can be inlined into e-mail bodies.
- `parse-report.json`: **read first.** Per-file decode counts, failures, and the `contents.txt` cross-check (`missing`/`extra` must be 0).

Flags: `--rulesets all|A,B` (default: all rulesets of the application record, framework workbaskets excluded), `--mask-emails`, `--strict`, `--debug-class Rule-Connect-REST`.
Exit codes: 0 ok, 2 bad input, 3 no rules jar found, 4 `--strict` with decode failures, 5 decoded keys disagree with `contents.txt`.

## Accuracy and limits
Verified on one Pega 8.24 export (4,177 of 4,177 records decode, keys match `contents.txt`). Some values are inferred and labelled in the output
(REST methods, an access group's roles when the stored array count is inconsistent). Not decoded: weekly/monthly/multi-time schedules and
authentication profile types. Details and unknowns: `../skills/pega-to-camunda-integration-migration/references/rap-binary-format.md`.

## map_connectors.py outputs (in `--out-dir`)
- `connector-mapping.json`: per item `match` (`one_to_one | partial | no_ootb`), `complete`, `camunda` (connector, template id
  and version, job type, source URL), `fields` (Pega field -> template input and the rule used), `secrets`, `unresolved`,
  `notes`, `invoked_by`, `bpmn_fragment`.
- `connectors.bpmn`: every task in one process (start -> tasks -> end) with diagram layout, for review in Camunda Modeler.
Rules: an input the target template version does not define is never written (reported in `notes`); a value the archive does
not hold goes to `unresolved` (item `complete: false`, TODO comment in the BPMN); secrets are referenced as `{{secrets.NAME}}`.
Exit codes: 0 ok, 2 bad input, 3 version not in the catalog, 4 `--strict` and an item is incomplete.
Each item also has `template_check` (template lint findings; empty for complete items) and `template_defaults` (inputs filled
with template defaults). Tests: `python -I ../scripts/c8_9/test_map_connectors.py` (synthetic data, every mapper and branch, both versions);
coverage: `python -I ../scripts/c8_9/coverage_map_connectors.py`; Camunda validation of the BPMN (Java 17+):
`python -I ../scripts/c8_9/validate_bpmn_camunda.py mapped/connectors.bpmn --camunda 8.10 --mapping mapped/connector-mapping.json --strict`
(sample variables are generated from the mapping's per-item `variables`; nothing archive-specific is hard-coded).

## Finding this folder from a skill
`../skills/pega-to-camunda-integration-migration/scripts/locate_tools.py` searches for it (package layout, `PEGA_CAMUNDA_TOOLS`,
`~/.claude/tools/pega-to-camunda`, `./tools`) and prints the paths and a ready-to-run command.

## Safety
The raw archive and any XML from `extract_pega_rap.py` contain client secrets and credentials. `parser_integration.py` output is redacted
but still has hostnames, mailbox addresses and operator ids: use `--mask-emails` and review before sharing.
