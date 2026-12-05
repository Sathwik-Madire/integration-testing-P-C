# BPMN in a Camunda 7 to 8 migration

Loaded only for a model converted from Camunda 7 (`/migrate-c7-to-c8`, Stage 2; `.claude/skills/c7-bpmn-conversion`). Greenfield builds never use it. The mapping rules are `.claude/standards/migration.md` (element support matrix section 4, attribute mapping section 5); this file never overrides them.

## Rules that replace the design-time rules of SKILL.md

- **Preserve structure.** Keep every process id, element id, sequence-flow id, message name, error code, signal name and variable name exactly as in Camunda 7 (`migration.md` section 1). The file name is the process id.
- **Preserve DI.** Keep every `bpmndi:BPMNShape` and `BPMNEdge` and its coordinates. Do not relayout, re-route, resize or re-label. When a finding forces a new element (for example the exclusive gateway inserted for a `conditional-flow` TASK), place it in the existing gap on the original path and touch only the edges it splits.
- **Do not apply the design rules** of `camunda-bpmn` and its references: no overview budget (8 activities, 14 flow nodes), no aspect-ratio limit, no subprocess regrouping, no verb-and-object renaming, no label-length or label-placement rewrites, no ID-prefix renaming, no relayout, no layout audit. They apply to new models authored from scratch.
- **Only fix Camunda 8 compatibility:** Zeebe extensions, FEEL expressions (`=` prefix), required attributes, unsupported constructs. Each fix answers one recorded finding in `projects/<slug>/migration/<slug>-migration-bindings.json`.
- **Never redesign silently.** A construct Camunda 8 does not support (complex gateway, transaction subprocess, cancel events, multiple events, standard loop, compensation event subprocess, CMMN) is a BLOCKER finding: record it and ask the user. The lint rule `no-complex-gateway` is answered the same way, not by replacing the gateway.
- **Inclusive gateways are kept.** Camunda 8 supports them; the version minimums are in `migration.md` section 4. If `no-inclusive-gateway` fires, disable it in the project `.bpmnlintrc` and record the suppression.
- **Inherited design warnings** (`label-required`, `no-implicit-split`, `superfluous-gateway`, `no-overlapping-elements`) are reported, not fixed by restructuring: suppress them in the lint configuration, record the suppression as a finding resolution, and fix only what blocks deployment or execution. Do not declare a lint run clean while an unrecorded warning remains.
- **Do not reformat** a converted file and never run `c8ctl bpmn format -i` on it without the user's consent. Keep the converter's output, make targeted namespace-aware edits, and set `modeler:executionPlatformVersion` to `<target>.0`.
- Examples in `references/canonical-style.md` and `references/layout-rules.md` are for new models only.

## Gate

1. `python .claude/skills/c7-bpmn-conversion/scripts/migration_quality_gate.py --project projects/<slug>` exits 0 (Camunda 8 compatibility and structure preservation against the original: ids and DI). It never asks for a redesign.
2. `c8ctl bpmn lint <file>` with the recorded suppressions.
3. Compare with the Camunda 7 original: `node .claude/skills/migrate-pipeline/scripts/viewer/compare.js <c7.bpmn> <c8.bpmn>` (see `view-process`, migration mode).

Behaviour is checked by later stages: Camunda Process Test in Stage 6 (`camunda-process-test`) and the live run in Stage 8 (`start`, `camunda-process-mgmt`).
