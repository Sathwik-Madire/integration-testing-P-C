---
name: pega-connector-to-camunda
license: Proprietary
description: Maps Pega outbound integrations - Connect-REST, Connect-SOAP, Connect-HTTP, Connect-SQL, Connect-JMS, Connect-MQ, Connect-File, Connect GenAI, Kafka, email accounts, correspondence and notifications, and authentication profiles - to Camunda 8 connectors, job workers or Camunda 7 External Tasks, and generates BPMN service-task fragments. Use when migrating or designing outbound calls, API integrations, email or notification sending, or when asked which Camunda connector replaces a Pega connector, including gaps such as JMS, IBM MQ and SFTP.
compatibility: Python 3.9+ (standard library only) for scripts/map_connectors.py, scripts/c7_map_connectors.py and scripts/connector_to_bpmn.py.
metadata:
  version: "0.2.0"
  target: "Camunda 8.10 and 8.9 primary, Camunda 7.24 secondary"
---

# Pega connectors to Camunda

## Deterministic mapping (use this first)

`scripts/map_connectors.py` maps every Pega outbound integration in a parsed archive to its Camunda 8 connector, field by
field, with the element-template id and version of the chosen release. Same input, same output; nothing is guessed.

1. Locate the tools: `python ../pega-to-camunda-integration-migration/scripts/locate_tools.py --rap <RAP.zip>` (JSON has `parser` and `mapper`).
2. Parse: `python -I <tools>/parser_integration.py <RAP.zip> --out-dir parsed --strict`; read `parsed/parse-report.json` first.
3. Map: `python -I <tools>/map_connectors.py parsed/integration-extract.json --out-dir mapped --camunda 8.10` (or `--camunda 8.9`).
4. Read `mapped/connector-mapping.json`: per item `match` (`one_to_one | partial | no_ootb`), `complete`, `fields`
   (Pega field -> template input, with the rule used), `secrets`, `unresolved`, `notes`, `invoked_by`, `bpmn_fragment`.
   Report every `unresolved` entry to the user; they are values the archive does not hold (e.g. an authentication profile
   that was not exported). `mapped/connectors.bpmn` holds all tasks (opens in Camunda Modeler with their templates).

| Pega | Camunda 8 connector (template id) | match |
|---|---|---|
| Connect-REST | REST `io.camunda.connectors.HttpJson.v2` | one_to_one |
| Connect-HTTP | REST | partial |
| Connect-SOAP | SOAP `io.camunda:soap` | one_to_one |
| Connect-SQL | SQL Database `io.camunda.connectors.Jdbc.v1` | partial |
| Connect GenAI | AI Agent task `io.camunda.connectors.agenticai.aiagent.v1` | one_to_one |
| E-mail account + send step (SendSimpleEmail, CorrNew ...) + correspondence | Email `io.camunda.connectors.email.v1` (SMTP) | one_to_one |
| Notification (e-mail channel) | Email | partial |
| Data-Admin-Kafka | Kafka Producer `io.camunda.connectors.KAFKA.v1` | partial |
| Connect-JMS / MQ / File / Java / EJB / .NET / CMIS / SAP ... | none: job-worker task + alternatives from the catalog | no_ootb |

Why partial:
- Connect-HTTP (deprecated since Pega 8.6): GET/POST only. The request body comes from an XML/HTML Stream rule and the
  response goes through a Parse XML/Delimited/Structured rule. Both are reported as unresolved, because FEEL cannot
  parse XML.
- Connect-SQL: activities run it with RDB-Open/RDB-List/RDB-Save/RDB-Delete. `{.Prop}` / `{page.Prop}` become `?`
  parameters (type qualifiers and `in` included). `{SQLPage:}` and `/* */` are dropped, as Pega drops them, and
  `AS ".prop"` becomes `AS "prop"`. These are reported: `{Asis:}`, `{Class:}`/`{Table:}`, `{all}`,
  `{resultset}`/`{multiset}`, `out` parameters, stored procedure calls, and the database connection.
- Notification, full behaviour (Camunda 8.9): `scripts/notify_c8_map.py` generates the shared delivery process, the digest
  process and the preference DMN. Each recipient gets an Instant e-mail, a Daily/Weekly digest or nothing, following
  Pega's precedence (Receive notifications off > case instance > case type > notification > default). The preference
  is checked again at digest time. Supply what a RAP never holds with `--supplement`: `notification_recipients`,
  `notification_preferences` (Pega database), `notification_digest` (platform job scheduler time and
  pyDaily/WeeklyEmailDigest layout), and `operators`.
- Notification (connector mapper only): the rule has no recipients (they are set on the Send Notification step or pxNotify call), so the
  task sends to process variable `<name>Recipients`, which the caller must fill. The sender follows Pega's standard
  lookup: the Notify account named after the work class group (longest class prefix), else `Default` (Default.Notify).
  Supply it with `--supplement` when the archive lacks it. A non-INSTANT default preference (digest) is reported, and
  so is a user's ability to opt out.

