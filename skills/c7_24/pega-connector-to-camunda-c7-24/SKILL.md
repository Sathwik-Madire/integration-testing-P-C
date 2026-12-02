---
name: pega-connector-to-camunda-c7-24
description: Maps Pega outbound integrations - Connect-REST, Connect-SOAP, Connect-HTTP, Connect-SQL, Connect-JMS, Connect-MQ, Connect-File, Connect GenAI, Kafka, email accounts, correspondence and notifications, and authentication profiles - to what a Camunda 7.24 engine can run (Camunda Connect http-connector and soap-http-connector, mail-send, External Tasks), and generates BPMN service-task fragments. Use when migrating or designing outbound calls, API integrations, email or notification sending for Camunda 7.24, or when asked what replaces a Pega connector on Camunda 7, including gaps such as JMS, IBM MQ and SFTP.
compatibility: Python 3.9+ (standard library only) for tools/c7_24_tools/c7_24_map_connectors.py and scripts/connector_to_bpmn.py. Runtime validation needs Java 17 and Maven. Camunda 7.24.
metadata:
  version: "0.2.0"
  target: "Camunda 7.24"
---

# Pega connectors to Camunda 7.24

## Deterministic mapping (use this first)

`tools/c7_24_tools/c7_24_map_connectors.py` (+ `tools/c7_24_tools/c7_24_map_*.py`) maps every Pega outbound integration in a parsed archive to
what a **Camunda 7.24** engine can run. Camunda 7 has no connector catalog: it has Camunda Connect (`http-connector`,
`soap-http-connector`), external tasks, and the community extension camunda-platform-7-mail (`mail-send`). Same input, same output.

1. Locate the tools: `python ../../shared/pega-to-camunda-integration-migration/scripts/locate_tools.py --rap <RAP.zip>` (JSON has `parser`; the mapper is `tools/c7_24_tools/c7_24_map_connectors.py` next to it).
2. Parse: `python -I <tools>/parser_integration.py <RAP.zip> --out-dir parsed --strict`; read `parsed/parse-report.json` first.
3. Map: `python -I <tools>/c7_24_map_connectors.py parsed/integration-extract.json --out-dir mapped-c7`
   -> `c7-connector-mapping.json`, `connectors-c7.bpmn`, `mail-config/<account>.properties`.
4. Read `mapped-c7/c7-connector-mapping.json` and report every `unresolved` entry to the user (values the archive does not hold,
   e.g. an authentication profile that was not exported). Never invent them.

| Pega | Camunda 7.24 | match |
|---|---|---|
| Connect-REST / Connect-HTTP | `http-connector` (Groovy for URL encoding, credential headers, JSON payload, `request-config`) | one_to_one / partial |
| Connect-SOAP | `soap-http-connector` (envelope to copy by hand) | one_to_one |
| E-mail account + send step + correspondence | `mail-send` + generated `mail-config.properties` | one_to_one |
| Notification (e-mail channel) | `mail-send` | partial |
| Connect GenAI (Azure OpenAI / OpenAI) | `http-connector` to the provider's chat-completions API, strict JSON schema | partial |
| Connect-SQL, Kafka, MCP, JMS, MQ, File, Java, other GenAI providers ... | external task `pega.<kind>.<name>` with the Pega settings as inputs | no_ootb |

Camunda 7 facts the mapper relies on (read from source by `tools/c7_24_tools/c7_24_connector_catalog.py` into `tools/c7_24_tools/c7_24-connector-catalog.json`):
- 7.24 moved Connect to Apache HttpClient 5: `request-config` timeouts must be `Timeout` objects (a plain number fails with
  HTCL-02008 / ClassCastException), and the distributions relocate the class (`connectjar.org.apache.hc...`); the generated Groovy resolves both.
- `throw-http-error` is set so 4xx/5xx become errors; tasks are `asyncBefore` with `failedJobRetryTimeCycle` R3/PT30S.
- Credentials come from environment variables (Camunda 7 has no secrets store); `MAIL_CONFIG` takes a plain file path.
- camunda-platform-7-mail supports Camunda 7 >= 7.20.0 on Java 17; it reads ONE SMTP configuration per engine, so tasks for
  other Pega accounts are flagged.

Validate on a real engine: `python <scripts>/c7_24/validate_bpmn_camunda7.py mapped-c7/connectors-c7.bpmn --mapping mapped-c7/c7-connector-mapping.json`
(Java 17 + Maven; embedded Camunda 7.24, both Connect packagings, HTTP and SMTP stubs).
Tests of the mapper: `python <scripts>/c7_24/test_c7_24_map_connectors.py`.

## Hand-written specs (fallback)

