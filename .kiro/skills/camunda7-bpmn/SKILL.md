---
name: camunda7-bpmn
description: |
  Authors, edits and validates Camunda 7 BPMN with the camunda-tool CLI (layout, validate, lint). Use when creating or changing a process in a Camunda 7 project (camunda7, pega-camunda7) or when it will not deploy. Not for Camunda 8 models (use camunda-bpmn) or DMN and forms (use camunda7-dmn-forms).
license: Proprietary
compatibility: Requires Node.js 18 or newer and `npm install` once in tools/camunda7 (bpmn-moddle, bpmn-auto-layout, camunda-bpmn-moddle).
---

# Camunda 7 BPMN

Write an executable Camunda 7 process as semantics plus `camunda:` execution data, then let `scripts/camunda-tool.mjs` produce the diagram and check the file. Built only through `/build-camunda7-e2e` or `/build-pega-camunda7-e2e` (this skill is their BPMN step); outside the pipeline use it to review or verify an existing model. Rules: `.claude/standards/camunda7-bpmn.md` (placement, mandatory attributes, execution safety) and `.claude/standards/bpmn.md` (ids, labels, decomposition).

## Inputs and outputs

- Reads: the approved implementation plan (or the approved Pega mapping matrix), `graph_query.py` slices for the steps, the bindings (`workerBindings[]`, `stepBindings[]`), the project's decisions on forms and approval routing.
- Writes: `projects/SLUG/backend/src/main/resources/processes/PROCESSID.bpmn` (raw XML, never Markdown), plus `projects/SLUG/docs/SLUG-activities-spec.md` when anything is a stub.

## Three layers

Semantics (`bpmn:process`), diagram (`bpmndi:`) and execution (`camunda:`). Edit the first and third; never hand-write the second. Never pass a Camunda file through plain bpmn-moddle, bpmn-js or bpmn-auto-layout: they delete every `camunda:` attribute on save. The CLI registers `camunda-bpmn-moddle` and grafts fresh diagram data onto the extension-preserving XML.

## Steps

1. Run `npm install` in `tools/camunda7` once (a later "Cannot find package" means it was skipped).
2. Settle the conventions the plan recorded: form mechanism, delegate or external task per step, expression style, async policy, `historyTimeToLive`, `failedJobRetryTimeCycle`, naming. A convention neither the plan nor the project shows is an open question; do not guess. A better approach than the repo implies (for example Camunda Forms instead of generated form data on 7.15 or newer) is said in one line and left to the person.
3. Map each step to a bound activity: take the bean name or topic from `workerBindings[]` (see `camunda7-development`); a step with no implementation yet is a marked stub with a `camunda:inputOutput` contract. Declare every message, signal, error (with `errorCode`) and escalation as a root element. Name variables from the plan's variable list, not synonyms.
4. Write the semantics and execution XML only. Start from `.claude/skills/camunda7-bpmn/assets/process.template.bpmn`; copy exact XML from [references/camunda-extensions.md](references/camunda-extensions.md) instead of guessing it.
5. `node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs layout FILE` (non-destructive: keeps existing geometry; add `--rebuild` after big structural edits) -> expect a file with complete diagram data. Then `node .claude/skills/camunda-bpmn/scripts/lint/bpmn-relayout.mjs FILE` (rewrites only the diagram, never a `camunda:` attribute) and `node .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs FILE` -> expect `0 error(s)`. Label and arrow rules (checked by `node .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs FILE`, every one an ERROR; numbers in `.claude/skills/camunda-bpmn/scripts/layout-config.json`): a label never touches a line, a shape or another label; a flow label sits beside its own line (never on it); two parallel lines never overlap or run closer than the minimum; a line never crosses an unrelated shape; each outgoing flow of a gateway leaves from its own exit (right, top, bottom; a fourth and fifth use the edge points of the diamond); a loop back runs above the main row in its own lane; a boundary-event flow runs below and enters the target from underneath; event sub-processes sit in their own band below the main flow. `node .claude/skills/camunda-bpmn/scripts/lint/bpmn-relayout.mjs FILE` lays all of this out deterministically and rewrites only the `bpmndi` part.
6. `node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs validate FILE` -> expect exit 0. If it fails -> fix missing shapes or overlaps, re-run layout.
6a. Connectors: `mail-send` is a `bpmn:sendTask`, other connectors stay service tasks. A task implemented by a connector the person chose carries the matching Camunda Modeler element template (`modeler:template="<id>" modeler:templateVersion="<version>"`, namespace `xmlns:modeler="http://camunda.org/schema/modeler/1.0"`; ids and versions exist only in `.claude/skills/camunda7-bpmn/assets/element-templates/index.json` and the template files, e.g. `orkest.c7.mail-send` for `c7-mail`) and a `bpmn:documentation` line naming the connector and the choice id. A choice is used exactly as chosen (delegate: `camunda:delegateExpression`; external task: `camunda:type="external"` and topic; `c7-mail`: `camunda:connector` with a `mail-*` id; HTTP or SOAP: `http-connector` or `soap-http-connector`); never use Mail or Camunda Connect nobody chose. `graph_check` [3c] enforces it.
7. `node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs lint FILE` -> expect exit 0, no ERROR. WARN deploys but misbehaves: fix it or give it an owner and a disposition in the review. INFO lists the stubs. Findings and fixes: [references/execution-checklist.md](references/execution-checklist.md).
8. Write the activities spec for every stub and form stub (template `.claude/skills/camunda7-development/assets/activity-spec.template.md`; entry format in `camunda7-development` references/wiring-and-stubs.md).
9. Render and inspect the diagram at normal zoom when a viewer is available; say so when it could not be done. Never leave a server running.

## Decision table: gateways and events

| Need | Use | Never |
|---|---|---|
| One path of several | exclusive gateway with a `default` flow | all branches conditioned, no default |
| All paths | parallel gateway, no conditions on its flows | a condition on a parallel flow (ignored) |
| Some paths | inclusive gateway, closed by an inclusive gateway | a parallel join after it |
| Close a parallel split | parallel join | an exclusive join (duplicates the tail) |
| Technical failure retried | `asyncBefore` and `failedJobRetryTimeCycle` | retry logic in the delegate |
| Business failure | `BpmnError` with a declared `errorCode`, boundary error event | an error with no `errorCode` (catches any) |
| Deadline | timer boundary, ISO 8601 | `5m` or a cron in `timeDuration` |

## Tools

| Command | Purpose |
|---|---|
| `summarize FILE [--json]` | outline, per-node implementation, stubs, async, forms, decisionRef, historyTimeToLive |
| `layout IN [OUT] [--rebuild]` | diagram data; preserves `camunda:` |
| `validate FILE` | parse, missing shapes, overlaps, parse warnings |
| `lint FILE` | control flow, structure and Camunda execution problems (ERROR, WARN, INFO) |
| `diff A B` | semantic and implementation difference between two versions |
| `find FILE TERM` | find flow elements by name or type |

All run as `node .claude/skills/camunda7-bpmn/scripts/camunda-tool.mjs`. Groups are not auto-placed; place them in a modeler or say so.

## Done when

- `layout`, `validate` and `lint` all exit 0 on every process file, with no stub left unrecorded.
- Every executable process has `isExecutable="true"` and `camunda:historyTimeToLive`; no `zeebe:` and no `Camunda Cloud` anywhere.
- Every bean name and topic equals `workerBindings[]`; every user task has assignment and a form.
- The report says which checks ran, what was wired from the plan and what was stubbed.
