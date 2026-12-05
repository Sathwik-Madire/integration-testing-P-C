---
name: temporal-agentic-governance
license: Proprietary
description: "Audits AI agent safety, human approval gates, token boundaries and compliance for Temporal agentic workflows and writes the governance report. Use when a Temporal project has an AI agent or LLM workflow to review before approval or deployment. Not for building the agent (use temporal-ai-agents)."
argument-hint: "[project slug or agent workflow]"
---

# Temporal Agentic AI Governance

Enforces production-grade governance, safety boundaries, and compliance rules on AI Agents running inside Temporal workflows.

When `has.aiAgentSubprocess=true`, this skill audits the workflow and outputs `projects/<slug>/<slug>-governance-report.json`.

## Steps

1. Read the workflow and activity code that implements the agent.
2. Check each rule GOV-01 to GOV-06 below and record each violation with its location.
3. Write the governance report in the contract below; fix CRITICAL and HIGH violations and re-audit until none remain.

---

## The 6 Golden Rules of Agent Governance

| Rule | Category | Requirement | Severity |
|---|---|---|---|
| **GOV-01** | **Human-in-the-Loop** | Every sensitive tool (payments, DB delete, email/SMS) must require a validated Temporal Signal before invocation | **CRITICAL** |
| **GOV-02** | **Loop Bounding** | Every agentic loop must enforce a hard upper bound (e.g. `maxTurns <= 20`) to prevent infinite token burn | **CRITICAL** |
| **GOV-03** | **Execution Timeout** | Workflow must set `workflowExecutionTimeout` or `workflowRunTimeout` | **HIGH** |
| **GOV-04** | **Activity Isolation** | All LLM API calls and tool calls must be isolated inside Activities with explicit `startToCloseTimeout` and rate-limit backoff | **HIGH** |
| **GOV-05** | **Prompt Sanitization** | External user input must be sanitized and isolated from system instruction prompts to mitigate indirect prompt injection | **MEDIUM** |
| **GOV-06** | **Audit Trail** | All LLM completions, tool arguments, and human approvals are recorded in Temporal Event History **and** exported to durable storage (history is deleted after the namespace retention period, e.g. 1–90 days; enable Archival or write an audit activity) | **HIGH** |

---

## Governance Audit Report Contract

The audit produces `projects/<slug>/<slug>-governance-report.json`:
```json
{
  "projectSlug": "my-agent",
  "auditedAt": "2026-10-16T16:00:00Z",
  "aiTier": "full-agent",
  "violations": [
    // each: {"ruleId": "GOV-01".."GOV-06", "severity": "CRITICAL|HIGH|MEDIUM", "location": "src/workflows/agent.ts:42", "detail": "..."}
  ],
  "passedRules": [
    "GOV-01: Human-in-the-loop approval gate verified on executePayment",
    "GOV-02: Hard turn limit enforced (turn < 15)",
    "GOV-03: Workflow run timeout set to 2 hours",
    "GOV-04: Activities have 2m startToCloseTimeout and exponential backoff",
    "GOV-05: Input sanitized before prompt construction",
    "GOV-06: Full event history recording active"
  ],
  "summary": "APPROVED — Zero critical or high violations."
}
```
`graph_check.py` Check [9] reads this file during Stage 8 and blocks deployment if any CRITICAL or HIGH violation remains, or if any of GOV-01..GOV-06 is neither in `passedRules` nor in `violations`. `passedRules` entries must start with the rule ID (`"GOV-01: ..."`). The comment inside `violations` above is illustrative; the real file must be plain JSON.
