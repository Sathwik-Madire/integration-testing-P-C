# orkest-core scripts - read a Pega RAP archive

Command-line tools that turn a Pega RAP export (`<app>_<ver>_<ts>_GMT.zip`, or the folder holding its `*_rules.jar` and
`*_schema.jar`) into data. The Pega integration skills in `.claude/skills/` call them; you can also run them by hand. Python 3.9+, standard library only.
Keep sibling modules inside `.claude/skills/pega-connector-to-camunda8/scripts/` (or `pega-connector-to-camunda7/scripts/`) together: `map_connectors.py` imports the
`connector_map_*.py` modules and reads `c8-connector-catalog.json`.

| Tool | What it does | Typical command |
|---|---|---|
| `.claude/skills/orkest-core/scripts/pega_zip_parser.py parse` | **Main tool.** Decodes job schedulers, queue processors, SLAs, connectors, correspondence, email accounts, services, service packages, listeners, access groups, access roles, work groups, operators and OAuth clients. Redacts secrets. Writes summaries, the full rule tree and generator specs. | `python -I .claude/skills/orkest-core/scripts/pega_zip_parser.py parse MyApp.zip --out-dir parsed --strict` |
| `.claude/skills/orkest-core/scripts/pega_zip_parser.py extract` | The verified binary decoder (the same file; `parse` uses it). It writes **every** rule as XML (decision tables, flows, UI ...), schema XML and a manifest. XML is **not redacted**. | `python -I .claude/skills/orkest-core/scripts/pega_zip_parser.py extract <rap_folder> <out_dir> [--only-decisions] [--omit-null] [--no-verify]` |
| `.claude/skills/pega-connector-to-camunda8/scripts/map_connectors.py` | **Pega -> Camunda 8 connector mapping (deterministic).** Maps each connector / e-mail send / notification / Kafka instance from `integration-extract.json` to its Camunda 8 connector field by field, for Camunda **8.10** (default) or **8.9**. | `python -I .claude/skills/pega-connector-to-camunda8/scripts/map_connectors.py parsed/integration-extract.json --out-dir mapped --camunda 8.10` |
| `connector_map_rest.py`, `_soap`, `_sql`, `_genai`, `_email`, `_kafka`, `_no_ootb` | One mapper per Pega connector type (each module's docstring lists its Pega field -> template input table). `connector_map_common.py`: shared helpers; `connector_map_template.py`: writes and lints inputs like Camunda Modeler (FEEL casting of Number/Boolean, template defaults incl. hidden inputs, conditions, dropdown choices, required inputs); `connector_map_bpmn.py`: BPMN writer. | imported by `.claude/skills/pega-connector-to-camunda8/scripts/map_connectors.py` |
| `.claude/skills/pega-connector-to-camunda8/scripts/c8_connector_catalog.py` | Rebuilds `.claude/skills/pega-connector-to-camunda8/scripts/c8-connector-catalog.json` (template id, version, job type and allowed inputs per release) from the `camunda/connectors` release tags. Needs network. | `python -I .claude/skills/pega-connector-to-camunda8/scripts/c8_connector_catalog.py --tags 8.9.23,8.10.9` |
| `.claude/skills/pega-connector-to-camunda8/scripts/notify_c8_map.py` (+ `notify_c8_bpmn.py`, `notify_c8_dmn.py`) | **Pega notification (e-mail channel) -> Camunda 8.9 (deterministic).** Shared delivery process per sender account (per-recipient preference: Instant e-mail / Daily or Weekly digest / Disable), digest collector process, preference and operator e-mail DMN, one call activity per notification. Values a RAP lacks (recipients, saved preferences, digest schedule and layout) come from `--supplement`. | `python -I .claude/skills/pega-connector-to-camunda8/scripts/notify_c8_map.py parsed/integration-extract.json --out-dir mapped-notify --supplement notify.json` |
| `.claude/skills/pega-job-scheduler-to-camunda8/scripts/jobsched_c8_map.py` (+ `jobsched_c8_schedule.py`, `jobsched_c8_bpmn.py`) | **Pega Job Scheduler -> Camunda 8.9 (deterministic).** One process per scheduler: timer start event with a deploy-time FEEL cycle in the rule's zone, none start event for disabled rules, activity as job worker task. Verified pattern: Daily every N days; others reported. | `python -I .claude/skills/pega-job-scheduler-to-camunda8/scripts/jobsched_c8_map.py parsed/integration-extract.json --out-dir mapped-jobs` |
| `.claude/skills/pega-connector-to-camunda8/scripts/connector_map_jsp.py` | Exact JSP -> FEEL translation (whitelisted subset) for e-mail correspondence. | imported by `.claude/skills/pega-connector-to-camunda8/scripts/connector_map_email.py` |
| `.claude/skills/pega-connector-to-camunda7/scripts/c7_map_connectors.py` | **Pega -> Camunda 7.24 mapping (deterministic, separate code).** Camunda Connect `http-connector` / `soap-http-connector`, camunda-platform-7-mail `mail-send` (+ generated `mail-config.properties`), external tasks for everything else. | `python -I .claude/skills/pega-connector-to-camunda7/scripts/c7_map_connectors.py parsed/integration-extract.json --out-dir mapped-c7` |
| `c7map_rest.py`, `_soap`, `_email`, `_genai`, `_worker`, `_common`, `_bpmn` | One module per Pega connector type for Camunda 7 (docstrings list the field mapping). No imports from the Camunda 8 modules. | imported by `.claude/skills/pega-connector-to-camunda7/scripts/c7_map_connectors.py` |
| `.claude/skills/pega-connector-to-camunda7/scripts/c7_connector_catalog.py` | Rebuilds `.claude/skills/pega-connector-to-camunda7/scripts/c7-connector-catalog.json` from primary sources: Maven Central, camunda-bpm-platform @7.24.0 (connector ids, parameter names, request-config option types), the connectors-all jar (relocated classes), camunda-platform-7-mail @7.23.0. | `python -I .claude/skills/pega-connector-to-camunda7/scripts/c7_connector_catalog.py` |
| `.claude/skills/pega-integration-migration-camunda8/scripts/extract_rap_inventory.py` | Fast index only (class, name, ruleset, timestamp per rule) from `contents.txt`. Input to the planner (also in `pega-integration-migration-camunda7/scripts/`). | `python -I .claude/skills/pega-integration-migration-camunda8/scripts/extract_rap_inventory.py MyApp.zip --out inventory.json` |

## pega_zip_parser.py outputs (in `--out-dir`)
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
authentication profile types. Details and unknowns: `.claude/skills/pega-integration-migration-camunda8/references/rap-binary-format.md`.

## map_connectors.py outputs (in `--out-dir`)
- `connector-mapping.json`: per item `match` (`one_to_one | partial | no_ootb`), `complete`, `camunda` (connector, template id
  and version, job type, source URL), `fields` (Pega field -> template input and the rule used), `secrets`, `unresolved`,
  `notes`, `invoked_by`, `bpmn_fragment`.
- `connectors.bpmn`: every task in one process (start -> tasks -> end) with diagram layout, for review in Camunda Modeler.
Rules: an input the target template version does not define is never written (reported in `notes`); a value the archive does
not hold goes to `unresolved` (item `complete: false`, TODO comment in the BPMN); secrets are referenced as `{{secrets.NAME}}`.
Exit codes: 0 ok, 2 bad input, 3 version not in the catalog, 4 `--strict` and an item is incomplete.
Each item also has `template_check` (template lint findings; empty for complete items) and `template_defaults` (inputs filled
with template defaults). Tests: `python -I .claude/skills/pega-connector-to-camunda8/scripts/test_map_connectors.py` (synthetic data, every mapper and branch, both versions);
coverage: `python -I .claude/skills/pega-connector-to-camunda8/scripts/coverage_map_connectors.py`; Camunda validation of the BPMN (Java 17+):
`python -I .claude/skills/camunda-bpmn/scripts/validate_bpmn_camunda.py mapped/connectors.bpmn --camunda 8.10 --mapping mapped/connector-mapping.json --strict`
(sample variables are generated from the mapping's per-item `variables`; nothing archive-specific is hard-coded).

## Finding the shared scripts from a standalone skill
`.claude/skills/pega-integration-migration-camunda8/scripts/locate_tools.py` searches for them (`.claude/skills/orkest-core/scripts`, `PEGA_CAMUNDA_TOOLS`,
`~/.claude/tools/pega-to-camunda`, `./tools`) and prints the paths and a ready-to-run command.

## Safety
The raw archive and any XML from `pega_zip_parser.py` contain client secrets and credentials. `pega_zip_parser.py` output is redacted
but still has hostnames, mailbox addresses and operator ids: use `--mask-emails` and review before sharing.
