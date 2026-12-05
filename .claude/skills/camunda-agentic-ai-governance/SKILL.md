---
name: camunda-agentic-ai-governance
license: Proprietary
description: |
  Explains and fixes Agentic AI Governance rules (GOV-001 to GOV-050) of bpmnlint-plugin-orkest on Camunda 8 BPMN. Use when reading a GOV- lint finding, auditing a fresh .bpmn or checking compliance. Not for BPMN validity (use camunda-bpmn) or modeling the AI Agent (use camunda-ai-agents).
---

# Agentic AI Governance

The bpmnlint plugin `.claude/skills/camunda-bpmn/scripts/lint/bpmnlint-plugin-orkest` is the only implementation of the governance rules; its table `rules.json` (id, rule file, name, priority, group) is the single source of the rule count and priorities. This skill explains what each rule means and how to fix it: audit, edit the BPMN XML, audit again. Run it on top of a structurally sound process (`camunda-bpmn` owns structure, DI and gateway joins).

## Workflow

Copy this checklist and tick it off. It closes every task that creates or changes a `.bpmn` (generation, edit, import, merge).

```
- [ ] 1. If the process has an AI Agent host: read the template generation (below)
- [ ] 2. Run the audit
- [ ] 3. Fix each finding from its rule row
- [ ] 4. Re-run until no Critical or High finding remains
- [ ] 5. Report open Medium/Low findings and one line on what was fixed
```

1. **Generation.** Only an AI Agent host (an ad-hoc sub-process with the AI Agent template) has generation-specific fields. The project's version row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` names its `agentTemplate.generation` (`v1` or `v2`; `null` means no agent template for that version). The plugin picks the field paths by the host's own job type (`lib/agent-job-types.json`), so a path of the other generation counts as missing. Take the paths from `camunda-ai-agents` references/governance-fields.md, never from memory. All rules apply to both generations.
2. **Audit.** `python .claude/skills/camunda-agentic-ai-governance/scripts/governance_audit.py --project projects/<slug>` writes `<slug>-governance-report.json` and prints one line per finding: priority, `GOV-NNN`, file, rule name, element, message and `Fix:`. Exit 1 means a Critical or High finding, exit 2 means the lint toolchain could not run (run `npm install` in `.claude/skills/camunda-bpmn/scripts/lint`; a broken toolchain is never a clean result). For a dry run that leaves the report alone, add `--out <scratch path>`. Never write the report by hand: Stage 8 check [9] recomputes the findings and refuses a report that differs.
3. **Fix.** Find the rule by its `GOV-NNN` id or name in [governance-quick-lookup.md](references/governance-quick-lookup.md) (also lists a missing header or attribute), open its group file below, apply the Fix column with targeted XML edits. A finding naming a connector field: use the project's generation path (step 1).
4. **Repeat** step 2 until no Critical or High finding remains.
5. **Report** the remaining Medium and Low findings, and say so when something looks wrong but no rule covers it: never invent a requirement beyond the rules.

Project values (verb list, regions, owner teams, thresholds, approved connector prefixes, ...) live in `scripts/governance-config.json`; `node .claude/skills/camunda-bpmn/scripts/lint/sync-rc.mjs` writes them into `.bpmnlintrc`. Do not hard-code them in a fix. Table of commands and Desktop Modeler setup: `docs/bpmn-linting.md`.

## References

Read the group of the finding only:

- [governance-rules.md](references/governance-rules.md) - header conventions with an XML example, template generations, what no rule checks
- [governance-quick-lookup.md](references/governance-quick-lookup.md) - GOV id or missing header/attribute to rule name
- [governance-rules-1-agentic-ai.md](references/governance-rules-1-agentic-ai.md) - GOV-001 to GOV-010 Agentic AI (token limit, PII, model pinning, prompts, schema, tools)
- [governance-rules-2-advanced-architecture.md](references/governance-rules-2-advanced-architecture.md) - GOV-011 to GOV-015 retries, compensation, variable scoping, regions, signal start
- [governance-rules-3-operational-integrity.md](references/governance-rules-3-operational-integrity.md) - GOV-016 to GOV-020 boundary errors, timeouts, loops, correlation keys, candidate groups
- [governance-rules-4-architectural-standards.md](references/governance-rules-4-architectural-standards.md) - GOV-021 to GOV-025 job types, approved connectors, idempotency, call activities, secrets (not the same group as 7)
- [governance-rules-5-clean-modeling.md](references/governance-rules-5-clean-modeling.md) - GOV-026 to GOV-028 naming, XOR labels, complexity
- [governance-rules-6-ai-agentic.md](references/governance-rules-6-ai-agentic.md) - GOV-029 to GOV-030 confidence check, human-in-the-loop fallback
- [governance-rules-7-architecture.md](references/governance-rules-7-architecture.md) - GOV-031 to GOV-039 gateways, end and start events, versioning, links, lanes, escalation (not the same group as 4)
- [governance-rules-8-operational-resilience.md](references/governance-rules-8-operational-resilience.md) - GOV-040 to GOV-048 dead letter, incident hook, SLA, owner tags, circuit breaker, batch, timers, shutdown
- [governance-rules-9-provider-fallback.md](references/governance-rules-9-provider-fallback.md) - GOV-049 to GOV-050 provider chain and exhausted state (AI Agent processes only)
