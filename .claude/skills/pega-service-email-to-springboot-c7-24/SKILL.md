---
name: pega-service-email-to-springboot-c7-24
description: Use when a Pega Service-Email rule with its Email Listener and Email Account (inbound mail that runs a service activity) has to be migrated to Camunda 7.24 as a Spring Boot mailbox poller that starts a process through the engine REST API, or when asked to generate, extend or debug that poller. Reads the parser output of any RAP archive, so every Service-Email rule found in it is covered.
compatibility: Python 3.9+ (scripts, standard library only). To build the generated project - Java 17+, Maven 3.9+, network to Maven Central. To run it - Camunda 7.24 with the REST API (for example Camunda Run, start.bat --rest) and an IMAP mailbox.
metadata:
  version: "0.1.0"
  target: "Camunda 7.24.x"
license: Proprietary
---

# Pega Service-Email to Spring Boot on Camunda 7.24

A Pega **Email Listener** polls an Email Account folder and hands each message to a **Service-Email** rule: the Request tab maps header fields and the body to
the clipboard, the service activity runs. Camunda 7 has no inbound mail connector, so the migration is a small Spring Boot app: it polls the same IMAP folder,
starts one process per mail through the engine REST API, and an external task handler (worker), subscribed with the official Camunda 7.24 Spring Boot starter, runs the converted activity. Same pattern as the Kafka consumer of
`pega-queue-processor-to-camunda-c7-24`.

## What is deterministic and what you write

| Deterministic (scripts, do not improvise) | Dynamic (you write, with the user) |
|---|---|
| Listener fields: folder, latency, max messages, max processing time, threads, keep on server, blocked, size limit | What a Pega activity does when the archive does not hold it, and hooks for steps that need one |
| Request tab: header and body rows to process variables, activity parameters | Replies (Response tab): the poller does not wait for the process |
| Business key from the Message-ID, duplicate check, start through REST, acknowledge after acceptance, error folder, backoff | Where the mailbox password and the engine credentials come from |
| BPMN (message start event, external task, history time to live), external task handler (worker), unit tests | POP3, DSN, forwarding, XML/SOAP formats: not generated (reported) |

## Workflow

1. **Spec.** `integration-extract.json` comes from `../../shared/pega-to-camunda-integration-migration/scripts/parser_integration.py`. Then
   `python scripts/c7_24_service_email_spec.py parsed/integration-extract.json --out service-email-spec.json`. Read `unresolved` and `notes` of every service first;
   fields marked `unverified_fields` come from stored property names no export confirmed.
2. **Decide with the user** (ask): Java package, where `PEGA_EMAIL_PASSWORD` and `ENGINE_REST_USER`/`ENGINE_REST_PASSWORD` come from, keep or delete processed mail, the error folder name,
   message start (`POST /message`, default) or `process-definition/key/{key}/start`.
3. **Generate.** `python scripts/c7_24_gen_springboot_email.py service-email-spec.json --out-dir <project> --java-package <pkg> --activities parsed/integration-extract.json`.
   Several Service-Email rules: each gets its own sub-folder (one mailbox per project). Without `--activities` the external task handler (worker) is a stub that fails closed.
4. **Deploy and run.** Deploy `bpmn/<process>.bpmn` (Camunda Run: `configuration/resources`, or `POST /engine-rest/deployment/create`), `mvn verify` (runs the GreenMail tests),
   `java -jar target/*.jar` with `PEGA_EMAIL_PASSWORD`, `ENGINE_REST_URL`.
5. **Verify.** `python scripts/c7_24/test_service_email_springboot_c7_24.py` (offline) and `python scripts/c7_24/c7_24_springboot_email_test.py` (live: Camunda Run 7.24 and GreenMail).

## Behaviour (what the generated poller guarantees)

- **Acknowledge after acceptance.** A mail is deleted (keep messages on server = false) or marked read only after the engine accepted the start, or already knows the mail.
  Bodies are read with IMAP peek, so reading never marks a mail read.
- **Engine down or refusing loses nothing.** The mail stays unread and is retried after `pega.email.retry-backoff` (default 5, 30, 60, 90 s, the last repeats; unverified Pega listener behaviour).
- **Once per mail.** Business key = hash of the Message-ID; an in-memory window plus runtime and history queries stop a redelivered or duplicated mail from starting twice.
  A mail without Message-ID is keyed by from, date, subject and body.
- **Malformed mail never blocks.** Unreadable MIME, no From, no content, or larger than `max-size-kb`: copied to `pega.email.error-folder` (created if missing), then deleted from the folder.
- **Listener fields.** `folder`, `latency`, `max-messages` per pass, `max-processing-time` per mail, `threads`; `blocked=true` -> `pega.email.enabled=false`: nothing is read or started.
  Host, port, SSL and user come from the Email Account; the password never (`PEGA_EMAIL_PASSWORD`).
- **Activity.** The external task handler (worker) (topic `pega.activity.<Activity>`, `@ExternalTaskSubscription` on a class implementing `ExternalTaskHandler`, settings in `camunda.bpm.client.*`) runs the converted activity (copy of the activity converter in this skill: `scripts/c7_24_activity_java.py`,
  `scripts/activity_gen.py`, `scripts/java_runtime/`). Steps that are hooks need a `PegaHooksCustomizer` bean; a step that is not converted, or an activity not in the archive,
  fails closed: an incident at once, nothing guessed. Properties the activity sets become process variables.

## Rules for the code you write

- Keep the generated mapping, process key, message name and topic; regenerate instead of hand-editing `EmailMapping`.
- Put activity logic in hooks or the handler, never in the poller. Never put passwords in `application.yml`.
- Message names must be unique across deployed definitions: the generated one is `pega.email.<package>.<class>.<method>`.
- Report every assumption you make for an `unresolved` item.

## Gotchas

- The Run engine with an in-memory H2 database loses deployments (and history) on restart: redeploy; until then the engine answers 400 and the mails wait.
- Dependency `org.camunda.bpm.springboot:camunda-bpm-spring-boot-starter-external-task-client:7.24.0` (Java 17; Spring Boot 3.5.5 = `version.spring-boot` of camunda-parent 7.24.0, and the pom uses it). The pom also keeps `jakarta.xml.bind-api` and `jaxb-runtime`.
- Client settings: `camunda.bpm.client.base-url`, `lock-duration`, `max-tasks`, `async-response-timeout`; Basic auth: env `ENGINE_REST_USER`/`ENGINE_REST_PASSWORD` feed both the REST start client and (via the `EngineAuthConfig` `ClientRequestInterceptor` bean, only when the user is set) the external task client; never in a file.
- No web server: `spring.main.keep-alive=true` keeps the JVM up.
- The poller reads UNSEEN mail: a mail someone already read in a mail client is not processed.
- History cleanup (`historyTimeToLive`) ends the duplicate protection of old mail; keep it longer than any redelivery window.
- Response tab replies are not sent (the process is started, not awaited). `Handle HTML content` stored values are unmapped (`inline`): default prefer text, set `pega.email.html-handling`.

## Files

- `scripts/c7_24_service_email_spec.py`, `scripts/c7_24_gen_springboot_email.py` (`--help` for flags and exit codes); `scripts/templates/` the project parts;
  `scripts/data/service_email_fields.json` the lookup tables (documented Pega fields, each tagged doc or unverified).
- `references/pega-service-email-model.md` what the rule, listener and account store; `references/springboot-email-c7-24.md` design, versions, differences from Camunda 8.
