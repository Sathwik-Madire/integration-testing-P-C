# Stage 1 detail: implementation plan (graph-first)

Loaded from `SKILL.md` on demand; every rule here binds the stage it names.

1. Reuse the human project name and canonical slug established during Bootstrap. Verify them against the document title/process heading and record the human name as `meta.projectName`.
2. Prepare the source bundle. This is deterministic parsing only and never calls an external model API:
   ```
   python .claude/skills/kogito-e2e-pipeline/scripts/doc_to_graph.py --sources <files> --project-name "<project/application title>" --prepare-extraction
   ```
   Read `projects/<slug>/requirements/<slug>-extraction-input.json` once. Using the current agent session, apply its extraction instructions to every source and write `projects/<slug>/requirements/<slug>-semantic-extraction.json` matching `outputContract`. Copy each source SHA-256 into its result. Do not call an external LLM API, request an API key, or silently substitute heuristic extraction.

   Validate and emit the graph:
   ```
   python .claude/skills/kogito-e2e-pipeline/scripts/doc_to_graph.py --sources <files> --project-name "<project/application title>" \
     --semantic-extraction projects/<slug>/requirements/<slug>-semantic-extraction.json
   ```
   Also pass `--model-id <the model you are running as>` so the graph records the real extraction model.
   This writes `projects/<slug>/requirements/<slug>-req-graph.json` (IMMUTABLE after approval) and `projects/<slug>/requirements/<slug>-design-bindings.json`. No generated project artifact may be written to a workspace-level `BRD/` folder. `--dry-run` is test-only and must not be used for a client workflow.
2b. Immediately generate the standalone requirements-graph HTML viewer, so the graph can be reviewed before writing the implementation plan:
   ```
   node .claude/skills/kogito-e2e-pipeline/scripts/viewer/serve.js projects/<slug>/requirements/<slug>-req-graph.json --no-open
   ```
   Writes `projects/<slug>/requirements/<slug>-requirements-graph.html`. Re-run it every time the graph is created or refreshed (including after `--force-refresh`).
3. Query graph sections for the implementation plan; do NOT parse the raw JSON inline:
   ```
   python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json summary
   python .claude/skills/kogito-e2e-pipeline/scripts/graph_query.py --graph projects/<slug>/requirements/<slug>-req-graph.json open-questions --filter severity=blocking
   ```
4. Collect every low-confidence, unverified, conflicting and blocking item. Each one the sources do not settle becomes a question for the person in step 5c; each one they do settle is stated in the plan as a finding with its source.
4b. Steps with linked blocking open questions produce `pending-user-input` stepBindings and NO placeholder BPMN element. Each is asked in step 5c as a blocking question; once answered, record the answer in the bindings and resolve the step.
4c. **AI agents are out of scope for Kogito.** If a requirement asks for an AI agent, LLM step or autonomous agent, record it as a blocking open question that names the requirement and says the Kogito pipeline has no model for it (the user can resolve it by choosing a deterministic alternative or another engine). Do not invent a model, a flag or a governance step.
5. Produce a capability flags table including `has.integrationCandidates`; every integration-derived flag is provisional until Stage 2 Phase 1:

   | Flag                        | Value | Basis                                                   |
   |-----------------------------|-------|---------------------------------------------------------|
   | has.integrationCandidates   | true  | integration nodes present (provisional; matrix pending) |
   | has.serviceBeans            | false | pending Stage 2 Phase 1                                 |
   | has.workItemHandlers        | false | pending Stage 2 Phase 1                                 |
   | has.dmn / has.ruleUnits     | ...   | decision nodes and their classification                 |
   | has.persistence             | ...   | requirement that asks for restart-surviving state       |
   | ...                         | ...   | ...                                                     |

   Put the recorded runtime (and the reason when the pipeline chose it) in the plan header.
5c. Planning interview, before any plan is drafted. Follow `.claude/standards/plan-interview.md` with `--stage implementation-plan`: register every open point (each with its recommendation and the best practice behind it), ask them one at a time and stop after each until the person answers. Do not write the plan while a question is open, and never answer for the person. The AI-agent question of 4c is one of them.
6. Only when `plan_interview.py complete` has succeeded, write the implementation plan to `projects/<slug>/docs/<slug>-implementation-plan-v1.md`. It contains the interview's `render` output as its **Decisions** section and no list of questions waiting for the person; whatever they put off is listed under **Assumptions**. Register it as `implementation-plan` (the engine refuses before the interview is complete) and wait for explicit approval. Do not write the plan at workspace root.
6b. Security decisions. Read `.claude/standards/security-preflight.md` with the Kogito reading in `kogito-implementation.md` (Security) and add a `Security decisions` section to the plan that answers each row of its "Decide in the plan" table in one line, from the sources or from the person's interview answers. A row neither settles is a question in step 5c; the plan must not pass approval with an unanswered row.
