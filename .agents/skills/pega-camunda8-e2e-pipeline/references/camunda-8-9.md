# Camunda 8.9 for a Pega build

The Pega to Camunda 8 pipeline builds for Camunda 8.9 only (`pegaTargetVersions` in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`; `engine.js` offers no other version for `pega-camunda8`). Read the 8.9 row of that file for every version fact (starter, Java, Spring Boot, REST API, connector runtime, agent template); this page never repeats a number, it only says which rows to read and what they mean for a Pega mapping. Anything not in that file or in the Camunda 8.9 documentation (`camunda-docs`) is not stated here and is not assumed.

## Features that exist in 8.9 and in 8.10 only

`migrationFeatureSince` in the same file lists the first version of each feature. Use it, never memory:

| Feature (key) | In 8.9? | What it means for a Pega mapping |
|---|---|---|
| `userTaskPriority`, `nativeUserTask` | yes | A Pega assignment's urgency can become the user task priority; user tasks are native Zeebe user tasks. |
| `taskListener`, `executionListener` | yes | Available when a Pega step needs a hook; prefer a job worker or connector first (`camunda-development`). |
| `conditionalEvent` | yes (8.9) | A Pega condition that waits for data to change may use a conditional event. Confirm in the plan before using it. |
| `businessId` | yes (8.9) | A business key for the case may be set; whether the Pega case id becomes it is a decision for the plan, not an assumption. |
| `compensation`, `inclusiveGatewayJoin`, `versionBinding` | yes | As in earlier versions. |
| `businessIdInheritance`, `jobPriority`, `jobBasedUserTaskRemoved` | **no** (8.10) | Never use them in an 8.9 build. A Pega row that needs one is recorded `unsupported` or `deviation` with the reason. |

## How this changes the pipeline

- **Interview (Stage 1 already done in Studio, later plans):** put to the person, one at a time and with a recommendation, only what the Pega plan's Decisions leave open, for example whether a Pega case id becomes the business id, or how a Pega condition that waits maps (conditional event, timer or message).
- **Stage 2 (models):** use only elements the 8.9 row and `migrationFeatureSince` allow; the AI agent template is the one named under `agentTemplate` of the 8.9 row (only when the project is agentic).
- **Stages 3 to 7:** the backend and client follow the 8.9 row (`starter`, `javaClient`, `restApi`); connectors follow the 8.9 connector runtime.
- **Stage 8 and 9:** `graph_check.py` and `bpmn_quality_gate.py` read the same table; Stage 9 runs on a local Camunda 8 Run of the 8.9 line only.
- **Never**: copy a Camunda 7 rule (JUEL, delegates, embedded engine) or a Camunda 8.10 feature into this build.