E-mail bodies: correspondence fragments (`<pega:include>`) are inlined, and the JSP Pega templates contain is translated
exactly when it uses the whitelisted subset (`scripts/connector_map_jsp.py`: property reads, `if/else` on emptiness/equality,
`<%= %>` output); other JSP stays unresolved. SendDiscreteMails=true becomes a sequential multi-instance (one mail per
recipient). Rules an archive references but does not contain (e-mail account, Pega built-in fragment, authentication
profile) can be supplied with `--supplement FILE` (another parser extract or a small JSON); the archive always wins and
every supplied value is labelled in the mapping.

Run the result on a real engine: `python <scripts>/c8run_runtime_test.py --mapping mapped/connector-mapping.json --c8run-dir <c8run>`
(deploys one process per task to Camunda 8 Run, local HTTP/HTTPS/SMTP stubs, checks every complete item completes).
Secrets on self-managed 8.9 (c8run): the connectors runtime reads them from environment variables with the prefix
`SECRET_` (secret `EMAIL_X_PASSWORD` -> variable `SECRET_EMAIL_X_PASSWORD`), and only secrets the task's own BPMN element
references (secret filter STRICT). Connector rules that data pages call but the archive lacks are listed in
`missing_connector_rules`.

Template versions, job types and allowed inputs per release come from `scripts/c8-connector-catalog.json`, built from the
`camunda/connectors` release tags (8.9.23, 8.10.9) by `scripts/c8_connector_catalog.py`. For another release run
`python <tools>/c8_connector_catalog.py --tags 8.9.x,8.10.x,8.11.x` (needs network). An input the target template does
not define is not written and is listed in `notes`.

## Camunda 7.24 (separate tool, separate code)

`scripts/c7_map_connectors.py` (+ `tools/c7map_*.py`) maps the same parser output to what a **Camunda 7.24** engine can run.
It shares no code with the Camunda 8 mapper. Camunda 7 has no connector catalog: it has Camunda Connect
(`http-connector`, `soap-http-connector`), external tasks, and the community extension camunda-platform-7-mail (`mail-send`).

Run: `python -I <tools>/c7_map_connectors.py parsed/integration-extract.json --out-dir mapped-c7` -> `c7-connector-mapping.json`,
`connectors-c7.bpmn`, `mail-config/<account>.properties`.

| Pega | Camunda 7.24 | match |
|---|---|---|
| Connect-REST / Connect-HTTP | `http-connector` (Groovy for URL encoding, credential headers, JSON payload, `request-config`) | one_to_one / partial |
| Connect-SOAP | `soap-http-connector` (envelope to copy by hand) | one_to_one |
| E-mail account + send step + correspondence | `mail-send` + generated `mail-config.properties` | one_to_one |
| Notification (e-mail channel) | `mail-send` | partial |
| Connect GenAI (Azure OpenAI / OpenAI) | `http-connector` to the provider's chat-completions API, strict JSON schema | partial |
| Connect-SQL, Kafka, MCP, JMS, MQ, File, Java, other GenAI providers ... | external task `pega.<kind>.<name>` with the Pega settings as inputs | no_ootb |

Camunda 7 facts the mapper relies on (read from source by `scripts/c7_connector_catalog.py` into `scripts/c7-connector-catalog.json`):
- 7.24 moved Connect to Apache HttpClient 5: `request-config` timeouts must be `Timeout` objects (a plain number fails with
  HTCL-02008 / ClassCastException), and the distributions relocate the class (`connectjar.org.apache.hc...`); the generated Groovy resolves both.
- `throw-http-error` is set so 4xx/5xx become errors; tasks are `asyncBefore` with `failedJobRetryTimeCycle` R3/PT30S.
- Credentials come from environment variables (Camunda 7 has no secrets store); `MAIL_CONFIG` takes a plain file path.
- camunda-platform-7-mail supports Camunda 7 >= 7.20.0 on Java 17; it reads ONE SMTP configuration per engine, so tasks for
  other Pega accounts are flagged.
- Validate on a real engine: `python <scripts>/validate_bpmn_camunda7.py mapped-c7/connectors-c7.bpmn --mapping mapped-c7/c7-connector-mapping.json`
  (Java 17 + Maven; embedded Camunda 7.24, both Connect packagings, HTTP and SMTP stubs).

## Hand-written specs (fallback)

- **Input:** plan items with `category: connector`, plus a JSON spec per connector (fields below). `parser_integration.py` writes `parsed/specs/connectors.json` with the decoded endpoint, auth profile name and timeout; HTTP method and auth type are not decoded (defaults GET / bearer, flagged in `_source.note`): confirm them on the Pega rule form.
- **Output per connector:** a disposition, a BPMN service-task fragment, the secrets to create, FEEL mapping to-dos, and (for gaps) the chosen alternative with its trade-off.

