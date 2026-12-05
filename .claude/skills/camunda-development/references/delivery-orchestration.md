# Multi-artifact delivery orchestration (BPMN + workers + DMN + forms)

## Contents

- Steps

## Steps

When a process spans multiple service tasks, user tasks, and business-rule tasks, orchestrate implementation as a structured handoff instead of ad-hoc generation:

1. Build an explicit implementation plan from the BPMN:
   - service task / message event integration points → connector or worker path
   - user tasks with `formId` → `.form` deliverables
   - business-rule tasks with `decisionId` → `.dmn` deliverables
2. Review and approve that plan before generating artifacts.
3. Implement independent domains in parallel where safe:
   - workers/connectors
   - DMN decisions
   - forms
   - BPMN execution wiring updates
4. Run domain validation loops:
   - BPMN: `c8ctl bpmn lint` (and compatibility checks as needed)
   - DMN: `node .claude/skills/camunda-bpmn/scripts/lint/node_modules/dmnlint/bin/dmnlint.js` (the pinned dmnlint of .claude/skills/camunda-bpmn/scripts/lint) (structural) + FEEL/hit-policy test execution (see **camunda-dmn**)
   - Forms: JSON schema validity — required fields, `schemaVersion`, component `key` uniqueness (see **camunda-forms**)
5. Run a cross-artifact wiring audit before deployment:
   - every non-connector `taskDefinition type` (typically job types **without** connector-style colons) is implemented by a worker; connector runtime task types (the colon-style job types set by connector templates) are resolved by connector templates/runtime, not custom workers
   - every referenced `formId` exists and matches form `id`
   - every referenced `decisionId` exists in deployed DMN resources
6. Deploy only categories that are validation-clean; if a category is intentionally excluded, record that explicitly and keep release status as partial until fixed.

This keeps large Camunda deliveries deterministic, reviewable, and safe to iterate.