- **Input:** plan items with `category: connector`, plus a JSON spec per connector (fields below). `parser_integration.py` writes `parsed/specs/connectors.json` with the decoded endpoint, auth profile name and timeout; HTTP method and auth type are not decoded (defaults GET / bearer, flagged in `_source.note`): confirm them on the Pega rule form.
- **Output per connector:** a disposition, a BPMN External Task fragment, the credentials to provide, mapping to-dos, and (for gaps) the chosen alternative with its trade-off.

Spec fields: `type` (`rest|http|soap|sql|email|kafka|jms|mq|file|genai|other`), `name`, `url`, `method`, `auth` (`none|basic|bearer|oauth2`), `timeout_seconds`, `headers`, `body`, `result_variable`, `request_transform`, `response_transform` (text notes).

## Get the input from a Pega archive

If you have a RAP zip and no spec yet, use the shared tool (one copy for all skills, in the package-level `tools/` folder).
Locate it: `python ../../shared/pega-to-camunda-integration-migration/scripts/locate_tools.py --rap <RAP.zip> --out-dir parsed`
(prints a ready-to-run `command`; if it cannot find `tools/`, ask the user to copy it next to `skills/` or set `PEGA_CAMUNDA_TOOLS`).
Run `parser_integration.py <RAP.zip> --out-dir parsed --strict`, read `parsed/parse-report.json` first, then use `parsed/specs/connectors.json`.

## Mapping (hand-written specs)

| Pega | Camunda 7.24 | Confidence |
|---|---|---|
| Connect-REST / Connect-HTTP | `http-connector`, or External Task worker + HTTP client | high |
| Connect-SOAP | `soap-http-connector`, or External Task worker | high |
| Connect-SQL | External Task + JDBC | medium |
| Email account + Correspondence + Notification | `mail-send`, or External Task + JavaMail | high |
| Kafka config / data set | External Task + Kafka client | medium |
| Connect GenAI | `http-connector` to the provider, or External Task + SDK | medium |
| Authentication profile | worker config / environment variables / secret store | medium |
| **Connect-JMS** | **No connector.** External Task worker + JMS client | low |
| **Connect-MQ** | **No connector.** External Task worker + IBM MQ JMS client (you supply the JAR) | low |
| **Connect-File** | **No file/SFTP connector.** External Task worker | low |
| Java / EJB / .NET / CMIS / SAP / other | External Task worker | low |

Alternatives and building blocks: read `references/camunda-connector-catalog.md` when a protocol is not in the table.
Pega connector types, key settings and what each setting becomes: read `references/pega-connector-types.md` when interpreting a rule form.

## Workflow (hand-written specs)

1. Write one spec per connector (fill only what you actually read from Pega; leave the rest out).
2. Generate: `python scripts/connector_to_bpmn.py parsed/specs/connectors.json` (a single object or a list) (`--format bpmn` prints only the fragment; `-` reads stdin).
   Every type produces an External Task service task (`camunda:type="external"`, topic `pega.<type>.<name>`) plus a note.
3. Implement each topic as an External Task worker, or replace the task with a Camunda Connect `http-connector` / `soap-http-connector` / `mail-send` where the table says so.
4. Provide credentials through environment variables or your secret store. Never write secret values to files.
5. Re-express Pega request/response data transforms in the worker, or as input/output parameter mappings (JUEL or script).
6. Test against a stub endpoint: success, 4xx, 5xx, timeout. Check retries (`failedJobRetryTimeCycle`) and the incident or BPMN-error path against the Pega behavior.

## Gotchas

- Pega endpoint URLs are often **Global Resource Settings** (`=`-prefixed or `${...}`-style); resolve the real value per environment and move it to configuration, not into the BPMN.
- Pega auth profiles hold OAuth token state in the platform; on Camunda 7 the worker or Groovy script must fetch tokens itself, so only client id/secret/endpoint/scope migrate.
- `request-config` timeouts on 7.24 must be `Timeout` objects, not numbers (see above).
- camunda-platform-7-mail reads one SMTP configuration per engine: a second Pega e-mail account needs a worker or a second engine.
- A Pega connector is invoked from an activity or data page and often does mapping and error handling around the call: migrate that logic too (input/output mappings, error boundary events).
- `RULE-CONNECT-GENERATIVEAI` prompts contain business wording: copy it verbatim into the new prompt and keep field references.

## Files

- `tools/c7_24_tools/c7_24_map_connectors.py` (+ `tools/c7_24_tools/c7_24_map_*.py`): deterministic mapping (`--help`).
- `tools/c7_24_tools/c7_24_connector_catalog.py`, `tools/c7_24_tools/c7_24-connector-catalog.json`: verified Camunda 7.24 facts.
- `scripts/connector_to_bpmn.py`: fragment generator for hand-written specs (`--help` for flags and exit codes).
- `references/pega-connector-types.md`, `references/camunda-connector-catalog.md`.
