# Pega to Camunda: integration skills

Agent Skills, isolated per Camunda version (`skills/c8_9/`, `skills/c7_24/`, and neutral `skills/shared/`) ([agentskills.io](https://agentskills.io/specification) format) that help Claude Code inventory a Pega RAP export and
convert its **job schedulers, queue processors and SLAs, connectors, services and listeners, access groups and access roles** into
**Camunda 8** (primary, 8.8-era) or **Camunda 7** equivalents.

| Skill | Purpose | Script |
|---|---|---|
| `pega-to-camunda-integration-migration` | Entry point: **decode rule settings from the RAP** (shipped in the skill), plan, route | `locate_tools.py`, `plan_camunda_migration.py` |
| `pega-job-scheduler-to-camunda-c8-9` / `-c7-24` | Job Scheduler / Queue Processor / Agent / SLA | `schedule_to_camunda.py` |
| `pega-connector-to-camunda-c8-9` / `-c7-24` | REST, SOAP, SQL, JMS, MQ, file, email, Kafka, GenAI | `skills/c8_9/pega-connector-to-camunda-c8-9/scripts/map_connectors.py` (deterministic), `connector_to_bpmn.py` |
| `pega-service-to-camunda-c8-9` | Service-REST/SOAP/Email/JMS/MQ/File, packages, listeners | `service_to_bpmn.py` |
| `pega-service-rest-to-springboot` | Service-REST + service package -> Spring Boot 4 backend on Camunda 8.9 (same URLs, one process per method, job-worker stubs, tests) | `service_rest_spec.py`, `gen_springboot.py` |
| `pega-service-email-to-springboot` | Service-Email + Email Listener + Email Account -> Spring Boot 4 IMAP poller on Camunda 8.9 (Request/Response tabs, replies, tests with GreenMail) | `service_email_spec.py`, `gen_springboot_email.py` |
| `pega-service-soap-to-springboot` | Service-SOAP -> Spring Boot 4 + Spring Web Services on Camunda 8.9 (WSDL, endpoints, faults, tests; property names unverified) | `service_soap_spec.py`, `gen_springboot_soap.py` |
| `pega-activity-to-code` | Converts the steps of a Pega activity to Python (queue processor handlers) and Java (Spring Boot REST / SOAP / email job workers, `--activities`; activity_java.py): Property-Set, Obj-Open/Browse/Save, Call, preconditions; hooks for connectors, mail, when rules; Java and for-each steps fail loudly. Live-tested on c8run 8.9 with the HSBC ReconMatch activity. |
| `pega-queue-processor-to-camunda-c8-9` | Queue processors -> Camunda 8.9 (`--entry kafka` default: Kafka Consumer connector on a message start event with explicit group id, message ID expression, exact activation condition; `--entry message`). Retry schedule, broken queue, requeue, delayed. Live-tested on c8run 8.9 + Kafka 4.1 (`scripts/c8_9/c8run_queueproc_kafka_test.py`). |
| `pega-queue-processor-to-camunda-c7-24` | Queue processors -> Camunda 7.24 (message start, timer, external task, worker-kept retries; generated Spring Boot Kafka consumer with DLT and dedupe; external task handlers (official 7.24 starter) run the converted activities via `activity_java.py`). Live-tested on Camunda Run 7.24 + Kafka (`scripts/c7_24/c7_24_queueproc_test.py`). |
| `pega-service-to-camunda-c7-24` | Router for Camunda 7.24 services: reads the parsed archive and names the generator (REST, SOAP, e-mail) with its commands; other service types are reported as not converted | `service_to_bpmn.py`, `service_routes.json` |
| `pega-service-rest-to-springboot-c7-24` | Service-REST -> Spring Boot 3.5 facade on Camunda 7.24 (classic and API URLs, request validation, start through engine REST, sync/async, external task workers). Live-tested on Camunda Run 7.24 (`scripts/c7_24/c7_24_springboot_service_test.py`). | `c7_24_service_rest_spec.py`, `c7_24_gen_springboot.py` |
| `pega-service-soap-to-springboot-c7-24` | Service-SOAP -> Spring Boot 3.5 + Spring Web Services on Camunda 7.24 (WSDL per package/class, faults, external task workers). Live-tested (`scripts/c7_24/c7_24_springboot_soap_test.py`). | `c7_24_service_soap_spec.py`, `c7_24_gen_springboot_soap.py` |
| `pega-service-email-to-springboot-c7-24` | Service-Email + listener + account -> Spring Boot 3.5 IMAP poller on Camunda 7.24 (duplicate protection, error folder, retry backoff). Live-tested with GreenMail (`scripts/c7_24/c7_24_springboot_email_test.py`). | `c7_24_service_email_spec.py`, `c7_24_gen_springboot_email.py` |
| `pega-activity-to-code-c7-24` | Pega activity steps -> Python / Java for Camunda 7.24 external task workers (same decisions as the C8 skill). | `activity_py.py`, `activity_java.py` |
| `pega-access-to-camunda-authorizations-c8-9` / `-c7-24` | Access groups, roles, work groups, OAuth2 clients | `access_to_authorizations.py` |

## Layout
```
skills/shared/   pega-rap-reverse-engineer, pega-to-camunda-integration-migration (parser_integration.py, extract_pega_rap.py,
                 extract_rap_inventory.py, plan_camunda_migration.py, locate_tools.py): version-neutral
skills/c8_9/     Camunda 8.9 skills (each skill's code is in its own scripts/ folder)
skills/c7_24/    Camunda 7.24 skills (separate code; nothing is imported between c7_24 and c8_9)
scripts/         validate_skills.py, smoke_test.py, test_parser_integration.py   (shared)
scripts/c8_9/    Camunda 8.9 tests and tools: test_*.py, coverage_map_connectors.py, validate_bpmn_camunda.py, simulate_timers_c8_9.py, c8run_*.py (live, c8run)
scripts/c7_24/   Camunda 7.24 tests and tools: test_*.py (offline), c7_24_*_test.py (live on Camunda Run 7.24.0 with start.bat --rest), validate_bpmn_camunda7.py
tools/           README.md only
docs/            design documents and the skills report (Pega_to_Camunda_Skills_Report.pdf)
```

## Install
Copy `skills/` (keep the `c7_24`, `c8_9` and `shared` folders) to `~/.claude/skills/` or `<project>/.claude/skills/`. Restart or reload the session.
Invoke by asking, e.g. "Inventory this Pega RAP zip and recreate its integrations in Camunda 7.24", or by naming the skill.
The parser is shipped inside `skills/shared/pega-to-camunda-integration-migration/scripts/`; `locate_tools.py` there prints its path.
Requires Python 3.9+; no third-party packages. Generated Spring Boot projects need Java 17 and Maven.

## Use
```
python skills/shared/pega-to-camunda-integration-migration/scripts/parser_integration.py MyApp.zip --out-dir parsed   # decodes settings, redacts secrets
python skills/c8_9/pega-connector-to-camunda-c8-9/scripts/map_connectors.py parsed/integration-extract.json --out-dir mapped --camunda 8.10   # or 8.9
python skills/c7_24/pega-connector-to-camunda-c7-24/scripts/c7_24_map_connectors.py parsed/integration-extract.json --out-dir mapped-c7        # Camunda 7.24
python skills/c7_24/pega-service-to-camunda-c7-24/scripts/service_to_bpmn.py parsed/integration-extract.json --out-dir out                     # which generator for each service
python skills/shared/pega-to-camunda-integration-migration/scripts/extract_rap_inventory.py MyApp.zip --out inventory.json
python skills/shared/pega-to-camunda-integration-migration/scripts/plan_camunda_migration.py inventory.json --out-dir plan --target c8 --details parsed/details.json
python skills/c8_9/pega-job-scheduler-to-camunda-c8-9/scripts/schedule_to_camunda.py --spec parsed/specs/schedulers.json --name MyScheduler
python skills/c8_9/pega-access-to-camunda-authorizations-c8-9/scripts/access_to_authorizations.py parsed/specs/access.json
```
Read `parsed/parse-report.json` first (failures, warnings). Every script supports `--help`, reads/writes JSON, uses distinct exit codes, and sends diagnostics to stderr.
Camunda 7.24 generated apps read the engine REST credentials from the environment variables `ENGINE_REST_USER` and `ENGINE_REST_PASSWORD`.

## What `parser_integration.py` decodes
Job schedulers (activity, mode, start time, time zone, node association, enabled), queue processors (activity, mode, max attempts, backoff, threads),
SLAs, REST/GenAI connectors (URL, auth profile, timeout, model), email accounts (SMTP/IMAP host, port), correspondence bodies, services and service packages
(auth, access group, pooling), email listeners, access groups (roles, portal, application), access roles, work groups, operators, OAuth2 clients.
Decoder, verified layout and open unknowns: `skills/pega-to-camunda-integration-migration/references/rap-binary-format.md`.

`extract_pega_rap.py` (written by a colleague, bundled unmodified; `parser_integration.py` imports it) also exports **every** rule as XML plus the schema XML and a manifest, e.g. `python skills/shared/pega-rap-reverse-engineer/scripts/extract_pega_rap.py <folder with the two jars> <out_dir>` (`--only-decisions`, `--omit-null`, `--no-verify`). Its output is lossless and **not redacted**: it contains client secrets and credentials, so keep it private.

## Important limits (read before relying on the output)
1. The RAP rule-body format is undocumented. The decoder is verified on **one** Pega 8.24 export (4,177 of 4,177 records decode, keys match contents.txt exactly, XML round-trip equal). Other Pega versions may differ; the parser then reports failures or exits 4/5 instead of guessing. Test it on your own archive and read `parse-report.json`.
2. Some values are **inferred** and labelled: REST connector methods (from mapping pages), REST service methods (from service activities), and an access group's roles when its array is stored with an inconsistent count (flagged `roles_note`). Confirm them on the Pega rule form.
3. Not decoded: weekly/monthly/multi-time schedules (only Daily was in the sample; the full `schedule_pattern` is exported) and authentication profile types (profiles were not exported).
4. Connector templates for **Camunda 8.9 and 8.10** are pinned in `skills/c8_9/pega-connector-to-camunda-c8-9/scripts/c8_9-connector-catalog.json` (camunda/connectors tags 8.9.23
   and 8.10.9); `map_connectors.py` only writes inputs those templates define. Rebuild the catalog for other releases.
   Availability was otherwise researched against 8.8/8.10-era docs. No out-of-the-box connector was found for **JMS, IBM MQ, file/SFTP, or inbound SOAP**; the skills give alternatives and do not claim otherwise.
5. Connector/webhook property names and element-template ids change between releases. `map_connectors.py` emits template ids
   and versions from the catalog; `connector_to_bpmn.py` (hand-written specs) emits only the REST id. Confirm against the target version.
6. Items tagged `[unverified]` / `[memory]` in `references/` were not confirmed by a documentation page during research.
7. Authorization output is a neutral design draft, not a deployable Identity file. Camunda has no deny rules; Pega class-level access levels have no equivalent. The reference export held access roles by name only (no `Rule-Access-Role-Obj` grants), so role purposes are guessed from names and listed under `assumptions`.
8. `parser_integration.py` redacts secrets; `extract_pega_rap.py` XML does not. Outputs still contain hostnames, mailbox addresses and operator ids: use `--mask-emails` and review before sharing.

## Maintenance
- Add or change mappings in `skills/pega-to-camunda-integration-migration/assets/mapping.json` (longest class prefix wins).
- Validate after edits: `python scripts/validate_skills.py` (approximates `skills-ref validate`), `python scripts/c8_9/test_map_connectors.py` and `python scripts/smoke_test.py`
- Connector mapping, deeper checks:
  - `python scripts/c8_9/coverage_map_connectors.py [--extract parsed/integration-extract.json] --fail-under 95`: line coverage of
    `skills/c8_9/pega-connector-to-camunda-c8-9/scripts/connector_map_*.py` with the stdlib `trace` module (no extra packages).
  - `python scripts/c8_9/validate_bpmn_camunda.py mapped/connectors.bpmn --camunda 8.10 --mapping mapped/connector-mapping.json --strict`:
    validates BPMN with Camunda's own libraries (Zeebe BPMN model + design-time validators, FEEL engine; 8.10.12/FEEL 1.22.1
    or 8.9.29/FEEL 1.21.1). Needs Java 17+; downloads the jars once from Maven Central (SHA-1 checked) into
    `~/.cache/pega-to-camunda/camunda-libs`. `--self-test` proves it reports known-bad BPMN/FEEL.
- Camunda 8 on a real engine: `python scripts/c8_9/c8run_runtime_test.py --mapping mapped/connector-mapping.json --c8run-dir <c8run 8.9>`
  (restarts c8run with test secrets as `SECRET_*` environment variables, local HTTP/HTTPS/SMTP stubs, one test process per task).
- Parser detection helpers: `python scripts/test_parser_integration.py`.
- Notifications, e-mail channel (Camunda 8.9): `python skills/c8_9/pega-connector-to-camunda-c8-9/scripts/notify_c8_9_map.py parsed/integration-extract.json --out-dir mapped-notify
  [--supplement notify.json]`; tests: `python scripts/c8_9/test_notify_c8_9.py [--validate]` and
  `python scripts/c8_9/c8run_notify_test.py --c8run-dir <c8run>` (Instant / Daily / Weekly / Disable / opt-out on a real engine).
- Job schedulers (Camunda 8.9): `python skills/c8_9/pega-job-scheduler-to-camunda-c8-9/scripts/jobsched_c8_9_map.py parsed/integration-extract.json --out-dir mapped-jobs`, then
  `python scripts/c8_9/simulate_timers_c8_9.py mapped-jobs/jobscheduler-mapping.json` (Zeebe's own scheduling code) and
  `python scripts/c8_9/c8run_jobscheduler_test.py --mapping mapped-jobs/jobscheduler-mapping.json --c8run-dir <c8run>`;
  tests: `python scripts/c8_9/test_jobsched_c8_9.py [--simulate]`.
- Connector mapping supplements: `map_connectors.py ... --supplement FILE` for rules an archive references but lacks.
- Camunda 7.24 mapping: `python scripts/c7_24/test_c7_24_map_connectors.py [--runtime]`, `python scripts/c7_24/coverage_c7_24_map_connectors.py`,
  `python scripts/c7_24/validate_bpmn_camunda7.py mapped-c7/connectors-c7.bpmn --mapping mapped-c7/c7-connector-mapping.json`
  (runs every task on an embedded Camunda 7.24 engine against HTTP/SMTP stubs, for both Connect packagings; Java 17 + Maven). (builds a synthetic archive in the verified binary layout and runs the whole pipeline; the real-archive path was verified separately).
- Evals for each skill are in `skills/<name>/evals/evals.json` (prompts plus assertions, per agentskills.io evaluation guidance).
- Integrates with `anthropic-skills:c7-to-c8-migration-validator` for BPMN/DMN validation; this package covers the Pega-side integration artifacts only.
