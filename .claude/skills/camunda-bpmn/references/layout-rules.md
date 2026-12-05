# BPMN diagram layout

Write the process semantics only. Never compute or edit coordinates: the layout tool draws the whole `bpmndi` part and the audit checks it. Models converted from Camunda 7 keep their diagram instead ([migration-mode.md](migration-mode.md)).

## Draw and check

Run both after every model change:

```
node .claude/skills/camunda-bpmn/scripts/lint/bpmn-relayout.mjs <file> [--collapse <subProcessId,...>]
node .claude/skills/camunda-bpmn/scripts/bpmn-layout-audit.mjs <file>
```

- The first command rewrites only the diagram (the file needs none yet; missing diagram namespaces are added). Exit 1 writes nothing and says why.
- `--collapse` draws the named sub-processes collapsed, each with its own drill-down diagram. Later runs keep them collapsed; every other sub-process is drawn open. To open one again, delete the `BPMNDiagram` blocks and run it again.
- The audit needs zero errors (`Result: 0 error(s)`). `WARN EDGE_CROSSING` (lines that cross) may remain.

## Fix a finding in the model, never in the diagram

| Refusal or finding | Change in the model |
|---|---|
| `does not draw ...`: pool, lane, text annotation, group, data object or store, association other than compensation | Remove it; record roles in the traceability table and notes in `bpmn:documentation` |
| Lines or labels crowd one node (`PARALLEL_SEGMENTS`, `CROWDED_FLOWS`, `GATEWAY_EXIT`) | At most five branches out of one gateway and six flows into one event: add a gateway level or separate end events |
| Label findings | Shorten the label |
| `MISSING_*`, `ORPHAN_DI`, `DUPLICATE_DI`, `DETACHED_BOUNDARY`, `OUTSIDE_CONTAINER`, `WRONG_PLANE` | The diagram is stale or hand-edited: run the layout tool again |
| Quality gate `ULTRA_WIDE_LAYOUT` (more than eight top-level shapes, boundary events included, wider than 7:1) | Move a phase into a sub-process and collapse it |
| Anything that remains | Simplify that scope: move a phase into a collapsed sub-process |
