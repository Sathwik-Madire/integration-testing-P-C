# Assessment document template

## Contents
- Changes since the previous version
- 1. Scope (1.1 in scope, 1.2 out of scope, 1.3 target stack)
- 2. Inventory (2.1 summary, 2.2 processes, 2.3 element usage, 2.4 decisions, 2.5 forms, 2.6 Java, 2.7 external task topics, 2.8 tests, 2.9 configuration)
- 3. Capability flags
- 4. Findings by category (4.1 verified false positives)
- 5. Complexity per process
- 6. Blockers
- 7. Decisions needed
- 8. Effort estimate
- 9. Recommended plan
- 10. Data migration
- 11. Approval

Copy this structure into `projects/<slug>/docs/<slug>-assessment-vN.md`. Keep every heading and every table header, in this order. Replace `<...>` placeholders. A section with nothing to report contains the single line `None.`. Numbers come from `.claude/skills/c7-assessment/scripts/migration_query.py` output; never type a count you did not query.

---

```markdown
# <Project name> — Camunda 7 → 8 assessment (v<N>)

| Field | Value |
|---|---|
| Slug | `<slug>` |
| Source | `<sourceRoot from inventory meta, redacted if private>` |
| Snapshot | `projects/<slug>/c7-source/` |
| Inventory | `projects/<slug>/migration/<slug>-c7-inventory.json` (inventoryVersion <n>, tool <toolVersion>) |
| Target | Camunda <target version> (`executionPlatformVersion` <target version>.0) |
| Date | <YYYY-MM-DD> |
| Status | Draft for approval |

## Changes since v<N-1>

<Only from v2 on: bullet list of what changed and which decision answers caused it. v1: `None.`>

## 1. Scope

### 1.1 In scope

- <n> BPMN files, <n> executable processes
- <n> DMN files, <n> decisions
- <n> forms (<n> generated, <n> embedded, <n> Camunda Forms, <n> external, <n> expression, <n> without form)
- <n> Java classes with Camunda roles, <n> C7 test methods, <n> config files

### 1.2 Out of scope

- Running instances, history, identity data (see §10 Data migration)
- <anything else excluded, with reason — e.g. CMMN cases pending decision D-x>

### 1.3 Target stack

The stack of the `migration` block of the target version's row in `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json` (Java, Spring Boot, starter, CPT), form schemaVersion 18 (docs/migration-architecture.md section 1); state a deviation when the row records only the converter.

## 2. Inventory

### 2.1 Summary

| Kind | Count |
|---|---|
| Processes (executable / total) | <n> / <n> |
| Flow elements | <n> |
| Decisions | <n> |
| Expressions (juel / feel / script) | <n> / <n> / <n> |
| Forms | <n> |
| Java classes with Camunda roles | <n> |
| External task topics | <n> |
| C7 test methods | <n> |
| Findings (BLOCKER / TASK / WARNING / REVIEW / INFO) | <n> / <n> / <n> / <n> / <n> |

### 2.2 Processes

| Process id | Name | File | Executable | Flow nodes | versionTag | historyTTL | Complexity |
|---|---|---|---|---|---|---|---|
| `<id>` | <name> | `c7-source/...` | yes | <n> | <tag or —> | <ttl or —> | low/medium/high |

### 2.3 Element usage

| Process id | BPMN type | Count | Notable attributes / extensions |
|---|---|---|---|
| `<id>` | serviceTask | <n> | camunda:class ×<n>, delegateExpression ×<n>, external ×<n> |

### 2.4 Decisions

| Decision id | File | DMN version | Hit policy | Inputs / outputs / rules | Expression languages | Used by |
|---|---|---|---|---|---|---|
| `<id>` | `c7-source/...` | 1.1 | UNIQUE | 2 / 1 / 7 | feel, juel | `el:<proc>/<task>` |

### 2.5 Forms

| Owner | Surface | formKey / formRef (redacted) | Fields | File | Default handling (standard §5.9) |
|---|---|---|---|---|---|
| `el:<proc>/<task>` | generated | — | <n> | — | generate, review-gated |

### 2.6 Java

| Class | Roles | Bean name | Referenced by | C7 imports (top 3) |
|---|---|---|---|---|
| `com.acme.ChargeCardDelegate` | java-delegate | chargeCard | `el:<proc>/<task>` | `org.camunda.bpm.engine.delegate.*` |

### 2.7 External task topics

| Topic | Worker classes | Elements |
|---|---|---|

### 2.8 Tests

| Test | Kind | Deploys | Covers process |
|---|---|---|---|

### 2.9 Configuration

| File | `camunda.*` keys (values redacted) |
|---|---|

## 3. Capability flags

| Flag | Value | Evidence (node ids or files) |
|---|---|---|
| `has.juelMethodCalls` | true | `expr:12`, `expr:15` |

List every flag that is `true`; list `false` flags in one line underneath ("False: has.cmmn, has.signals, ...").

## 4. Findings by category

| Category | Severity | Count | Auto-fix | Handling | Owner (stage / skill) | Example nodes | Resolution approach |
|---|---|---|---|---|---|---|---|
| `conditional-flow` | TASK | 2 | yes | Stage work | models / c7-bpmn-conversion | `el:p/Task_A` | insert exclusive gateway, keep flow ids |

Sort by severity (BLOCKER, TASK, WARNING, REVIEW, INFO), then by count. Include `official-*` categories once the converter has run (they will appear only in later stages; in v1 write `n/a`).

### 4.1 Verified false positives

| Finding | Why it does not apply | Proposed verdict |
|---|---|---|

## 5. Complexity per process

| Process id | Label | Score | Override | Main drivers |
|---|---|---|---|---|
| `<id>` | medium | 18.5 | — | 3 scripts (9), 2 method calls (4), 1 generated form (2), ... |

Add one short paragraph per high-complexity process explaining what makes it hard.

## 6. Blockers

| # | Finding | Element / file:line | Why C8 cannot run it | Options | Open item |
|---|---|---|---|---|---|
| B-1 | F0007 `unsupported-element` | `el:p/Gateway_Complex` `c7-source/p.bpmn:88` | complex gateway not supported (standard §4) | (a) exclusive + parallel restructure (b) ... | OI-1 |

## 7. Decisions needed

<The output of `plan_interview.py render`, one row per decision, each with the person's answer. No decision is left open.>

| # | Question | Applies to | Options | Decision | How decided | Best practice | Consequence | Open item |
|---|---|---|---|---|---|---|---|---|
| D-1 | Which correlation key did C7 use for message `PaymentReceived`? | `el:p/Catch_Payment` | (a) `orderId` (found in `PaymentController.java:41`) (b) other | `orderId` | The person accepted the recommendation | Correlate on the business key the sender already has | key goes into `zeebe:subscription` | OI-2 |

## 8. Effort estimate

| Workstream | Low (pd) | High (pd) | Drivers |
|---|---|---|---|
| Models (BPMN + DMN) | | | |
| Forms | | | |
| Code migration | | | |
| Test migration | | | |
| Runtime verification | | | |
| **Total** | | | |

Multipliers applied: <list or "none">. Assumptions: <list>. Ranges are calibrated after the first migrated process.

## 9. Recommended plan

1. Target version: <target version> because <features needed>. <If a lower/higher target was requested, consequences.>
2. Stage order and skips: <e.g. forms stage skipped: no forms>.
3. Process order: <lowest complexity first; called processes before callers>.
4. Decisions to answer before model conversion: D-<n>, ...; before the code plan: D-<n>, ...
5. Risks: <transaction boundaries, eventual-consistency queries, at-least-once workers, ...>

## 10. Data migration

Running instances, history, and identity are not migrated by the model and code stages (standard §8); the Data Migrator is run only by Part 2 of `c7-data-migration` after explicit approvals. <Count of processes with a process-level none start event; whether target ≥ 8.9 with RDBMS secondary storage for history.> The `c7-data-migration` skill produces the advisory Data Migrator plan; it is referenced from `MIGRATION_REPORT.md`.

## 11. Approval

- [ ] Inventory and findings reviewed
- [ ] Blockers acknowledged and decisions D-1..D-n answered or deferred with owner
- [ ] Target version confirmed

After approval the inventory is immutable; corrections require a new inventory version.
```
