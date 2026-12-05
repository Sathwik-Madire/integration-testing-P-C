# Zeebe Extensions and Variable Management

Camunda 8 (Zeebe) extends BPMN with the `zeebe` namespace for execution-specific configuration. Sections marked 8.10+ apply only when the target cluster runs 8.10 or later (see `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`); older engines reject them.

## Contents

- Variable Scopes; Input/Output Mappings
- Task Definition; Form Definition; Assignment Definition; Task Headers
- Script Task; Called Decision (DMN, with 8.10+ FEEL version); Called Element (Business ID, 8.10+)
- Job Priority (8.10+)
- Execution Listeners (8.10 additions)
- Multi-Instance Loop
- Secrets (including `camunda.secrets.*`, 8.10+)
- Message Subscription

## Variable Scopes

Camunda uses a hierarchical scope system:

1. **Process Instance Scope (Root)**: Variables visible to all elements
2. **Element Instance Scope (Child)**: Created by subprocesses, activities with input mappings, multi-instance loops
   - Can access own scope AND all parent scopes
   - Variables shadow parent scope variables with the same name

### Variable Propagation

- **Task completes** → local variables merge into parent scope
- **New variables** are created in root scope by default
- **Existing variables** are updated in the scope where they exist
- **Input mappings** create a child scope with local variables
- **Output mappings** control which variables propagate back (overrides default "merge all" behavior)

## Input/Output Mappings

### Input Mappings

Create local variables in an element's scope BEFORE execution:

```xml
<zeebe:ioMapping>
  <!-- Simple: copy variable -->
  <zeebe:input source="=orderId" target="reference" />

  <!-- Nested property access -->
  <zeebe:input source="=customer.name" target="senderName" />

  <!-- Build nested structure -->
  <zeebe:input source="=customer" target="sender.name" />
  <zeebe:input source="=iban" target="sender.iban" />

  <!-- Static value (no = prefix) -->
  <zeebe:input source="GET" target="method" />

  <!-- FEEL expression -->
  <zeebe:input source="=&quot;https://api.example.com/users/&quot; + string(userId)" target="url" />
</zeebe:ioMapping>
```

### Output Mappings

Control which variables propagate to parent scope AFTER execution:

```xml
<zeebe:ioMapping>
  <!-- Extract specific field -->
  <zeebe:output source="=result.status" target="paymentStatus" />

  <!-- Multiple outputs -->
  <zeebe:output source="=result.transactionId" target="transactionId" />
  <zeebe:output source="=result.amount" target="paidAmount" />

  <!-- Build nested output -->
  <zeebe:output source="=transactionId" target="order.transactionId" />
</zeebe:ioMapping>
```

When output mappings are defined, ONLY mapped variables propagate. Unmapped local variables are discarded.

#### End events accept `<zeebe:ioMapping>` too

Useful when the final structure of a process variable needs to be reshaped right before completion without adding a downstream script task. The output mapping fires when the end event completes and writes to the enclosing scope (process instance, or parent subprocess for nested end events).

```xml
<bpmn:endEvent id="End_OrderProcessed">
  <bpmn:extensionElements>
    <zeebe:ioMapping>
      <zeebe:output source='={ status: orderStatus, total: orderTotal }' target="orderSummary" />
    </zeebe:ioMapping>
  </bpmn:extensionElements>
</bpmn:endEvent>
```

### Variable Context by Element Type

| Context | Access |
|---------|--------|
| Gateway conditions | Parent scope variables |
| Input mappings (source) | Parent scope variables |
| Output mappings (source) | Local scope variables (created by task) |
| Form default values | Parent scope variables |
| Timer expressions | Parent scope variables |
| Script expressions | Local scope (with input mappings) or parent scope |

## Task Definition

For service tasks with custom job workers:

```xml
<zeebe:taskDefinition type="payment-processor" retries="3" />
```

- `type`: Must exactly match the worker's registered task type (case-sensitive)
- `retries`: Number of retry attempts on failure (default: 3)

## Form Definition

Link a user task to a Camunda Form. **Always use the Camunda user task implementation (`<zeebe:userTask/>` + `formId`) for new processes.** The older job-worker user task (no `<zeebe:userTask/>`, form linked via `formKey`, job type `io.camunda.zeebe:userTask`) has been deprecated since Camunda 8.8 and is still deprecated, not removed, in 8.10. Tasklist V1, which rendered it, was removed in 8.10, so never write new ones.

