---
name: pega-service-email-to-springboot
description: Use when a Pega Service-Email rule with its Email Listener and Email Account (inbound mail that runs a service activity and replies from a Response tab) has to be migrated to a Spring Boot backend that runs its logic on Camunda 8.9, or when asked to generate, extend or debug that mail poller. Reads the parser output of any RAP archive, so every Service-Email rule found in it is covered.
compatibility: Python 3.9+ (scripts, standard library only). To build the generated project - Java 17+, Maven 3.9+, network to Maven Central. To run it - Camunda 8.9 (for example c8run) and an IMAP mailbox plus an SMTP server for the replies.
metadata:
  version: "0.1.0"
  target: "Camunda 8.9.x, Spring Boot 4.0.x, camunda-spring-boot-starter 8.9.x, Jakarta Mail (Angus) via spring-boot-starter-mail"
---

# Pega Service-Email to Spring Boot on Camunda 8.9

A Pega Service-Email rule runs when its **Email Listener** (a poller on an Email Account) hands it a message: the Request tab maps header
fields and the body to clipboard properties, the service activity runs, and the Response tab sends a reply. The migration is a Spring Boot
app that polls the same IMAP mailbox, starts a Camunda process per message, waits for it and replies. The activity becomes a job worker.

## What is deterministic and what you write

| Deterministic (scripts, do not improvise) | Dynamic (you write, with the user) |
|---|---|
| Mailbox settings: host, port, SSL, folder, latency, max messages, max processing time, threads, keep-on-server | What the Pega activity does: the `@JobWorker` body |
| Request tab: header and body rows to process variables, activity parameters | The booleans of the Pega `when` rules (the activity returns them) |
| Response conditions in their stored order, message type, who gets the reply | The reply text (Pega HTML Stream rules are not in a RAP) |
| Poller, parser, reply sender, process id, job type, tests | POP3, DSN data, custom headers, encryption: not generated |

## Workflow

1. **Spec.** Get `integration-extract.json` from `parser_integration.py` (shared tool in `tools/`; locate it with
   `python ../pega-to-camunda-integration-migration/scripts/locate_tools.py`). Then
   `python scripts/service_email_spec.py parsed/integration-extract.json --out service-email-spec.json`.
   Read `unresolved` and `notes` of every service first.
2. **Decide with the user** (ask, do not assume): Java package, the reply text per response condition, where the mailbox password comes
   from, whether processed mail is deleted or kept (the generated default follows `Keep messages on server`), who gets replies.
3. **Generate.** `python scripts/gen_springboot_email.py service-email-spec.json --out-dir <project> --java-package <pkg>`.
   With several Service-Email rules each gets its own sub-folder (one mailbox per project).
4. **Write the activity.** In `worker/EmailWorkers.java` implement the activity (ask for its steps), return a `Map` with one boolean per
   `when` rule (`OrderCreated` for rule `OrderCreated`) and, if the text is not in `application.yml`, `replySubject` / `replyBody`.
   If the steps are not available, do not invent them: leave the stub and say that every message then fails (no reply, left on the server).
5. **Verify.** `mvn verify` (compiles on Spring Boot 4, runs the generated GreenMail tests: a real IMAP and SMTP server in memory), then
   start Camunda and the app with `PEGA_EMAIL_PASSWORD` set and send a real message; compare the reply with what Pega sent.

## Rules for the code you write

- Keep the generated mapping, process id and job type unless the user asks; regenerate instead of hand-editing `EmailMapping`.
- Put logic in the worker, never in the poller. Never put passwords in `application.yml`; use `PEGA_EMAIL_PASSWORD` / `PEGA_SMTP_PASSWORD`.
- Report every assumption you make for an `unresolved` item.

**Activity logic.** Add `--activities parsed/integration-extract.json` to `scripts/gen_springboot_email.py` and the Pega activity steps (converted, hook, not converted) become the job worker instead of a stub; see the `pega-activity-to-code` skill for what is converted and how to register hooks. Report the counts from `activity-conversion.json` to the user.

## Behaviour that is a choice of this project (the Pega pages read do not state it)

- After a message is processed: `Keep messages on server = false` deletes it, `true` marks it read. A message whose process failed is
  marked read and logged (never retried forever) and stays on the server.
- The reply goes to the sender (`From`), with `In-Reply-To`, `References` and `Auto-Submitted: auto-replied`; no reply to a message that is
  itself automatic (`Auto-Submitted`) or comes from the listener's own address.
- Reply text: the worker's `replySubject` / `replyBody`, else `pega.email.responses.<condition key>.subject/body`; with neither, no reply
  is sent and a warning is logged. Reply type is text/plain unless `html: true`.
- `Handle HTML content` (As HTML attachment / Inline - prefer text / Inline - prefer HTML): the stored value of a rule (`inline`) is not
  mapped to those labels in any page read; the default is prefer text, set `pega.email.html-handling` to `PREFER_HTML` if the rule form says so.
- Attachments are saved under `pega.email.attachment-dir` and passed as `attachments` (name, content type, size, path), not as bytes.

## Gotchas (verified on Camunda 8.9.29)

- **Spring Boot 4.0, not 3.x**, and the **httpclient5 5.6.5 / httpcore5 5.4.4** override in the pom (the Camunda client calls a method
  Boot's pinned 5.5.x lacks): both are in the pom template; for another Camunda patch version read them from `camunda-client-java-<version>.pom`.
- Process variables are JSON: dates are ISO text, numbers come back from the engine as `Integer` or `Long`: compare as `Number`.
- No worker answering and a job that fails to an incident both end as a timeout (`PEGA_EMAIL_PROCESS_TIMEOUT`, default the listener's maximum processing time).
- The app has no web server: it stays alive through the scheduler. IMAP only (a POP3 account is reported); Gmail and similar need an app
  password or OAuth, which the generated code does not handle.
- The poller reads UNSEEN messages: a message someone already read in a mail client is not processed.

## Files

- `scripts/service_email_spec.py`, `scripts/gen_springboot_email.py` (`--help` for flags and exit codes). `assets/templates/` - the project parts.
- `references/pega-service-email-model.md` - what the rule, listener and account store and what each does.
  `references/springboot-email.md` - design, versions, measured behaviour.
