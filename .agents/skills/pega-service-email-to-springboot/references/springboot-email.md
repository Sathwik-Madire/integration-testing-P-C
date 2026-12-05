# Spring Boot + Camunda 8.9 design notes for the email service (verified on c8run 8.9.29 with GreenMail)

## Contents
1. Versions and build
2. Design
3. Measured behaviour
4. Alternatives

## 1. Versions and build
- `io.camunda:camunda-spring-boot-starter:8.9.29` is built on Spring Boot **4.0.9**: parent `spring-boot-starter-parent:4.0.9`, `spring-boot-starter-mail`
  (Jakarta Mail with Angus Mail 2.0.5 from the BOM), tests with `spring-boot-starter-test` and `com.icegreen:greenmail-junit5` (2.1.x, in memory IMAP/SMTP).
- Override `httpclient5.version` 5.6.5 and `httpcore5.version` 5.4.4 (the Camunda client needs them; Boot's BOM pins older ones and the app fails at start).
- Client call: `camundaClient.newCreateInstanceCommand().bpmnProcessId(id).latestVersion().variables(map).withResult().fetchVariables(names).requestTimeout(d).send().join()`.

## 2. Design
- `ImapPoller` (`@Scheduled(fixedDelay = latency)`): IMAP(S) store, folder READ_WRITE, search UNSEEN, at most `max-messages`, a fixed thread pool of `threads`,
  `max-processing-time` per message; flags are set after processing (DELETED for keep=false, else SEEN; a failed message gets SEEN) and the folder is closed with expunge.
- `EmailParser`: walks MIME parts; text and HTML bodies concatenated per type; one body chosen by `html-handling`; attachments (disposition attachment, a filename,
  or message/rfc822) saved under `attachment-dir/<message-id>/`.
- `EmailService`: variables = activity parameters + `messageId` + the Request-tab rows + body + `attachments`; the process runs; the first response rule that holds
  (a `when` rule whose boolean result variable is true, or the default) decides the reply; a failed process uses the service-error rule if the Pega rule has one.
- `ReplySender`: `JavaMailSender` (`spring.mail.*`), reply to the sender with `In-Reply-To` / `References`, `Auto-Submitted: auto-replied`.
- Configuration is `pega.email.*` (a record, `@ConfigurationPropertiesScan`); every connection setting has a `PEGA_EMAIL_*` / `PEGA_SMTP_*` environment override and
  the passwords have none.

## 3. Measured behaviour (live: GreenMail standalone, c8run 8.9.29, the real HSBC Service-Email rule)
| Case | Result |
|---|---|
| Message with attachment, activity succeeds | process instance on c8run with the mapped variables and `organization=Truviq`-style activity parameters; reply with `In-Reply-To`; original deleted; attachment saved |
| Activity throws | no success reply, message stays (marked read), not retried on the next poll |
| `Auto-Submitted` message | processed and deleted, no reply |
| IMAP unreachable | the poll logs an error and tries again after the latency |
A message without a `Message-ID` header gets no `In-Reply-To` (nothing to reference).

## 4. Alternatives
- **No Spring Boot code:** the inbound Email connector of Camunda 8.9 (IMAP only; message start event; variables messageId, fromAddress, headers, subject, size,
  plainTextBody, htmlBody, attachments, receivedDateTime; post-processing: move, delete, mark read) when no reply logic, parallelism or message limits are needed.
  See `pega-service-to-camunda`. This skill exists for the cases that need the Pega listener settings and the Response tab behaviour.
- **Camunda 7:** the community `camunda-platform-7-mail` extension (`mail-poll`, `MailNotificationService`) or a poller like this one starting the process by message.