### Current — Camunda user task with linked Camunda Form

```xml
<bpmn:userTask id="ReviewInvoice" name="Review invoice">
  <bpmn:extensionElements>
    <zeebe:userTask />
    <zeebe:formDefinition formId="review-invoice-form" />
  </bpmn:extensionElements>
</bpmn:userTask>
```

- `<zeebe:userTask/>` (empty self-closing tag) is **required** — its presence is what makes this a Camunda user task. Omitting it falls back to the deprecated job-worker implementation.
- `formId` matches the `id` field in the corresponding `.form` JSON file.
- Default binding is `latest` (form version resolved at task creation). To pin: add `bindingType="deployment"` (form version from the same deployment) or `bindingType="versionTag" versionTag="v1.0"` (a specific tagged version).

### Current — Camunda user task with an external (custom) form

```xml
<zeebe:userTask />
<zeebe:formDefinition externalReference="custom-form-key" />
```

Use `externalReference` (not `formKey`) when the form lives in an external form renderer rather than a deployed Camunda Form.

### Deprecated — do not write

A `<bpmn:userTask>` without `<zeebe:userTask/>` and with `<zeebe:formDefinition formKey="..."/>` is the legacy job-worker user task (deprecated since 8.8; Tasklist V1 removed in 8.10). If you find this in an existing process, add `<zeebe:userTask />` and rename `formKey` → `formId` (or `externalReference` for external forms).

## Assignment Definition

```xml
<zeebe:assignmentDefinition
  assignee="=initiator"
  candidateGroups="finance-team"
  candidateUsers="user1,user2" />
```

- `assignee`: Direct assignment (bypasses claiming)
- `candidateGroups`: Group-based (users claim from group) — preferred
- `candidateUsers`: Comma-separated user IDs

## Task Headers

Key-value pairs passed to job workers:

```xml
<zeebe:taskHeaders>
  <zeebe:header key="resultVariable" value="apiResponse" />
  <zeebe:header key="resultExpression" value="={user: response.body}" />
  <zeebe:header key="errorExpression" value="=if response.statusCode &gt;= 400 then bpmnError(&quot;HTTP_ERROR&quot;, string(response.statusCode)) else null" />
</zeebe:taskHeaders>
```

Common headers for HTTP connector:
- `resultVariable`: Store raw response
- `resultExpression`: FEEL expression to extract specific values
- `errorExpression`: FEEL expression to throw BPMN error on failure

## Script Task

```xml
<zeebe:script expression="=now()" resultVariable="currentTime" />
```

The expression is a FEEL expression. Result is stored in `resultVariable`.

## Called Decision (DMN)

```xml
<zeebe:calledDecision decisionId="risk-assessment" resultVariable="riskLevel" />
```

**8.10+: decision version selected by FEEL.** `versionTag` accepts a FEEL expression that must return a string. It is evaluated after input mappings, at activation, and again when an incident is resolved. `decisionId` can be an expression too:

```xml
<zeebe:calledDecision decisionId="=&quot;shipping_box_size_&quot; + countryCode" bindingType="versionTag" versionTag="=decisionVersion" resultVariable="boxSize" />
```

## Called Element (Call Activity)

```xml
<zeebe:calledElement processId="payment-process" propagateAllChildVariables="false" />
```

Set `propagateAllChildVariables="false"` and use explicit output mappings for cleaner variable management.

**Business ID propagation (8.10+).** By default the child inherits the parent's Business ID (set via `businessId` on create-instance, max 256 chars). Override it with a literal or a FEEL expression; `""` or `=null` gives the child no Business ID:

```xml
<zeebe:calledElement processId="payment-process" propagateAllChildVariables="false" businessId="=camunda.processInstance.businessId + &quot;-pay&quot;" />
```

The FEEL context exposes `camunda.processInstance.key` and `camunda.processInstance.businessId`.

## Job Priority (8.10+)

Jobs with a higher priority are activated first (default `0`, signed int32, FIFO within a priority, ordered per partition). Set a default on the process and override it per task. Supported on service, send, script and business rule tasks implemented as job workers. The value can be a literal or a FEEL expression, evaluated when the job is created:

