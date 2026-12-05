# Stages 7, 7b and 9: frontend, security review, runtime

## Contents

- [Stage 7 - frontend](#stage-7---frontend)
- [Stage 7b - security review](#stage-7b---security-review)
- [Stage 9 - runtime verification](#stage-9---runtime-verification)

Read this when you reach Stage 7, 7b or 9. Stage 8 is in [stage-8-verify.md](stage-8-verify.md).

## Stage 7 - frontend

Organization artifacts, when present: read `organization/frontend/` first and apply it as `.claude/standards/organization-inputs.md` says. When the folder holds a UI template, build the screens as a clone of it (`new-react-app/references/ui-quality.md`): its shell, components, styles and tokens, each screen from its closest page, sample data from the backend API. Nothing of it is run; external loads are removed or flagged. A template whose framework is not React with Vite waits for the answer to the Stage 1 open question.

Pega-origin project or a plan naming case stages: build as [case-workspace.md](../../new-react-app/references/case-workspace.md) says (one login, no per-role account or screen, stage chevrons from `<slug>-case-stages.json`).


1. Derive process-start fields from the backend DTOs and approved BPMN variables, and task forms from the BPMN user tasks and task-completion DTOs.
2. Verify that `PROCESS_ID`, form routing keys and completion payloads equal the backend and BPMN identifiers.
3. Apply the client-side rules of `vercel-react-best-practices` (not `server-*`; no SWR unless approved) without changing identifiers bound to BPMN or DTOs. Cover hooks and completion payloads test-first with `tdd`.
4. Build the frontend, render the workflow screens, and record and report their addresses as `.claude/standards/live-urls.md` says. Obtain approval.

If your agent has subagents, delegate building the frontend to `brickwright`, as in Stage 4.

## Stage 7b - security review

State stage `security`. It starts only after the code phase of Stage 8 passed; the security gate refuses while `<slug>-graph-check-report.jsonl` is missing or records an error. Read `.claude/skills/camunda-security-review/references/orkest-pipeline.md`, then:

1. `node .claude/skills/orkest-core/scripts/generation-state/engine.js start --project projects/<slug> --stage security`
2. `python .claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug>`
3. Triage every finding into `projects/<slug>/security/triage.json`; fix confirmed Critical and High findings through `brickwright`.
4. Repeat steps 2 and 3 until the gate exits 0, then `engine.js complete --project projects/<slug> --stage security`.

No login is reviewed (owner decision, shown as an accepted risk).

## Stage 9 - runtime verification

1. Start the services in dependency order. Start and verify the local Camunda 8 Run cluster as `.claude/docs/env-c8run.md` says. It must be the install for the project's Camunda version (Studio's prompt names where it is). If only another version is installed, stop this step and tell the person in one plain sentence which Camunda 8 Run version is missing; never run the project against another version. Read `.claude/docs/env-saas.md` only when the user explicitly targets Camunda SaaS.
2. Check the health endpoints, then run a representative process path through the frontend's address (also via the frontend; `start` and `camunda-process-mgmt` show how).
3. Report a URL only after it answered in the same turn. Record and report the application's addresses, and the backend's address and start steps (the `backend` object), as `.claude/standards/live-urls.md` says. Leave the servers running when a live run was asked for.
4. Finish with stage status, artifact paths, validation results, unresolved assumptions and skipped stages.
