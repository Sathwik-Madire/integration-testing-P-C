# Chat behavior (every engine)

One way of talking to the person in every pipeline: Camunda 8, Camunda 7, Kogito, Temporal, Pega to Camunda 8 and Pega to Camunda 7, and the Camunda 7 to 8 migration. Studio gives it to every run as `STUDIO_STYLE` (`apps/studio/server/src/runner.ts`, text in `apps/studio/shared/choice.ts` as `CHOICE_FORMAT` and `CHOICE_CLOSING`), and reads it back as buttons (`parseChoices`). The reference behavior is the Camunda 8 pipeline; no engine words it differently.

## Asking

- **One question per message.** Never a list of questions. A planning interview follows `.claude/standards/plan-interview.md` (number, question, why it matters, options, recommendation with its best practice).
- **Options as lettered lines**, each with its trade-off: `A. ...`, `B. ...`. Mark your own pick with `(recommended)` and give the reason in a sentence. There is always one recommendation.
- **End with the closing sentence**: `You can answer with a choice, or say "recommended".` Studio turns the options into buttons, the recommended one first, plus "Use the recommendation".
- **Then stop.** No other tool call and no further question in the same message. A reply of "continue", "yes", "ok" or "recommended" accepts your recommendation.
- Never answer for the person, and never treat silence as an answer.

## Approving

A document waiting for approval is approved with the **Approve** button for that exact version. Say which document is ready for review and what happens next. Never ask the person to type "approve", and never treat typed text as an approval: typed text is a change request for the pending version.

## Reporting

Warm, plain, short. Say what was done and what comes next. No commands, file paths, tool names or stage ids in what the person reads. The migration and Pega pipelines use the same rules; they only differ in their stages.

## Where it is enforced

- `apps/studio/shared/choice.ts`: the shared wording and the parser (tests: `server/test/run-outcome.test.ts`, `web/src/lib/choice.test.ts`).
- `apps/studio/server/src/runner.ts`: `STUDIO_STYLE` carries it into every run.
- A skill must not word these rules differently; it refers to this file.
