# Design notes: Spring Boot mailbox poller for Camunda 7.24

## Contents
1. Versions and build
2. Design
3. Field handling (data/service_email_fields.json)
4. Measured behaviour
5. Differences from the Camunda 8 skill

## 1. Versions and build
- Spring Boot parent 3.5.5 (the version Camunda 7.24 is built for), Java 17. No Camunda engine library: the engine is reached through its REST API
  (`/engine-rest`), so the same app serves Camunda Run, a Spring Boot embedded engine or a shared engine.
- `org.camunda.bpm.springboot:camunda-bpm-spring-boot-starter-external-task-client:7.24.0` (official, Java 17, Spring Boot 3.5.5 per camunda-parent 7.24.0) runs the activity; `jakarta.xml.bind-api` and `org.glassfish.jaxb:jaxb-runtime` stay in the pom. Settings: `camunda.bpm.client.base-url`, `lock-duration`, `max-tasks`, `async-response-timeout`, and HTTP Basic through the `EngineAuthConfig` interceptor bean (env `ENGINE_REST_USER`/`ENGINE_REST_PASSWORD`, shared with the REST start client; unset = no Authorization header).
- Mail: `org.eclipse.angus:angus-mail` (Jakarta Mail). Tests: `greenmail-junit5` (in-memory IMAP).
- IMAP is read with `mail.imap.peek=true`: reading a body must not set the `\Seen` flag, otherwise a mail the engine did not accept would look processed and be lost.

## 2. Design
- `MailPoller` (`@Scheduled(fixedDelay = latency)`): IMAP(S), folder READ_WRITE, search UNSEEN, at most `max-messages`, a pool of `threads`, `max-processing-time` per mail.
- Order of events per mail: parse -> `EmailService.handle` (duplicate check, then start through the REST API) -> only then DELETED (keep=false) or SEEN (keep=true).
- A mail the engine did not take (connection refused, 4xx/5xx, timeout) is not touched; it waits `retry-backoff` (list, last value repeats) and is tried again. Nothing is lost while the engine is down.
- Malformed mail (not parsable, no From, no content, over `max-size-kb`) is copied to `error-folder` (created if missing) and then deleted: it never blocks the mailbox.
- Business key = `mail-` + first 40 hex of SHA-256 of the Message-ID (without `<>`); without a Message-ID: hash of from, date, subject and body.
  Duplicate check: in-memory window, then `GET /process-instance/count?businessKey=` and `GET /history/process-instance/count?processInstanceBusinessKey=`.
  A mail whose history was cleaned (history time to live) and that is delivered again later starts again: keep the TTL longer than any redelivery window.
- Start: `POST /message` with the message start event name `pega.email.<package>.<class>.<method>` (unique per service) or `POST /process-definition/key/{key}/start`.
  Variables are typed Strings; attachments are described as JSON text (no Spin needed).
- BPMN: message start event -> external service task `pega.activity.<Activity>` -> end; `camunda:historyTimeToLive` (default P30D).
- `EmailWorkers`: external task handler (worker): `@ExternalTaskSubscription("<topic>")` on a bean implementing `ExternalTaskHandler.execute(ExternalTask, ExternalTaskService)`; the engine never decrements retries, so it calls `handleFailure(task, message, details, retries-1, retryTimeout)`. The converted activity (`--activities`) runs on a PegaClipboard filled from the mapped variables; its top-level
  properties (except the mapped pages) come back as process variables. Retries 3 with a wait, then an incident. `NotConverted` / unimplemented activity: incident at once (fail closed).
- Blocked listener: `pega.email.enabled=false`; the poller bean does not exist, nothing is read.

## 3. Field handling
All lookup tables are in `scripts/data/service_email_fields.json` with a `status` of `doc` (Pega help v7.1 / v7.2 / v8.2) or `unverified`:
header names, response condition kinds, listener properties (with the documented minimum of 1 for Maximum number of messages, Maximum processing time
and threads), flags that are reported but not generated (DSN, Forward unprocessed emails, Send email as, Requestor user ID), message formats (Text / XML / SOAP),
startup options, Data Options, default ports (IMAP 143 / 993, POP3 110 / 995), the retry backoff (5, 30, 60, 90 s, unverified). Stored property names of the
Process tab and of forwarding are not in any export read: candidates are tried in order and the field is listed under `unverified_fields` in the spec.
Not documented by Pega and therefore a choice of this skill: what happens to a mail after processing, the Message-ID (the Request tab has no such row).

## 4. Measured behaviour
Live on Camunda Run 7.24.0 with GreenMail 2.1.16: see `scripts/c7_24/c7_24_springboot_email_test.py` (arrival, duplicate, malformed, engine down, blocked).

## 5. Differences from the Camunda 8 skill
- No reply: the process is started, not awaited (the REST start returns when the engine accepted it). The Response tab is recorded in the spec; replying is a task of the process.
- No `@JobWorker`; an external task handler (worker) with the official starter. No SMTP dependency.
- Duplicate protection and error folder are new (C8 marks a failed mail read and never retries it).
