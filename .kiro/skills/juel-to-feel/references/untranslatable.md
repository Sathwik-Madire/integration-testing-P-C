# Untranslatable JUEL: decision table

The translator returns `feel=None` with a `classification` and `reason`. Real results:

| JUEL | classification | reason (tool text) |
|---|---|---|
| `${mailService.sendReminder(execution)}` | `method-call` | method call 'mailService.sendReminder(...)' has no FEEL equivalent |
| `${dateTime().plusDays(3).toDate()}` | `method-call` | method call '<expr>.toDate(...)' has no FEEL equivalent |
| `${'/invoices/'.concat(invoiceNumber)}` | `method-call` | method call '<expr>.concat(...)' has no FEEL equivalent |
| `${execution.getVariable('x')}` | `execution-access` | 'execution...getVariable()' calls the Camunda 7 engine API |
| `${task.assignee}` | `execution-access` | 'task.assignee' reads Camunda 7 engine state; pass it as a variable instead |

## Options, in this order (repo standard §5.2; the first that fits wins)
1. **Pure rewrite you can state exactly** (no engine state, no side effects). Proposed rewrites; each one was checked with `c8ctl feel evaluate ... --engine local` only where noted:
   | JUEL | FEEL proposal | Checked |
   |---|---|---|
   | `${'/a/'.concat(x)}` | `="/a/" + string(x)` | yes (feelin: `/invoices/42` for `invoiceNumber=42`) |
   | `${dateTime().plusDays(3)...}` for a due date | `=now() + duration("P3D")` | yes (feelin returned a date-time with zone; `zeebe:taskSchedule` needs ISO 8601 with timezone per docs) |
   | `${execution.getVariable("x")}` | `=x` (the variable directly) | not run |
   Record the rewrite as `fixed` with the original text.
2. **Precompute in a worker**: a preceding service task (or a listener job, execution listeners need 8.6+ per std §5.11) writes the value to a variable; the model reads `=variable`. Changes the model: USER decides.
3. **Move the rule into DMN** when it is a business rule: USER decides (see c7-dmn-conversion).
4. **Engine data** (`execution.processBusinessKey`, `task.assignee`, `initiator`): pass as a process variable set by the starter app or a worker (std §5.2, §5.1). Record an `openItems[]` entry with the question "who sets this variable".

If none fits, record `openItems[]` (`status: "open"`) with the expression, element id and options. Never leave a `${...}` in a converted `.bpmn`/`.dmn` without an open finding.

Docs: C8 expressions can access only process-instance variables, so bean calls must move into workers (https://docs.camunda.io/docs/guides/migrating-from-camunda-7/conceptual-differences/).
