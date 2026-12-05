---
name: c7-remediation
license: Proprietary
compatibility: Requires Python 3 with lxml and jsonschema (.claude/skills/migrate-pipeline/scripts/requirements.txt). Steps call the other migration skills and tools (Java and Maven for code steps, a local Camunda 8 Run cluster for the test and runtime checks).
description: Turns what a Camunda 7 to 8 migration left unconverted into an editable remediation plan and follows it step by step, each step closed only when its verify commands pass. Use when finishing half-done migration parts or resuming such a plan. Not for normal migration stages (use migrate-pipeline).
argument-hint: "<slug> [generate|resume]"
---

# C7 remediation plan (finish the half-baked parts)

## When to use this skill

- Use when the person wants the half-done parts of a migration completed, after the outcome report at the Finish step, or when resuming such a plan.
- Not for the normal migration stages (migrate-pipeline), deploying (c8-deploy) or moving data (c7-data-migration).

Goal: from "this is what is missing" to "this is done", with the person in control. The plan is a Markdown file the person edits; the tool locks what they approved; the agent follows it with hard stops. Nothing is converted from memory.

Tool: `python .claude/skills/c7-remediation/scripts/remediation.py --project projects/<slug> <command>` (full list in its `--help`). Plan: `migration/<slug>-remediation-plan.json` (source of truth) and `docs/<slug>-remediation-plan.md` (the editable view). Evidence: `.camunda-migration/remediation/<step>.json`. How to research: [references/research-protocol.md](references/research-protocol.md). Step catalog: `.claude/skills/migrate-pipeline/scripts/c7c8/remediation_catalog.py`.

## 1. Generate and let the person shape it
1. Make sure the outcome report is current (`c7-outcome-report`), then `remediation.py ... generate`. It builds steps from the bindings, findings, open items and failing evidence checks: each has why, risk, effort, owner (agent or human), actions, verify commands, whether research or a decision is needed.
2. Tell the person where the Markdown is. They may reword, reorder, delete or add steps (copy a block), or use `add`, `remove`, `move`, `set`. After edits: `remediation.py ... sync` (the tool never overwrites unsynced edits). Summarize the plan in a table: step, priority, owner, what, decision or research needed, effort.
3. Approval: the person types `I APPROVE PLAN <slug>`; then `approve --by NAME --confirm "<that phrase>"`. Any later change to the plan clears the approval.

## 2. Follow the plan (run until it tells you to stop)
Loop: `remediation.py ... next` and obey its JSON.
- `state: step`: do exactly the `actions` using the named `skill`; do not do anything else. When the work is done: `done <step>` (the tool runs the verify commands; exit 0 on all closes the step). A failed `done` means fix the cause and run it again; after three failures the step is FAILED and the run stops.
- `state: halt`: STOP. Do not start another step. Tell the person the reason in one or two sentences and what you need:
  | Halt reason | What you do |
  |---|---|
  | DECISION NEEDED | ask the question with the options and your recommendation; record `decide <step> --answer "<their words>" --by NAME` |
  | RESEARCH FIRST | do the research of the protocol, `research <step> --source <url> --note <finding>`, then `next` |
  | HUMAN STEP | show the actions; the person does them; they confirm with `done <step> --by NAME --note ...` |
  | FAILED | show the output tail; ask whether to fix, `accept` the risk or `remove` the step |
  | plan edited | `sync`, show the diff in words, ask for approval again |
  | dependency not done | an earlier step is open: run `next` again |
- `state: complete`: `remediation.py ... finish`, then regenerate the outcome report (`c7-outcome-report`) and tell the person before and after.

## 3. When you are unsure
Unsure what a step means, which source class applies, what a construct becomes in C8, or the C7 source is missing: do NOT guess and do NOT continue. Either research (protocol) or `ask <step> --question "..."` and stop. A category with no template is already a research step. A BPMN-only project has no Java source: a worker step must ask what the task does.

## 4. Rules
- The person approves the plan; the agent never edits it after approval (use `ask`, `research`, `decide`, `done` only).
- `accept <step> --by NAME --reason "<their words>"` records that the person accepts the risk or retires the item; use it only when they said so. No approver beyond the person is needed.
- Verify commands are allow-listed and run without a shell. Never weaken a check to make it pass; fix the cause or record the decision.
- Never touch `c7-source/`. Data migration and deployment are not remediation steps: they keep their own approvals.
- Report what ran: the tool's evidence files, not your memory.

## Done when
- `remediation.py ... status` shows every step done, accepted or retired, and `finish` printed Before and After.
- Every accepted or retired step names who accepted it and their words.
- The regenerated `MIGRATION_OUTCOME_REPORT.md` section 12 shows the plan and the before/after table.
