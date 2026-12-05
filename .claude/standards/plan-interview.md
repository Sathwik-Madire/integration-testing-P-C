# Planning interview

Binds every plan and design document stage of every pipeline: Camunda 8, Camunda 7, Pega to Camunda 8 and Kogito (`implementation-plan`, `backend-plan`, `db-design`), Pega to Camunda 7 (`mapping`, `backend-plan`, `db-design`), Temporal (`implementation-plan`, `worker-plan`, `db-design`), the Camunda 7 to 8 migration (`assessment`, `code-plan`) and the Pega implementation plan (in the Pega project). Each stage has its own ledger (`--stage <stage>`). The plan is written **after** the person has decided every open point, never before. A plan that ends in "questions for you" is a draft, not a plan, and it is not registered.

The engine enforces it: `engine.js new-version` for each of these stages is refused until `.claude/skills/orkest-core/scripts/plan_interview.py complete` succeeds, which needs every question answered or put off by the person. The exceptions are a project that was started before this rule existed (its state lists only the stages it was started with), and a `db-design` stage skipped because the project has no persistence.

Once Studio's key is installed, `answer` and `defer` accept only a quote found inside a message Studio signed (the whole reply, or one whole sentence of at least three words; a piece of a sentence can mean the opposite), `--answer` must be written out, `--chat` is ignored, and `engine.js new-version` and `approve` re-check every recorded quote. Signed approvals are verified only inside the protected environment (its system key is root-owned); Studio refuses unprotected runs unless the person allows them in Settings (local development only), and on a computer without the protected environment the agent can still choose the key folder.

A project handed over from Pega is another exception: its approved Pega plan, with the person's interview ledger, is registered by Studio as the approved `implementation-plan` v1 before the agent starts, so the Camunda Stage 1 interview is not run again (see "Handed over from Pega" in `.claude/skills/camunda-e2e-pipeline/references/stage-1-plan.md`). Later stages follow this standard as usual.

## Later stages: ask only what is still open

At `backend-plan`, `worker-plan`, `db-design` and `code-plan` the first plan, the models and the graph have already settled most decisions. Read them, ask only what they leave open (typically a few questions, often none: then run `complete --reason "<what settles every decision>"`), and never re-ask a question an earlier stage's ledger answered; carry that answer into the plan as a finding with its source.

## 1. Find the questions before you draft

Read the sources once (graph slices, the inventory, the person's documents and screens) and list what a competent engineer could not decide alone. Typical places:

- the graph's open questions (blocking and not), and anything low-confidence, unverified or in conflict between the export, the screens and the documentation;
- the rows of the security-preflight "Decide in the plan" table;
- a clash between an organization rule and the requirements;
- choices the sources leave open: who signs in and with what roles, where data is kept and for how long, connector or custom worker for an integration, timers and deadlines, what happens when a step fails, volumes and availability;
- migration decisions (the assessment's `D-n` items), incomplete input, and what to do with each blocker.

Do not ask what the sources already settle: state it in the plan as a finding with its source. Merge questions only when they genuinely share one answer. Never cap or limit the number of questions—ask as many questions as needed until every open, ambiguous, or undecoded point is settled.

## 2. Register each question with a recommendation

```
python .claude/skills/orkest-core/scripts/plan_interview.py add --project projects/<slug> --stage <stage> --id Q1 --topic "<short topic>" \
  --question "<plain-language question>" --why "<what in the plan or the build depends on it>" \
  --option "<choice and its trade-off>" --option "<another>" \
  --recommended "<the choice you advise>" --best-practice "<the practice behind the advice, one or two sentences>" [--blocking] --source "<graph node, file or passage>"
```

The best practice must be a real one, from the Camunda documentation, an Orkest standard or established engineering practice, and say why it fits this project. Never invent a rule, a number or a quotation. `--blocking` marks a question the plan cannot be written without.

## 3. Ask one question at a time, then stop

Run `plan_interview.py next` and put exactly that question to the person in friendly language, with: its number ("Question 3 of 9"), the question, why it matters, the options with their trade-offs, and your recommendation with the best practice behind it. Tell them they can answer with a choice, say "recommended", or say "accept all recommendations" to take the rest. Then **end your turn and wait**: no other tool call, no plan writing, no further question in the same message. In Studio the reply arrives as the next chat message.

## 4. Record what they said, in their words

For each reply, run `plan_interview.py answer --id Qn --answer "<the decision>" --source user --quote "<their own words>"`. Use `--source recommended` when they accept your recommendation ("recommended", "yes", "go with that"). When they say "accept all recommendations", record each remaining question with `--source recommended` and that reply as the quote.

- One answer is one decision. `--source recommended` records the recommendation itself (a different `--answer` is refused: if the person chose something else, record `--source user` and their words). One message of the person backs at most one question; only an explicit accept-all reply (the phrases in `configuration/interview-accept-all.json`, the whole message) may back several, and then every answer is the recommendation. Put the next question to the person and record their reply to it.
- A reply you cannot read as a decision is not an answer: ask again, plainly, and record nothing.
- If their choice goes against the best practice, say once, in a sentence, what that costs, and record their decision after they confirm.
- A reply that raises a new point becomes a new question: add it and ask it.
- Only the person can put a question off, only if it is not blocking, and only in words you can quote: `plan_interview.py defer --id Qn --reason "<why>" --quote "<their words>"`. The plan then carries your recommendation as a stated assumption.
- You never answer for the person. Silence, a default, automation and `--auto` are not answers; `--auto` skips approvals only, never this interview.

## 5. Finish, then write the plan

When nothing is open run `plan_interview.py complete` (with `--reason` if there were no questions, for example that the sources settle every decision; while Studio is in place also `--quote "<their words>"`: ask the person whether any decision is open and quote their own reply, which is checked like an answer). Put the output of `plan_interview.py render` into the plan as the **Decisions** section. The plan has no list of questions waiting for the person; whatever they put off appears under **Assumptions**, each with the recommendation taken. Then register the plan as the pipeline says.

If the sources change after approval and raise a new point, add the question and ask it before the revised plan is written; adding a question reopens the interview.
