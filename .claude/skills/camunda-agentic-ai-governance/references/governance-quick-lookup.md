# Governance quick lookup

Look up a finding by its `GOV-NNN` id (third column) or by what is missing (first column), then open the rule's group file listed in SKILL.md.

| If you're missing... | Rule | Id |
|---|---|---|
| `max_tokens` (or the connector's `provider.<type>.model.parameters.maxTokens`) | Token Limit Guardrail | GOV-001 |
| `redact_pii` | PII Redaction Check | GOV-002 |
| `model_version` (not `latest`) | Model Version Locking | GOV-003 |
| `use_semantic_cache` | Semantic Cache Toggle | GOV-004 |
| `prompt_registry_id` (`PR-[0-9]+`) | System Prompt Versioning | GOV-005 |
| `response_schema_id` | Output Schema Validation | GOV-006 |
| `temperature` within `deterministicTemperatureMax` (deterministic tasks) | Temperature Bound | GOV-007 |
| `zeebe:input` count ≤ 10 | Context Window Warning | GOV-008 |
| `agent_role` | Agent Identity Audit | GOV-009 |
| `authorized_tools` | Tool-Use Authorization | GOV-010 |
| `retries` + `retry_policy` | Job Retries Backoff | GOV-011 |
| Compensation boundary event | Compensation Handler | GOV-012 |
| Explicit `zeebe:ioMapping` input/output | Variable Scoping Guard | GOV-013 |
| `primary_region` / `failover_region` | Multi-Region Cluster Pinning | GOV-014 |
| Signal start restricted to `Admin` namespace | Signal Start Restriction | GOV-015 |
| Error boundary event | Mandatory Boundary Error | GOV-016 |
| Timer boundary event | Timeout Guardrail | GOV-017 |
| `loopCharacteristics` / `loopCount` | Safe Loop Counter | GOV-018 |
| `zeebe:subscription correlationKey` | Message Correlation Key | GOV-019 |
| `candidateGroups` (not `assignee`) | User Task Candidate Groups | GOV-020 |
| Non-empty, namespaced job `type` | Zeebe Job Type Check | GOV-021 |
| Approved connector ID | Private Connector Enforcement | GOV-022 |
| `idempotency-key` | Idempotency Header | GOV-023 |
| `processId` + explicit `propagateAllChildVariables` | Call Activity Versioning | GOV-024 |
| `{{secrets.X}}` or `=camunda.secrets.X` values | Secret Management | GOV-025 |
| Verb-Noun element name | Verb-Noun Naming | GOV-026 |
| Gateway question label + flow labels | XOR Gateway Labeling | GOV-027 |
| Flow elements within `complexityLimit` | Complexity Threshold | GOV-028 |
| `min_confidence` | Agent Confidence Check | GOV-029 |
| Low-confidence fallback gateway | Human-in-the-Loop (HITL) Fallback | GOV-030 |
| Matching parallel join for each split | Parallel Gateway Balance | GOV-031 |
| No Terminate End Event inside a sub-process | Terminate End Event Guard | GOV-032 |
| Typed start event (sub-process/event sub-process) | Start Event Type Restriction | GOV-033 |
| `process_version` (semver) | Process Versioning Tag | GOV-034 |
| Matching Link Catch for each Link Throw | Link Event Pair Validation | GOV-035 |
| Error boundary event on sub-process | Subprocess Boundary Check | GOV-036 |
| Non-empty `flowNodeRef` per lane | Dead Lane Detection | GOV-037 |
| `propagateAllChildVariables="false"` + explicit `zeebe:input` | Call Activity Input Mapping | GOV-038 |
| Escalation boundary event alongside timer | Escalation Handler Required | GOV-039 |
| Dead-letter handler after retries exhausted | Dead Letter Queue Binding | GOV-040 |
| `incident_notification_target` | Incident Notification Hook | GOV-041 |
| `sla_duration` (ISO 8601) | SLA Metadata Declaration | GOV-042 |
| `owner_team` (process-level) | Process Observability Tags | GOV-043 |
| `circuit_breaker_enabled` + `failure_threshold` | Circuit Breaker Pattern | GOV-044 |
| `owner_team` (task-header level) | Worker Health Tag | GOV-045 |
| `max_batch_size` | Batch Size Guard | GOV-046 |
| No hardcoded `timeDate` literal | Clock-Sensitive Timer Audit | GOV-047 |
| `cancellation_handler` | Graceful Shutdown Signal | GOV-048 |
| `llm.providers` with one agent per provider, each with its own secret | Provider Fallback Declared | GOV-049 |
| Alert step, timer catch and no end event after every provider failed | Exhausted State Non-Terminal | GOV-050 |
