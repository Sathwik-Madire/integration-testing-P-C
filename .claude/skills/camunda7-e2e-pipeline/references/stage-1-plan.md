# Stage 1 detail: implementation plan (graph-first)

Same flow as `camunda-e2e-pipeline` Stage 1, with the Camunda 7 differences below.

1. Reuse the name and slug from Bootstrap; record the human name as `meta.projectName`.
2. Prepare the source bundle (deterministic, never an external model API):
   ```
   python .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py --sources <files> --project-name "<BRD title>" --connector-profile camunda7 --prepare-extraction
   ```
   Read `<slug>-extraction-input.json` once; apply its extraction instructions in this session to every source and write `<slug>-semantic-extraction.json` matching `outputContract`, copying each source SHA-256. Then:
   ```
   python .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py --sources <files> --project-name "<BRD title>" --connector-profile camunda7 \
     --semantic-extraction projects/<slug>/requirements/<slug>-semantic-extraction.json --model-id <the model you run as>
   ```
   It writes `<slug>-req-graph.json` (IMMUTABLE after approval) and `<slug>-design-bindings.json`. Never `--dry-run` for client work.
2b. Generate the graph viewer: `node .claude/skills/view-process/scripts/viewer/serve.js projects/<slug>/requirements/<slug>-req-graph.json --no-open`. Re-run on graph refresh.
3. Query the graph, never the raw JSON:
   ```
   python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json summary
   python .claude/skills/camunda-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json open-questions --filter severity=blocking
   ```
4. Collect every low-confidence, unverified, conflicting, blocking item. A step with a blocking open question gets a `pending-user-input` stepBinding and no placeholder BPMN element until the person answers.
5. Capability flags table (`has.dmn`, `has.camundaForms`, `has.serviceWorkers`, `has.persistence`, `has.userTasks`, ...), with the basis of each. An integration step is a delegate, external task, Camunda Connect, community mail or open question (`camunda7-development`), never Camunda 8. Write no `has.*Connectors` or `has.aiAgentSubprocess` value as true; an LLM or agent step is an open question to the person (not available on this engine).
5c. Planning interview before any plan is drafted (`.claude/standards/plan-interview.md`, `--stage implementation-plan`): register every question from steps 4 and the Organization context (each with a recommendation and its best practice), ask them one at a time and stop after each. Apply `.claude/standards/intake-and-prefill.md` first (the plan's Decisions also state the start channel, the Prefilled from column of each form and IST): for every process, find from the sources how work arrives (email, portal, system message, file, person) and ask the mail-connector and fallback points when the channel is email. The Camunda 7 points the sources usually leave open, to ask when they do: delegate or external task per integration step (see `camunda7-development`), form mechanism (Camunda Forms `.form`, embedded HTML, generated form data), approval routing and the applicant-is-approver case, who signs in and with which candidate groups, retries and timers per failing step, history time-to-live and history level, database (H2 file or PostgreSQL).
6. Only after `plan_interview.py complete` succeeds, write `projects/<slug>/docs/<slug>-implementation-plan-v1.md` with the interview's `render` output as **Decisions**, an **Assumptions** section for what the person put off, the capability table, the Camunda 7 target (version, delegate or worker choice per step, form mechanism), the Organization context, and the security decisions. Register it as `implementation-plan` and wait for explicit approval.
6b. Security decisions: answer each row of "Decide in the plan" of `.claude/standards/security-preflight.md` in one line, with the Camunda 7 reading in `.claude/standards/camunda7-implementation.md` (section Security). An unanswered row is a question in step 5c.

## Organization context (when `BRD/<slug>/organization/` exists)

Add an **Organization context** section written from `.claude/standards/organization-inputs.md`: each rule with its source file and the stages it touches; which backend skills apply and the patterns, configuration and SQL standards the backend and database will follow (a version a skill states beats a default only when it fits Camunda 7.24.0 and Spring Boot 3.5.5, else an open question); brand facts and any UI template inventory with a screen-to-template mapping. A template that is not React with Vite is a blocking question. Nothing is run, installed or built from the library; no requirement is added from it.
