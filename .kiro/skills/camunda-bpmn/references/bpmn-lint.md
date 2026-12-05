# BPMN lint playbook

Use this when a task asks for "lint and fix BPMN" across one file or many files.

## Scope modes

- **Single file**: lint one `.bpmn` file directly.
- **Directory**: discover `.bpmn` files recursively and lint each file.

Skip these directories during discovery: `node_modules`, `target`, `build`, `.gradle`, `.mvn`, `.idea`, `.settings`, `.snapshots`.


List the files with your file search (`**/*.bpmn`) and lint each one.

## Run + fix loop

1. Run `node .claude/skills/camunda-bpmn/scripts/lint/run-lint.mjs <file>` on each target file (JSON; it applies the repo `.bpmnlintrc`: bpmnlint recommended, camunda-compat and the 50 governance rules of `bpmnlint-plugin-orkest`). `npx bpmnlint -c ../../../.bpmnlintrc <file>` inside `.claude/skills/camunda-bpmn/scripts/lint` prints the same as a table. `c8ctl bpmn lint` loads only bundled rule sets: outside the repo root it checks the subset without governance rules, from the repo root it stops with `unknown config <bpmnlint-plugin-orkest/recommended>`.
2. Read each finding: `elementId`, `category` (error or warn), `message`, `rule`; a message starting `GOV-NNN` is a governance rule (explained in `camunda-agentic-ai-governance`).
3. Apply targeted XML edits for each issue (never whole-file rewrites).
4. Re-run lint on the same target set.
5. Repeat until all files are clean.

## `bpmnlint:recommended` rule map

| Rule | Fix |
|---|---|
| `ad-hoc-sub-process` | Remove start/end events inside the ad-hoc sub-process; ensure intermediate catch events have outgoing sequence flow. |
| `conditional-flows` | Add a condition expression to non-default outgoing flows, or define a `default` flow. |
| `end-event-required` | Add an End Event to each process/sub-process path. |
| `event-based-gateway` | Ensure at least two outgoing flows and no conditional sequence flows from the event-based gateway. |
| `event-sub-process-typed-start-event` | Add an event definition (message/timer/error/etc.) to the event-sub-process start event. |
| `fake-join` | Add a proper join gateway before the element with multiple incoming flows. An error in the repo `.bpmnlintrc`; never turn it off to pass. |
| `global` | Ensure global Error/Escalation/Message/Signal elements are named, referenced, and unique per type. |
| `label-required` | Add a descriptive `name` label. |
| `link-event` | Name link-event definitions and pair each link throw with a matching catch in the same scope. |
| `no-bpmndi` | Add missing BPMNDI shapes/edges so each flow node and sequence flow has diagram data. |
| `no-complex-gateway` | Replace Complex Gateway with explicit Exclusive/Parallel structure. |
| `no-disconnected` | Connect the element into a valid start-to-end flow. |
| `no-duplicate-sequence-flows` | Remove duplicate flow between the same source and target. |
| `no-gateway-join-fork` | Split mixed join/fork behavior into separate gateways. |
| `no-implicit-end` | Add an explicit End Event. |
| `no-implicit-split` | Add an explicit gateway before multiple outgoing flows. |
| `no-implicit-start` | Add an explicit Start Event. |
| `no-inclusive-gateway` | Camunda 8 supports inclusive gateways, so do not replace one only to silence this rule: keep it, or disable the rule in `.bpmnlintrc` and say so in the final message. |
| `no-overlapping-elements` | Move DI bounds/waypoints so elements do not overlap. |
| `single-blank-start-event` | Keep exactly one blank start event per scope where that rule applies. |
| `single-event-definition` | Use at most one event definition per event; split mixed semantics. |
| `start-event-required` | Add a Start Event. |
| `sub-process-blank-start-event` | Remove event definition from a sub-process start event; it must be blank. |
| `superfluous-gateway` | Remove pass-through gateways with one incoming and one outgoing flow. |
| `superfluous-termination` | Replace unnecessary Terminate End Events with normal End Events. |

## Governance rules (`orkest/*`)

The 50 rules `orkest/<rule-name>` (GOV-001 to GOV-050) come from `plugin:orkest/recommended` and are enforced like any other rule; error-level ones (Critical and High) fail the gate. What each means and how to fix it: the group files of `camunda-agentic-ai-governance`; table and Desktop Modeler setup: `docs/bpmn-linting.md`.