```xml
<bpmn:process id="claims" isExecutable="true">
  <bpmn:extensionElements>
    <zeebe:jobPriorityDefinition priority="10" />
  </bpmn:extensionElements>
  <bpmn:serviceTask id="ScoreClaim" name="Score claim">
    <bpmn:extensionElements>
      <zeebe:taskDefinition type="score-claim" retries="3" />
      <zeebe:jobPriorityDefinition priority="=if vip then 90 else 10" />
    </bpmn:extensionElements>
  </bpmn:serviceTask>
</bpmn:process>
```

Pull activation is priority-aware automatically, with no worker flag. Job streaming ignores priority, and nothing prevents low-priority jobs from starving. The create-instance API has no `priority` field: priority is only modeled in BPMN, or changed at runtime through the jobs API.

## Execution Listeners — 8.10 additions

The valid `eventType` values are `start`, `end`, `beforeAll` (8.10+) and `cancel` (8.10+).

- **`cancel`** is allowed **only on the `bpmn:process` element**. It runs when an instance is terminated, after all children have terminated and before the final terminated state. The listener job's variables merge into the process scope. Use it for audit or cleanup on cancellation.
- **`beforeAll`** is allowed only on **multi-instance activities**. It runs once, after the body's input mappings and **before** `inputCollection` is evaluated. Use it to build or fetch the collection.
- Since 8.10, a listener can carry its own nested `<zeebe:taskHeaders>`. These override the element's headers on a key conflict.

```xml
<bpmn:process id="order" isExecutable="true">
  <bpmn:extensionElements>
    <zeebe:executionListeners>
      <zeebe:executionListener eventType="cancel" type="audit-cancellation" retries="3" />
    </zeebe:executionListeners>
  </bpmn:extensionElements>
  <bpmn:serviceTask id="NotifyParties" name="Notify parties">
    <bpmn:extensionElements>
      <zeebe:taskDefinition type="notify-party" />
      <zeebe:executionListeners>
        <zeebe:executionListener eventType="beforeAll" type="load-parties" />
      </zeebe:executionListeners>
    </bpmn:extensionElements>
    <bpmn:multiInstanceLoopCharacteristics>
      <bpmn:extensionElements>
        <zeebe:loopCharacteristics inputCollection="=parties" inputElement="party" />
      </bpmn:extensionElements>
    </bpmn:multiInstanceLoopCharacteristics>
  </bpmn:serviceTask>
</bpmn:process>
```

## Multi-Instance Loop

```xml
<zeebe:loopCharacteristics
  inputCollection="=items"
  inputElement="item"
  outputCollection="results"
  outputElement="=result" />
```

## Secrets

Reference cluster secrets in connector configurations:

```xml
<zeebe:input source="{{secrets.API_KEY}}" target="authentication.apiKey" />
```

Secrets are resolved at runtime by the Camunda platform. Never hardcode credentials.

### Centralized secret references (8.10+)

8.10 adds engine-side secret resolution with FEEL. The broker resolves the reference at job activation, and the value is never written to state, exports, backups, Operate, Tasklist or logs. The stored variable keeps the placeholder:

```xml
<zeebe:input source="=camunda.secrets.API_TOKEN" target="apiToken" />
<zeebe:input source="=&quot;Bearer &quot; + camunda.secrets.API_TOKEN" target="authHeader" />
<zeebe:input source="=camunda.secrets.`db-password`" target="dbPassword" />
```

Rules:
- Use it only in **input mappings on job-creating elements**: service, send, script and business rule tasks, ad-hoc subprocesses, and similar.
- Names that contain a dash need backticks.
- These forms are rejected at deployment: a quoted string (`="camunda.secrets.X"`), and a reference inside a list or inside an `if`-built context.
- A process variable named `camunda` shadows the namespace, so don't create one.
- `{{secrets.NAME}}` is the **legacy** secret reference. The connector runtime still resolves it and it remains fully supported for connector templates. Keep `{{secrets.*}}` wherever a connector template writes it. Use `camunda.secrets.*` for job-worker inputs on 8.10 clusters.

## Message Subscription

For message correlation on intermediate catch events:

```xml
<bpmn:message id="Message_1" name="payment-received">
  <bpmn:extensionElements>
    <zeebe:subscription correlationKey="=orderId" />
  </bpmn:extensionElements>
</bpmn:message>
```

The correlation key must be unique per waiting instance to ensure correct routing.
