# Intake, prefill and time (all engines)

Generic defaults; decided from the sources, never from a project name.

## 1. How a case starts

Find in the sources how work arrives (email, portal, system message, file, person). The BPMN starts from that channel; a start form is only a recorded fallback for what the channel cannot give.

| Arrives by | Camunda 7 | Camunda 8 |
|---|---|---|
| Email | timer start event, `mail-poll` connector (mail delegate over IMAP when community extensions are not allowed), one case per mail with sender, subject, body, attachments as variables | email inbound connector start event (`camunda-connectors`: `c8ctl element-template search email`) |
| REST, webhook, system | message start event plus backend endpoint | webhook or REST inbound connector |
| File drop, SFTP, batch | timer start plus delegate or external task | timer start plus worker or connector |
| A mail, message or file that arrives **during** a case and completes a task (a reply, an approval, a document) | intermediate message catch event or receive task, correlated on the case reference found in the mail (`mail-poll` then correlate the message) | message catch event with an inbound connector correlation key |
| A person | start form | start form |

- Email source and no recorded choice: ask in the interview (recommend the mail connector, a delegate if community extensions are not allowed). Never fall back to manual entry silently; no Studio choice is not "no mail".
- A delegate or worker extracts the fields (reference, names, amounts, dates) with a stated contract: where each is read from and what happens when missing (a task asking only for the missing fields). An unreadable attachment is an open question, never a guess.
- A mailbox reader touches only claims: it selects unread mails whose subject starts with a fixed, configurable prefix (a setting with a default taken from the source, for example the case type) and leaves every other mail unread, untouched and unanswered. Reading all unread mail is allowed only for a mailbox used for claims alone, and the plan says so. A test with a non-claim mail in the mailbox proves it.
- Mailbox settings come from env variable NAMES in `<slug>-required-env.json`. A processed mail is marked or moved and the case is keyed on the message id, so a re-poll starts no second case.

## 2. Forms pull what they can

Classify every form field before writing the form: **prefilled** (already a process variable from intake, an earlier task or a lookup by key; the field `key` equals the variable name; read-only unless the source lets the person correct it), **looked up** (a service step before the task loads it), **person-entered** (only a person knows it), **choice list** (options from a variable, not typed).

- Never ask for what is already a variable. Each form has a Prefilled from column (variable and the step that sets it); each variable has a named writer.
- A failed lookup leaves the field empty and editable; the process goes on.

## 3. Time is IST

Default for every project, fixed, not asked, not read from the browser: India Standard Time (`Asia/Kolkata`, UTC+5:30). The backend stores and sends UTC instants; every screen, email, report and log line a person reads formats them with an explicit `timeZone` and the label "IST". Only a source that names another business zone overrides it, recorded in Decisions.

- Wall-clock rules (cut-offs, business hours, timers) use IST; a fixed duration is elapsed time and needs no zone.
- Show the case or task creation time wherever the case is shown, from the engine's creation time.
- The frontend test formats a fixed instant and expects the exact IST text.

## 4. E-mail addresses and mail credentials

- Every e-mail field (form, API, mail reader, setting) accepts only a valid address: `name@domain.tld`, no spaces or display name, no empty, leading or doubled dot in the name, domain labels starting and ending with a letter or digit, a top-level domain of letters (gmail.com, company.co.in). One rule in the backend, the same in the frontend, a test with good and bad addresses. A mail that states an invalid address leaves the field empty for the person; nothing is guessed.
- Settings that hold an address (names ending `_EMAIL`, `MAIL_FROM`, `MAIL_USERNAME`) are checked by Studio when saved.
- So a mail step never stops the case for a missing credential, each mail setting in `<slug>-required-env.json` has `howToGet` that works for the provider: for Gmail, SMTP `smtp.gmail.com` port 587, IMAP `imap.gmail.com` port 993, 2-Step Verification and an App password (not the normal password), IMAP turned on, and a sender equal to the account. Names only; the person types values in Studio's Settings button.

## 5. Before approval

The stage summary states: how each process starts and the source evidence, prefilled and editable field counts per user task, and where IST times appear. A form start despite another named channel, or an all-editable form despite held data, is not ready for approval.
