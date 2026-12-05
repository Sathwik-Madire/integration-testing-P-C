# Stages 7, 7b and 9: frontend, security review, runtime

## Contents

- [Stage 7 - frontend](#stage-7---frontend)
- [Stage 7b - security review](#stage-7b---security-review)
- [Stage 9 - runtime verification](#stage-9---runtime-verification)

## Stage 7 - frontend

Organization artifacts, when present: read `organization/frontend/` first, per `.claude/standards/organization-inputs.md`; a UI template is read as text and never run.

Pega-origin project or a plan naming case stages: build as [case-workspace.md](../../new-react-app/references/case-workspace.md) says (one login, no per-role account or screen, stage chevrons from `<slug>-case-stages.json`).


1. Derive process-start fields from the backend DTOs and BPMN variables, and task forms from the user tasks' forms (`.form` fields or generated form fields) and the completion DTOs. Use `new-react-app`; its Camunda 8 task API parts are replaced by the application's own `/api/tasks` and `/api/process/start` endpoints that call the embedded engine.
2. Verify that the process key, task definition keys, form keys and completion payload names equal the backend and BPMN identifiers.
3. Apply the client-side rules of `vercel-react-best-practices` without changing identifiers bound to BPMN or DTOs; hooks and payloads test-first with `tdd`.
4. If the frontend runs on another origin than the backend, wire CORS as `.claude/skills/camunda7-development/assets/CorsConfig.template.java` shows (the API and `/engine-rest`, an explicit allow-list from configuration, preflight answered before any basic auth) and verify it with a real preflight against the running server.
5. Build the frontend, render the screens, and record and report their addresses as `.claude/standards/live-urls.md` says (only after each answered a `curl` in the same turn; the engine's Cockpit and Tasklist go under `services`). Obtain approval.

If your agent has subagents, delegate the build to `brickwright`.

## Stage 7b - security review

State stage `security`; it starts only after the code phase (8a) passed. Read `.claude/skills/camunda-security-review/references/orkest-pipeline.md`, then:

1. `node .claude/skills/orkest-core/scripts/generation-state/engine.js start --project projects/<slug> --stage security`
2. `python .claude/skills/camunda-security-review/scripts/security_gate.py --project projects/<slug>`
3. Triage every finding into `projects/<slug>/security/triage.json`; fix confirmed Critical and High findings through `brickwright`.
4. Repeat 2 and 3 until the gate exits 0, then `engine.js complete --project projects/<slug> --stage security`.

No login is reviewed (owner decision, shown as an accepted risk). If the scanner has no Camunda 7 rules for a finding class, say so in the triage note; do not suppress it.

**PL-01 and PL-02 (Camunda 7 Community 7.24.0).** The build sits on the last Community release, so the gate reports PL-01 (High, free edition in use) and PL-02 (Critical, engine older than the fixed version) on every Camunda 7 project. Background and procedure: `docs/camunda7-upgrade-path.md`, section "Security posture of the Community 7.24.0 build". When they appear:

1. Never write a suppression on your own, never edit the scanner or a test, and never mark either finding as dismissed or false.
2. Stop and ask ONE question (the plan-interview style of `.claude/standards/plan-interview.md`: each option with its recommendation and best practice), in plain words, with no rule ids and no file paths. First say what was found and why it blocks: the project runs the free edition of Camunda 7 (last release 7.24.0, no more security fixes), its engine is older than 7.24.14, the version that fixes a published weakness (CVE-2026-109432: a signed-in user can make the engine run commands on the server), and the release cannot pass the security review until a person decides. Then offer exactly two options:
   - **A. Accept the risk for a limited time (recommended for a project that is a bridge to Camunda 8 and stays on a trusted network).** Best practice: a named person owns the risk, the reason and the protections are written down (not exposed beyond a trusted network, engine REST API and web apps closed to untrusted users), the end date is at most 90 days ahead and falls before the planned move to Camunda 8, and it is reviewed again on that date. Ask for: the approver's full name, the protections, and the end date.
   - **B. Switch to the paid Camunda 7 edition, version 7.24.14 or later (recommended when this will run for longer or be reachable by outsiders).** Best practice: the customer holds the licence and puts the repository login in their own Maven settings or secret store, never in the project. Ask for: confirmation that they hold a subscription; then the build is changed to the `-ee` versions and the review is run again.
   End with: "Reply A with the approver's full name, protections and end date, or reply B." Do not continue, write a suppression or edit the build until the person answers; a question, silence or `--auto` is not an answer.
3. For A, write `projects/<slug>/security/suppressions.json` with `rule`, `file`, `reason`, `approved_by` (the name given in the chat, never invented) and `expires`, one entry per finding. The reason states: Camunda 7.24.0 is the last Community release, no further fixes through Community artifacts, the weakness is present, the protections the person named, and the exit plan and date. Keep the findings in `triage.json` as reviewed.
4. For B, the customer switches the build with their own credentials (verified repository and `-ee` version rules: `docs/camunda7-upgrade-path.md`, section "Enterprise route"); rerun the gate and report any finding that remains.
5. After the answer, run the gate again and tell the person what happens next: the review turns green only when nothing new blocks; the accepted risk is listed in the report with the approver and end date; on that date the gate fails again until a person renews it (another 90 days at most) or the project moves to the paid edition or to Camunda 8. Say it in plain words, for example: "This project runs the free edition of Camunda 7, which no longer receives security fixes, and its engine is older than the version that fixes a serious known weakness. [Name] accepted this risk until [date]. It stays open until the project moves to the paid edition or to Camunda 8." Studio's Security tab shows the same finding with what is wrong, why it matters and the two ways forward. Do not paste rule ids or file paths into the chat explanation.

## Stage 9 - runtime verification

1. Start the backend (the embedded engine starts with it; `mvn spring-boot:run` from `projects/<slug>/backend`, with system properties quoted as `live-urls.md` says) and, if it has persistence, its database. Use a local Camunda 7 Run only when a person installed it and Studio names it; fetch and install nothing. Never deploy the app's BPMN to a bare Run to run it (the beans live in the app). Ask Studio for Camunda 7 Run; never kill it and never run its scripts yourself: `curl -s -m 400 -X POST http://127.0.0.1:<studio port>/api/agent/runtime/c7/<start|restart|stop|status> -H "X-Orkest-Agent: $ORKEST_AGENT_SECRET" -H "Origin: http://127.0.0.1:<studio port>" -H "Content-Type: application/json" -d '{"version":"<engineVersion>"}'`. Camunda 7 Run and Camunda 8 Run share port 8080 and run one at a time (starting one stops the other and the answer says so in `stoppedOther`). The application's own embedded engine also answers on the application's port, so stop Camunda 7 Run before starting the backend on the same port, or give the backend another port. Check that `/engine-rest/version` equals the project's `engineVersion` (Studio reports a mismatch in words); REST is at `http://localhost:8080/engine-rest`, the web apps at `http://localhost:8080/camunda/app/`, the default login is demo/demo (change it before any real use); read `.claude/docs/env-c7run.md`.
2. Check the health endpoint, then a representative path through the application's own API (also via the frontend): start an instance, complete a user task, and look at it in Cockpit (`/camunda/app/cockpit/`). Run `node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs smoke http://localhost:8080/engine-rest <bpmn files> --cleanup` for deployment incidents (exit 1 means incidents) only against the local engine.
3. Report a URL only after it answered in the same turn; write `.agents/live-urls.json` as the standard says; leave the servers running when a live run was asked for.
4. Finish with stage status, artifact paths, validation results, unresolved assumptions and skipped stages.