Spec fields: `type` (`rest|http|soap|sql|email|kafka|jms|mq|file|genai|other`), `name`, `url`, `method`, `auth` (`none|basic|bearer|oauth2`), `timeout_seconds`, `headers`, `body`, `result_variable`, `request_transform`, `response_transform` (text notes).

## Get the input from a Pega archive

If you have a RAP zip and no spec yet, use the shared tool (one copy for all skills, in the package-level `tools/` folder).
Locate it: `python ../pega-to-camunda-integration-migration/scripts/locate_tools.py --rap <RAP.zip> --out-dir parsed`
(prints a ready-to-run `command`; if it cannot find `tools/`, ask the user to copy it next to `skills/` or set `PEGA_CAMUNDA_TOOLS`).
Run `parser_integration.py <RAP.zip> --out-dir parsed --strict`, read `parsed/parse-report.json` first, then use `parsed/specs/connectors.json`.

## Mapping (Camunda 8 first)

| Pega | Camunda 8 | Camunda 7 | Confidence |
|---|---|---|---|
| Connect-REST / Connect-HTTP | REST outbound connector | External Task worker + HTTP client | high |
| Connect-SOAP | SOAP outbound connector | External Task worker (or camunda-connect SOAP, legacy) | high |
| Connect-SQL | SQL (JDBC) outbound connector, or worker | External Task + JDBC | medium |
| Email account + Correspondence + Notification | Email outbound connector (SMTP); SendGrid / Microsoft 365 as alternatives | External Task + JavaMail | high |
| Kafka config / data set | Kafka Producer connector | External Task + Kafka client | medium |
| Connect GenAI | AI Agent or provider connector, or REST to the provider | External Task + SDK | medium |
| Authentication profile | Connector auth block + secrets | worker config / secret store | medium |
| **Connect-JMS** | **No out-of-the-box connector.** Custom outbound connector, job worker with JMS client, or move to Kafka/RabbitMQ/SQS | worker + JMS client | low |
| **Connect-MQ** | **No out-of-the-box connector.** Custom connector/worker with IBM MQ JMS client, or Kafka Connect IBM MQ + Kafka connector | worker + MQ client | low |
| **Connect-File** | **No generic file/SFTP connector found.** Job worker, or cloud-storage connectors | worker | low |
| Java / EJB / .NET / CMIS / SAP / other | Job worker or custom connector | External Task | low |

Full connector catalog with inbound/outbound lists and alternatives: read `references/camunda-connector-catalog.md`
when a protocol is not in the table. Pega connector types, key settings and what each setting becomes: read
`references/pega-connector-types.md` when interpreting a rule form.

## Workflow (hand-written specs)

1. Write one spec per connector (fill only what you actually read from Pega; leave the rest out).
2. Generate: `python scripts/connector_to_bpmn.py parsed/specs/connectors.json --target c8` (a single object or a list) (`--format bpmn` prints only the fragment; `-` reads stdin).
   REST specs produce a full connector task with its real element-template id `io.camunda:http-json:1`; other protocols produce a job-worker task plus advice, because template ids differ per release.
3. Confirm template ids and property names in the element-template catalog of the user's Camunda version before committing.
4. Create the secrets named in the output; map Pega authentication-profile values into them. Never write secret values to files.
5. Re-express Pega request/response data transforms as FEEL: `ioMapping` for input, `resultVariable` / `resultExpression` for output.
6. Test against a stub endpoint: success, 4xx, 5xx, timeout. Check the retry/backoff and the incident or BPMN-error path against the Pega behavior.

## Gotchas

- Pega endpoint URLs are often **Global Resource Settings** (`=`-prefixed or `${...}`-style); resolve the real value per environment and move it to configuration, not into the BPMN.
- Pega auth profiles hold OAuth token state in the platform; in Camunda 8 the connector fetches tokens itself (client-credentials), so only client id/secret/endpoint/scope migrate.
- Connector secrets syntax differs by release: legacy `{{secrets.NAME}}`, newer docs describe `camunda.secrets.<name>`. Use the form the target version documents.
- SaaS may not run custom connector JARs; self-managed can mount them into the connectors runtime. Verify before choosing a custom connector.
- A Pega connector is invoked from an activity or data page and often does mapping and error handling around the call: migrate that logic too (FEEL mapping, error boundary events).
- `RULE-CONNECT-GENERATIVEAI` prompts contain business wording: copy it verbatim into the new prompt and keep field references.

## Files

- `scripts/map_connectors.py` (+ `tools/connector_map_*.py`, one module per connector type): deterministic mapping (`--help`).
- `scripts/c8_connector_catalog.py`, `scripts/c8-connector-catalog.json`: verified Camunda connector catalog per release.
- `scripts/c7_map_connectors.py` (+ `tools/c7map_*.py`), `scripts/c7_connector_catalog.py`, `scripts/c7-connector-catalog.json`: Camunda 7.24 mapping.
- `scripts/connector_to_bpmn.py`: fragment generator for hand-written specs (`--help` for flags and exit codes).
- `references/pega-connector-types.md`, `references/camunda-connector-catalog.md`.
