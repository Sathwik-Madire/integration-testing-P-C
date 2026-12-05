# Runtime compatibility categories

Read this before deploy or test runs against a real Camunda 8 runtime, after the **Validate** steps in SKILL.md are clean. Lint the full set of `.bpmn` files you intend to deploy (single file or directory set; discovery and lint commands are in `bpmn-lint.md`), not one representative file. A clean lint is required but is not a deployment-success guarantee.

| Category | What it usually means | Typical fix |
|---|---|---|
| Implementation extensions | Required Zeebe extension missing for the BPMN element type | Add the missing `<zeebe:taskDefinition>`, `<zeebe:calledDecision>`, `<zeebe:userTask />`, etc. |
| FEEL / expression parsing | Legacy or invalid expression syntax | Rewrite to Camunda 8 FEEL and validate with **camunda-feel**. |
| I/O mapping | Mapping syntax not valid for runtime evaluation | Use valid FEEL in `source`/`target` mappings. |
| Unsupported structure | BPMN construct is incompatible with runtime constraints | Remodel using supported gateways/events/tasks. |
| Timer/event config | Event definition present but invalid at runtime | Correct the timer/event definition shape and expression. |

If a rule is unclear, inspect the exact lint message, map it back to the BPMN element, then fix the smallest possible section.
