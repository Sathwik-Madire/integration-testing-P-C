# C7 → C8 element, attribute, and extension mapping

## Contents
- 1. Definitions and process
- 2. Events (2.1 message, 2.2 timers, 2.3 signals, 2.4 conditional, 2.5 errors and escalations)
- 3. Gateways and sequence flows
- 4. Tasks (4.1 service/send, 4.2 input/output mappings, 4.3 business rule, 4.4 script, 4.5 user, 4.6 manual/undefined/receive)
- 5. Subprocesses and call activities
- 6. Multi-instance and loops
- 7. Listeners (7.1 execution, 7.2 task)
- 8. Not supported
- 9. Documentation-only elements

One row per construct in `.claude/standards/migration.md` §4–§5, with the C8 result, the minimum C8 version, the finding category (§7), and a before/after snippet. The standard is authoritative; this file shows *how* each rule looks in XML.

Conventions for every snippet:

- Fragments assume the prefixes declared on `bpmn:definitions`: `bpmn`, `bpmndi`, `dc`, `di`, `xsi` (`http://www.w3.org/2001/XMLSchema-instance`), `camunda` (C7 only), `zeebe`, `modeler` (C8 only). URIs are in standard §2.
- `bpmn:extensionElements` is always the first child after `bpmn:documentation`.
- "Version" is the minimum C8 version. Supported targets are 8.8, 8.9 (default), 8.10, so anything ≤ 8.8 is always available; rows above 8.8 are gated.
- Ids in snippets are illustrative; in real files keep the C7 ids.

---

## 1. Definitions and process (standard §2, §5.1)

| C7 | C8 | Version | Category |
|---|---|---|---|
| `xmlns:camunda` on definitions | removed once no `camunda:` node remains | — | `namespace` |
| no Zeebe/Modeler namespaces | `xmlns:zeebe`, `xmlns:modeler`, `modeler:executionPlatform="Camunda Cloud"`, `modeler:executionPlatformVersion="<target>.0"` | — | `namespace` |
| `exporter`/`exporterVersion` | keep as is (informational) | — | — |
| definitions-level `expressionLanguage` (XPath leftover) | removed | — | `attribute-removed` |
| `isExecutable="true"` | kept, mandatory | — | — |
| `camunda:versionTag="v3"` | `<zeebe:versionTag value="v3"/>` in process extensionElements | 8.6 | `attribute-removed` (INFO) if not mapped |
| `camunda:historyTimeToLive`, `camunda:isStartableInTasklist`, `camunda:candidateStarterUsers`, `camunda:candidateStarterGroups`, `camunda:jobPriority`, `camunda:taskPriority` | removed | — | `attribute-removed` (INFO) |
| `camunda:initiator="starter"` on start event | removed; callers pass `starter` | — | `initiator` (TASK) |
| `camunda:asyncBefore`, `camunda:asyncAfter`, `camunda:exclusive` | removed | — | `attribute-removed` (INFO); see standard §6 |
| `camunda:failedJobRetryTimeCycle` on a job element | `retries="<n>"` on `zeebe:taskDefinition` | — | REVIEW (backoff moves to the worker) |
| `camunda:failedJobRetryTimeCycle` elsewhere | removed | — | `attribute-removed` |

Note on `camunda:jobPriority`: the standard maps it to *removed*. The official converter writes `zeebe:jobPriorityDefinition` when the target is 8.10. Keep whatever the standard says (removed) unless the user explicitly decides otherwise for an 8.10 target; record the decision.

Before:

```xml
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
                  xmlns:camunda="http://camunda.org/schema/1.0/bpmn"
                  id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:process id="order-process" isExecutable="true"
                camunda:versionTag="v3" camunda:historyTimeToLive="180">
    <bpmn:startEvent id="StartEvent_1" camunda:initiator="starter" camunda:asyncAfter="true"/>
  </bpmn:process>
</bpmn:definitions>
```

After (target 8.9):

```xml
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
                  xmlns:zeebe="http://camunda.org/schema/zeebe/1.0"
                  xmlns:modeler="http://camunda.org/schema/modeler/1.0"
                  id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn"
                  modeler:executionPlatform="Camunda Cloud" modeler:executionPlatformVersion="<target>.0">
  <bpmn:process id="order-process" isExecutable="true">
    <bpmn:extensionElements>
      <zeebe:versionTag value="v3"/>
    </bpmn:extensionElements>
    <bpmn:startEvent id="StartEvent_1"/>
  </bpmn:process>
</bpmn:definitions>
```

Retry cycle:

```xml
<!-- C7 -->
<bpmn:serviceTask id="ChargeCard" camunda:class="com.acme.ChargeCardDelegate">
  <bpmn:extensionElements>
    <camunda:failedJobRetryTimeCycle>R5/PT10M</camunda:failedJobRetryTimeCycle>
  </bpmn:extensionElements>
</bpmn:serviceTask>
<!-- C8 -->
<bpmn:serviceTask id="ChargeCard">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="chargeCardDelegate" retries="5"/>
  </bpmn:extensionElements>
</bpmn:serviceTask>
```

The 10-minute backoff is not expressible in the model; the worker passes it when failing the job (`CamundaError.jobError(..., retryBackoff)`), recorded in `jobTypeBindings[].notes`.

---

## 2. Events (standard §4, §5.10)

| C7 construct | C8 | Version | Category |
|---|---|---|---|
| None start / none end / terminate end | unchanged | — | — |
| Message start event | unchanged; **no** subscription | — | — |
| Message intermediate catch, message boundary, receive task | `zeebe:subscription correlationKey="=..."` on the referenced `bpmn:message` | — | `message-correlation` (TASK when key unknown) |
| Message throw / message end | becomes a job (same as send task) when it had a C7 implementation | — | `job-type-derived` |
| Timer start/intermediate/boundary | literal kept, JUEL → FEEL | — | `timer` |
| Timer type not allowed on that event | — | — | `timer-unsupported` (WARNING) |
| Signal start | unchanged | 8.2 | — |
| Signal throw with `camunda:in variables="all"` | removed; variables passed via input mappings | — | TASK |
| Conditional start / intermediate / boundary | kept, FEEL condition, `id` on `conditionalEventDefinition` | **8.9** | `conditional-event` |
| `camunda:variableEvents="create,update"` | `<zeebe:conditionalFilter variableEvents="create, update"/>` | 8.9 | `conditional-event` |
| `camunda:variableEvents` containing `delete`, `camunda:variableName` | not supported | — | `conditional-event` finding (REVIEW/TASK) |
| Error start/boundary/end | kept; `errorCode` must be a literal | — | — |
| `camunda:errorCodeVariable`, `camunda:errorMessageVariable` | removed | — | `error-code-variable` (TASK) |
| Escalation events | kept; code literal | 8.2 | — |
| Compensation throw/boundary/handler | kept | 8.5 | — |
| Compensation event subprocess | not supported | — | `unsupported-element` (BLOCKER) |
| Link events | kept | — | — |
| Cancel event, transaction subprocess | not supported | — | `unsupported-element` (BLOCKER) |
| Multiple / parallel-multiple events | not supported | — | `unsupported-element` (BLOCKER) |

### 2.1 Message catch with correlation key

```xml
<!-- C7 -->
<bpmn:message id="Message_Payment" name="PaymentReceived"/>
<bpmn:intermediateCatchEvent id="WaitForPayment">
  <bpmn:messageEventDefinition id="MessageEventDefinition_1" messageRef="Message_Payment"/>
</bpmn:intermediateCatchEvent>
<!-- C8: key from the C7 code that correlated the message, e.g. correlateMessage("PaymentReceived").processInstanceVariableEquals("orderId", ...) -->
<bpmn:message id="Message_Payment" name="PaymentReceived">
  <bpmn:extensionElements>
    <zeebe:subscription correlationKey="=orderId"/>
  </bpmn:extensionElements>
</bpmn:message>
<bpmn:intermediateCatchEvent id="WaitForPayment">
  <bpmn:messageEventDefinition id="MessageEventDefinition_1" messageRef="Message_Payment"/>
</bpmn:intermediateCatchEvent>
```

If the same `bpmn:message` is used by a start event and a catch event, the subscription still lives on the message; start events ignore it. A message name that was a JUEL expression (`${'Payment-' += region}`) becomes FEEL (`="Payment-" + region`).

### 2.2 Timers

```xml
<!-- C7 -->
<bpmn:boundaryEvent id="Reminder" attachedToRef="ReviewOrder" cancelActivity="false">
  <bpmn:timerEventDefinition id="TimerEventDefinition_1">
    <bpmn:timeDuration xsi:type="bpmn:tFormalExpression">${reminderDelay}</bpmn:timeDuration>
  </bpmn:timerEventDefinition>
</bpmn:boundaryEvent>
<bpmn:startEvent id="EveryMorning">
  <bpmn:timerEventDefinition id="TimerEventDefinition_2">
    <bpmn:timeCycle xsi:type="bpmn:tFormalExpression">0 0 9 ? * MON-FRI</bpmn:timeCycle>
  </bpmn:timerEventDefinition>
</bpmn:startEvent>
<!-- C8 -->
<bpmn:boundaryEvent id="Reminder" attachedToRef="ReviewOrder" cancelActivity="false">
  <bpmn:timerEventDefinition id="TimerEventDefinition_1">
    <bpmn:timeDuration xsi:type="bpmn:tFormalExpression">=reminderDelay</bpmn:timeDuration>
  </bpmn:timerEventDefinition>
</bpmn:boundaryEvent>
<bpmn:startEvent id="EveryMorning">
  <bpmn:timerEventDefinition id="TimerEventDefinition_2">
    <bpmn:timeCycle xsi:type="bpmn:tFormalExpression">0 0 9 ? * MON-FRI</bpmn:timeCycle>
  </bpmn:timerEventDefinition>
</bpmn:startEvent>
```

| Timer type | Allowed on (C8) |
|---|---|
| `timeDate` | every timer event |
| `timeDuration` | boundary, intermediate catch, event-subprocess start |
| `timeCycle` | start events, non-interrupting boundary and event-subprocess start events |

- ISO 8601 literals (`PT2H`, `R3/PT1H`, `2026-01-31T09:00:00Z`) stay unprefixed.
- Cron: C8 accepts Spring-style 6-field cron (second minute hour day-of-month month day-of-week). A Quartz 7th (year) field has no equivalent → `timer-unsupported`.
- A JUEL timer variable held a `java.util.Date` or Joda value in C7; in C8 it must be an ISO 8601 string or a FEEL temporal value → REVIEW the producer.
- Timer start events: deploying a new process version cancels the previous version's timer (INFO, standard §5.10).

### 2.3 Signals

```xml
<!-- C7 -->
<bpmn:intermediateThrowEvent id="AnnounceCancel">
  <bpmn:signalEventDefinition id="SignalEventDefinition_1" signalRef="Signal_Cancel">
    <bpmn:extensionElements>
      <camunda:in variables="all"/>
    </bpmn:extensionElements>
  </bpmn:signalEventDefinition>
</bpmn:intermediateThrowEvent>
<!-- C8: a signal throw broadcasts the event's local variables; create them with input mappings
     for exactly the variables the receivers read (TASK records which ones). -->
<bpmn:intermediateThrowEvent id="AnnounceCancel">
  <bpmn:extensionElements>
    <zeebe:ioMapping>
      <zeebe:input source="=orderId" target="orderId"/>
      <zeebe:input source="=cancelReason" target="cancelReason"/>
    </zeebe:ioMapping>
  </bpmn:extensionElements>
  <bpmn:signalEventDefinition id="SignalEventDefinition_1" signalRef="Signal_Cancel"/>
</bpmn:intermediateThrowEvent>
```

If the receivers cannot be identified, do not guess the variable list: keep the TASK open with an open item.

### 2.4 Conditional events (8.9+)

```xml
<!-- C7 -->
<bpmn:boundaryEvent id="AddressChanged" attachedToRef="ShipOrder" cancelActivity="false">
  <bpmn:conditionalEventDefinition camunda:variableName="address" camunda:variableEvents="update">
    <bpmn:condition xsi:type="bpmn:tFormalExpression">${addressChanged}</bpmn:condition>
  </bpmn:conditionalEventDefinition>
</bpmn:boundaryEvent>
<!-- C8 (8.9+). The engine derives the watched variables from the expression;
     variableName has no equivalent (REVIEW), variableEvents maps to zeebe:conditionalFilter. -->
<bpmn:boundaryEvent id="AddressChanged" attachedToRef="ShipOrder" cancelActivity="false">
  <bpmn:conditionalEventDefinition id="ConditionalEventDefinition_AddressChanged">
    <bpmn:extensionElements>
      <zeebe:conditionalFilter variableEvents="update"/>
    </bpmn:extensionElements>
    <bpmn:condition xsi:type="bpmn:tFormalExpression">=addressChanged</bpmn:condition>
  </bpmn:conditionalEventDefinition>
</bpmn:boundaryEvent>
```

- `variableEvents` values allowed in C8: `create`, `update`, `create, update`. `delete` → TASK (redesign: set the variable to `null` instead of deleting it).
- `variableEvents` does not apply to root-level conditional start events; drop the filter there (REVIEW).
- Target 8.8: the element is not supported → `BLOCKER` until the user raises the target or redesigns.

### 2.5 Errors and escalations

```xml
<!-- C7 -->
<bpmn:error id="Error_Credit" name="Credit rejected" errorCode="CREDIT_REJECTED"/>
<bpmn:boundaryEvent id="CreditRejected" attachedToRef="CheckCredit">
  <bpmn:errorEventDefinition id="ErrorEventDefinition_1" errorRef="Error_Credit"
      camunda:errorCodeVariable="errorCode" camunda:errorMessageVariable="errorMessage"/>
</bpmn:boundaryEvent>
<!-- C8 -->
<bpmn:error id="Error_Credit" name="Credit rejected" errorCode="CREDIT_REJECTED"/>
<bpmn:boundaryEvent id="CreditRejected" attachedToRef="CheckCredit">
  <bpmn:errorEventDefinition id="ErrorEventDefinition_1" errorRef="Error_Credit"/>
</bpmn:boundaryEvent>
```

The TASK (`error-code-variable`) records that the worker must call `CamundaError.bpmnError("CREDIT_REJECTED", msg, Map.of("errorCode", "CREDIT_REJECTED", "errorMessage", msg))`, and lists the downstream elements that read `errorCode`/`errorMessage`. An `errorCode="${code}"` or `escalationCode="${code}"` is not allowed (codes must be static): keep the literal codes the C7 code actually threw (search for `new BpmnError(`) — one `bpmn:error` per code — or open an item.

---

## 3. Gateways and sequence flows (standard §4)

| C7 | C8 | Version | Category |
|---|---|---|---|
| Exclusive, parallel, event-based gateway | unchanged | — | — |
| Inclusive gateway (fork) | unchanged | 8.1 | — |
| Inclusive gateway (join) | unchanged | 8.6 | — |
| Complex gateway | not supported | — | `unsupported-element` (BLOCKER) |
| Condition `${...}` on a gateway's outgoing flow | `=...` FEEL | — | `juel-simple` / `juel-method-call` |
| Condition with `language="groovy|javascript|..."` or `camunda:resource` | TASK: precompute into a variable, condition reads it | — | `script-to-worker` |
| Conditional flow leaving an activity | exclusive gateway inserted after the activity, flow ids kept | — | `conditional-flow` (TASK) |
| `default` on gateway | unchanged | — | — |
| `default` on an activity | moved to the inserted gateway | — | `conditional-flow` |

```xml
<!-- C7 -->
<bpmn:sequenceFlow id="Flow_Big" sourceRef="Gateway_Amount" targetRef="ManualApproval">
  <bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">${amount &gt; 1000 &amp;&amp; customer.tier != 'gold'}</bpmn:conditionExpression>
</bpmn:sequenceFlow>
<!-- C8 -->
<bpmn:sequenceFlow id="Flow_Big" sourceRef="Gateway_Amount" targetRef="ManualApproval">
  <bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">=amount &gt; 1000 and customer.tier != "gold"</bpmn:conditionExpression>
</bpmn:sequenceFlow>
```

Conditional flow from an activity — see `worked-examples.md` example 2 for the full XML including DI.

---

## 4. Tasks

### 4.1 Service and send tasks (standard §3, §5.3)

| C7 | C8 | Category |
|---|---|---|
| `camunda:class="com.acme.ChargeCardDelegate"` | `<zeebe:taskDefinition type="chargeCardDelegate" retries="3"/>` | `job-type-derived` |
| `camunda:delegateExpression="${chargeCard}"` | `type="chargeCard"` | `job-type-derived` |
| `camunda:expression="${paymentService.charge(execution)}"` | `type="paymentServiceCharge"`, header `c7Expression` = original | `job-type-derived` |
| `camunda:resultVariable="r"` (expression task) | header `resultVariable` = `r` | `job-type-derived` |
| `camunda:type="external" camunda:topic="T"` | `type="T"` | `job-type-derived` |
| `camunda:taskPriority` / `camunda:jobPriority` | removed | `attribute-removed` |
| `camunda:field` (field injection) | `zeebe:input` (literal or FEEL); 8.10+: static string fields of start/end **execution listeners** may become task headers | `field-injection` |
| `camunda:connector` (`http-connector`) | REST connector `io.camunda:http-json:1` when it is a plain HTTP call, else worker `httpConnector` | `connector` |
| several elements mapping to one job type with different behaviour | one dispatcher worker switching on a task header | `job-type-collision` |

```xml
<!-- C7 -->
<bpmn:serviceTask id="ChargeCard" name="Charge card" camunda:class="com.acme.ChargeCardDelegate"/>
<bpmn:serviceTask id="ReserveStock" name="Reserve stock" camunda:delegateExpression="${stockReservation}"/>
<bpmn:serviceTask id="ComputeFee" name="Compute fee"
    camunda:expression="${feeService.compute(execution)}" camunda:resultVariable="fee"/>
<bpmn:sendTask id="NotifyShipping" name="Notify shipping" camunda:type="external" camunda:topic="notify-shipping"/>
<!-- C8 -->
<bpmn:serviceTask id="ChargeCard" name="Charge card">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="chargeCardDelegate" retries="3"/>
  </bpmn:extensionElements>
</bpmn:serviceTask>
<bpmn:serviceTask id="ReserveStock" name="Reserve stock">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="stockReservation" retries="3"/>
  </bpmn:extensionElements>
</bpmn:serviceTask>
<bpmn:serviceTask id="ComputeFee" name="Compute fee">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="feeServiceCompute" retries="3"/>
    <zeebe:taskHeaders>
      <zeebe:header key="c7Expression" value="${feeService.compute(execution)}"/>
      <zeebe:header key="resultVariable" value="fee"/>
    </zeebe:taskHeaders>
  </bpmn:extensionElements>
</bpmn:serviceTask>
<bpmn:sendTask id="NotifyShipping" name="Notify shipping">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="notify-shipping" retries="3"/>
  </bpmn:extensionElements>
</bpmn:sendTask>
```

Field injection:

```xml
<!-- C7 -->
<bpmn:serviceTask id="SendMail" camunda:class="com.acme.MailDelegate">
  <bpmn:extensionElements>
    <camunda:field name="template"><camunda:string>order-confirmation</camunda:string></camunda:field>
    <camunda:field name="recipient"><camunda:expression>${customer.email}</camunda:expression></camunda:field>
  </bpmn:extensionElements>
</bpmn:serviceTask>
<!-- C8: the worker reads "template" and "recipient" as variables -->
<bpmn:serviceTask id="SendMail">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="mailDelegate" retries="3"/>
    <zeebe:ioMapping>
      <zeebe:input source="=&quot;order-confirmation&quot;" target="template"/>
      <zeebe:input source="=customer.email" target="recipient"/>
    </zeebe:ioMapping>
  </bpmn:extensionElements>
</bpmn:serviceTask>
```

Connector (plain HTTP call → REST connector; apply the element template through the camunda-connectors skill so the template id/version and all required inputs are set; the fragment shows the essential mapping only):

```xml
<!-- C7 -->
<bpmn:serviceTask id="FetchRate" name="Fetch rate">
  <bpmn:extensionElements>
    <camunda:connector>
      <camunda:inputOutput>
        <camunda:inputParameter name="url">https://rates.example.com/v1/eur</camunda:inputParameter>
        <camunda:inputParameter name="method">GET</camunda:inputParameter>
        <camunda:outputParameter name="rate">${S(response).prop("rate").numberValue()}</camunda:outputParameter>
      </camunda:inputOutput>
      <camunda:connectorId>http-connector</camunda:connectorId>
    </camunda:connector>
  </bpmn:extensionElements>
</bpmn:serviceTask>
<!-- C8 (REVIEW: verify template inputs with the camunda-connectors skill) -->
<bpmn:serviceTask id="FetchRate" name="Fetch rate"
    zeebe:modelerTemplate="io.camunda.connectors.HttpJson.v2">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="io.camunda:http-json:1" retries="3"/>
    <zeebe:ioMapping>
      <zeebe:input source="noAuth" target="authentication.type"/>
      <zeebe:input source="GET" target="method"/>
      <zeebe:input source="https://rates.example.com/v1/eur" target="url"/>
    </zeebe:ioMapping>
    <zeebe:taskHeaders>
      <zeebe:header key="resultExpression" value="={rate: response.body.rate}"/>
    </zeebe:taskHeaders>
  </bpmn:extensionElements>
</bpmn:serviceTask>
```

The Spin call in the C7 output parameter is a method call; its FEEL replacement reads the JSON body directly (`response.body.rate`). Static connector inputs are written the way the connector template writes them; confirm against the template version you apply.

### 4.2 Input/output mappings (`camunda:inputOutput`)

| C7 parameter content | C8 | Category |
|---|---|---|
| text literal | `zeebe:input source="=&quot;text&quot;"` (FEEL string) | `juel-simple` |
| `${expr}` | `source="=<feel>"` | `juel-simple` / `juel-method-call` |
| `<camunda:list>` of literals/expressions | FEEL list `=["a", b]` | `input-output-complex` (WARNING) |
| `<camunda:map>` | FEEL context `={key: "v", other: x}` | `input-output-complex` |
| `<camunda:script>` | TASK: precompute in a worker or listener | `input-output-complex` |

```xml
<!-- C7 -->
<bpmn:serviceTask id="ScoreCustomer" camunda:delegateExpression="${scoring}">
  <bpmn:extensionElements>
    <camunda:inputOutput>
      <camunda:inputParameter name="customerId">${customer.id}</camunda:inputParameter>
      <camunda:inputParameter name="channels">
        <camunda:list><camunda:value>email</camunda:value><camunda:value>${preferredChannel}</camunda:value></camunda:list>
      </camunda:inputParameter>
      <camunda:inputParameter name="limits">
        <camunda:map><camunda:entry key="max">5000</camunda:entry></camunda:map>
      </camunda:inputParameter>
      <camunda:outputParameter name="score">${result}</camunda:outputParameter>
    </camunda:inputOutput>
  </bpmn:extensionElements>
</bpmn:serviceTask>
<!-- C8 -->
<bpmn:serviceTask id="ScoreCustomer">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="scoring" retries="3"/>
    <zeebe:ioMapping>
      <zeebe:input source="=customer.id" target="customerId"/>
      <zeebe:input source="=[&quot;email&quot;, preferredChannel]" target="channels"/>
      <zeebe:input source="={max: &quot;5000&quot;}" target="limits"/>
      <zeebe:output source="=result" target="score"/>
    </zeebe:ioMapping>
  </bpmn:extensionElements>
</bpmn:serviceTask>
```

`<camunda:entry key="max">5000</camunda:entry>` was a **string** in C7; it stays a string unless the reader expects a number (REVIEW). Semantic difference to record (REVIEW): once a C8 job element has any output mapping, the job's result variables stay local and only the mapped targets reach the parent scope; in C7 a delegate's `setVariable` reached the process scope regardless. Add an output mapping for every variable the downstream flow reads, or remove all outputs.

### 4.3 Business rule tasks (standard §5.6)

| C7 | C8 | Version | Category |
|---|---|---|---|
| `camunda:decisionRef="d"` | `<zeebe:calledDecision decisionId="d" resultVariable="..."/>` | — | — |
| `camunda:resultVariable` | `resultVariable` (required); missing → `<elementId>Result` + REVIEW | — | `decision-result-mapping` |
| `camunda:mapDecisionResult` | removed; result shape changes → check readers | — | `decision-result-mapping` |
| `camunda:decisionRefBinding="deployment|latest"` | `bindingType="deployment|latest"` | 8.6 | — |
| `camunda:decisionRefBinding="versionTag"` + `decisionRefVersionTag` | `bindingType="versionTag" versionTag="..."` (an expression version tag needs 8.10) | 8.6 | — |
| `camunda:decisionRefBinding="version"` + `decisionRefVersion` | no numeric version binding | — | TASK |
| `camunda:decisionRefTenantId` | not supported | — | TASK |
| business rule task with `camunda:class` / `delegateExpression` / `expression` / `type="external"` | job, same rules as service task | — | `job-type-derived` |

```xml
<!-- C7 -->
<bpmn:businessRuleTask id="DecideRisk" name="Decide risk"
    camunda:decisionRef="risk-level" camunda:resultVariable="riskLevel"
    camunda:mapDecisionResult="singleEntry" camunda:decisionRefBinding="deployment"/>
<!-- C8 -->
<bpmn:businessRuleTask id="DecideRisk" name="Decide risk">
  <bpmn:extensionElements>
    <zeebe:calledDecision decisionId="risk-level" resultVariable="riskLevel" bindingType="deployment"/>
  </bpmn:extensionElements>
</bpmn:businessRuleTask>
```

Result-shape impact on downstream gateways: the result-shape rules of the c7-dmn-conversion skill.

### 4.4 Script tasks (standard §5.4)

| C7 | C8 | Category |
|---|---|---|
| `scriptFormat="feel"` or a JUEL/JS expression that is a pure value computation | `<zeebe:script expression="=..." resultVariable="..."/>` | `script-feel` (INFO) |
| Groovy / JavaScript / Python / JRuby inline | `bpmn:serviceTask`, same id, job type `script-<processId>-<elementId>`, header `c7Script` | `script-to-worker` (TASK) |
| `camunda:resource="classpath://scripts/x.groovy"` | same as inline; the resource content goes into the worker's comments in Stage 5 | `script-to-worker` (TASK) |

```xml
<!-- C7: translatable -->
<bpmn:scriptTask id="SumItems" scriptFormat="feel" camunda:resultVariable="total">
  <bpmn:script>sum(items.price)</bpmn:script>
</bpmn:scriptTask>
<!-- C8 -->
<bpmn:scriptTask id="SumItems">
  <bpmn:extensionElements>
    <zeebe:script expression="=sum(items.price)" resultVariable="total"/>
  </bpmn:extensionElements>
</bpmn:scriptTask>

<!-- C7: Groovy -->
<bpmn:scriptTask id="CalcDiscount" name="Calculate discount" scriptFormat="groovy" camunda:resultVariable="discount">
  <bpmn:script>amount &gt; 1000 ? 0.1 : 0.0</bpmn:script>
</bpmn:scriptTask>
<!-- C8 (process id "order-process"); element id and DI shape unchanged -->
<bpmn:serviceTask id="CalcDiscount" name="Calculate discount">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="script-order-process-CalcDiscount" retries="3"/>
    <zeebe:taskHeaders>
      <zeebe:header key="c7Script" value="amount &gt; 1000 ? 0.1 : 0.0"/>
      <zeebe:header key="resultVariable" value="discount"/>
    </zeebe:taskHeaders>
  </bpmn:extensionElements>
</bpmn:serviceTask>
```

The Groovy example is trivially translatable (`=if amount > 1000 then 0.1 else 0.0`). Prefer `zeebe:script` whenever the script is a side-effect-free value computation over process variables; record `script-feel`/`fixed`. Anything touching `execution`, Java classes, I/O, or several variables stays a worker. `zeebe:script` requires `resultVariable`; a C7 script without one that only called `execution.setVariable("x", v)` becomes `resultVariable="x"`.

### 4.5 User tasks (standard §5.5)

| C7 | C8 | Version | Category |
|---|---|---|---|
| any user task | `<zeebe:userTask/>` | 8.5 | `user-task` |
| `camunda:assignee` | `zeebe:assignmentDefinition assignee` | — | `user-task` / `juel-*` |
| `camunda:candidateUsers` / `candidateGroups` | `candidateUsers` / `candidateGroups` (comma literal or FEEL list) | — | `user-task` |
| `camunda:dueDate` / `followUpDate` | `zeebe:taskSchedule dueDate` / `followUpDate` (ISO 8601 date-time) | — | `user-task` |
| `camunda:priority` | `zeebe:priorityDefinition priority` (0–100) | 8.6 | REVIEW if range differs |
| `camunda:formKey`, `formRef`, `formData`, `formProperty` | Stage 3 (c7-forms-migration) | — | `form-*` |
| task listeners | `zeebe:taskListeners` (see §7) | 8.8 | `task-listener` |

```xml
<!-- C7 -->
<bpmn:userTask id="ReviewOrder" name="Review order"
    camunda:assignee="${reviewer}" camunda:candidateGroups="sales,backoffice"
    camunda:dueDate="${reviewDue}" camunda:priority="70"/>
<!-- C8 -->
<bpmn:userTask id="ReviewOrder" name="Review order">
  <bpmn:extensionElements>
    <zeebe:assignmentDefinition assignee="=reviewer" candidateGroups="sales,backoffice"/>
    <zeebe:taskSchedule dueDate="=reviewDue"/>
    <zeebe:priorityDefinition priority="70"/>
    <zeebe:userTask/>
  </bpmn:extensionElements>
</bpmn:userTask>
```

- FEEL `candidateGroups`/`candidateUsers` must evaluate to a **list of strings**; a C7 variable holding `"sales,backoffice"` needs `=split(groupsVar, ",")` (REVIEW).
- `reviewDue` was a `java.util.Date` in C7; in C8 it must be an ISO 8601 date-time string (REVIEW the producer). `${dateTime().plusDays(3).toDate()}` → `=now() + duration("P3D")` (juel-to-feel whitelist).
- From 8.8, candidate groups should be group **ids** (the engine falls back to name resolution); note it in REVIEW when C7 used group names.
- C7 priority range is unbounded (default 50); C8 accepts 0–100. Values outside → REVIEW with a mapping proposal, never silent clamping.

### 4.6 Manual, undefined, receive tasks

```xml
<!-- C7 -->
<bpmn:receiveTask id="WaitForDocs" messageRef="Message_Docs" camunda:asyncBefore="true"/>
<bpmn:message id="Message_Docs" name="DocumentsUploaded"/>
<!-- C8 -->
<bpmn:receiveTask id="WaitForDocs" messageRef="Message_Docs"/>
<bpmn:message id="Message_Docs" name="DocumentsUploaded">
  <bpmn:extensionElements>
    <zeebe:subscription correlationKey="=caseId"/>
  </bpmn:extensionElements>
</bpmn:message>
```

A receive task that instantiated the process in C7 (`instantiate="true"`) is not supported as instantiation in C8: redesign with a message start event (TASK, user decision). Manual and undefined tasks are pass-through and need no change.

---

## 5. Subprocesses and call activities (standard §4, §5.7)

| C7 | C8 | Version | Category |
|---|---|---|---|
| Embedded subprocess, event subprocess | unchanged | — | — |
| Ad-hoc subprocess | unchanged; check completion condition is FEEL | 8.7 | — |
| Transaction subprocess | not supported | — | BLOCKER |
| `calledElement="p"` | `<zeebe:calledElement processId="p" .../>` | — | `call-activity-mapping` |
| `calledElement="${childId}"` | `processId="=childId"` | — | `call-activity-mapping` |
| `camunda:in source/sourceExpression target` | `zeebe:input` | — | `call-activity-mapping` |
| `camunda:out source target` | `zeebe:output` | — | `call-activity-mapping` |
| `camunda:in variables="all"` | `propagateAllParentVariables="true"`; absent → `"false"` | 8.3 | `call-activity-mapping` |
| `camunda:out variables="all"` | `propagateAllChildVariables="true"`; absent → `"false"` | — | `call-activity-mapping` |
| `camunda:in businessKey="#{execution.processBusinessKey}"` | 8.10: inherited business id (see note); earlier: TASK | 8.10 | `business-key` |
| `local="true"`, `variableMappingClass`, `variableMappingDelegateExpression`, numeric `calledElementVersion`, `calledElementTenantId` | not supported | — | `call-activity-unsupported` (TASK) |
| `camunda:calledElementBinding` / `calledElementVersionTag` | `bindingType` / `versionTag` | 8.6 | — |

```xml
<!-- C7 -->
<bpmn:callActivity id="RunKyc" name="Run KYC" calledElement="kyc-check" camunda:calledElementBinding="deployment">
  <bpmn:extensionElements>
    <camunda:in source="customerId" target="customerId"/>
    <camunda:in sourceExpression="${order.total * 2}" target="limit"/>
    <camunda:out source="kycResult" target="kycResult"/>
  </bpmn:extensionElements>
</bpmn:callActivity>
<!-- C8 -->
<bpmn:callActivity id="RunKyc" name="Run KYC">
  <bpmn:extensionElements>
    <zeebe:calledElement processId="kyc-check" bindingType="deployment"
        propagateAllParentVariables="false" propagateAllChildVariables="false"/>
    <zeebe:ioMapping>
      <zeebe:input source="=customerId" target="customerId"/>
      <zeebe:input source="=order.total * 2" target="limit"/>
      <zeebe:output source="=kycResult" target="kycResult"/>
    </zeebe:ioMapping>
  </bpmn:extensionElements>
</bpmn:callActivity>
```

- Explicit `false` flags are mandatory when C7 had selected mappings: C7 passed nothing by default, C8 passes everything by default.
- Business key: the standard (§5.7) treats `camunda:in businessKey` as resolved by inheritance only on 8.10+ and as a TASK below. The Camunda 8.10 documentation states that a child already inherits the parent's business id by default in 8.9 and that 8.10 adds an explicit `businessId` attribute on `zeebe:calledElement`. Follow the standard; mention the 8.9 default inheritance in the finding resolution so the user can accept it explicitly (`accepted-risk`) instead of passing a variable.

---

## 6. Multi-instance and loops (standard §5.8)

| C7 | C8 | Category |
|---|---|---|
| `camunda:collection="${items}"` | `zeebe:loopCharacteristics inputCollection="=items"` | `multi-instance` |
| `camunda:elementVariable="item"` | `inputElement="item"` | `multi-instance` |
| `isSequential="true"` | unchanged | — |
| `loopCardinality` only | `inputCollection="=for i in 1..N return i"`, `loopCardinality` removed | `loop-cardinality` (REVIEW) |
| `completionCondition` JUEL | FEEL; `nrOfInstances`, `nrOfCompletedInstances`, `nrOfActiveInstances` exist in C8 | `juel-simple` |
| result aggregation in delegates/listeners | `outputCollection` + `outputElement` | `multi-instance` (REVIEW) |
| `camunda:asyncBefore` on MI body (`multiInstanceLoopCharacteristics`) | removed | `attribute-removed` |
| `standardLoopCharacteristics` | not supported | `unsupported-element` (BLOCKER) |

```xml
<!-- C7 -->
<bpmn:userTask id="Approve" name="Approve">
  <bpmn:multiInstanceLoopCharacteristics camunda:collection="${approvers}" camunda:elementVariable="approver">
    <bpmn:completionCondition xsi:type="bpmn:tFormalExpression">${nrOfCompletedInstances / nrOfInstances &gt;= 0.6}</bpmn:completionCondition>
  </bpmn:multiInstanceLoopCharacteristics>
</bpmn:userTask>
<!-- C8 -->
<bpmn:userTask id="Approve" name="Approve">
  <bpmn:extensionElements>
    <zeebe:userTask/>
  </bpmn:extensionElements>
  <bpmn:multiInstanceLoopCharacteristics>
    <bpmn:extensionElements>
      <zeebe:loopCharacteristics inputCollection="=approvers" inputElement="approver"
          outputCollection="votes" outputElement="=vote"/>
    </bpmn:extensionElements>
    <bpmn:completionCondition xsi:type="bpmn:tFormalExpression">=nrOfCompletedInstances / nrOfInstances &gt;= 0.6</bpmn:completionCondition>
  </bpmn:multiInstanceLoopCharacteristics>
</bpmn:userTask>

<!-- C7: cardinality only -->
<bpmn:serviceTask id="Retry" camunda:class="com.acme.PingDelegate">
  <bpmn:multiInstanceLoopCharacteristics isSequential="true">
    <bpmn:loopCardinality xsi:type="bpmn:tFormalExpression">${attempts}</bpmn:loopCardinality>
  </bpmn:multiInstanceLoopCharacteristics>
</bpmn:serviceTask>
<!-- C8: a FEEL range counts DOWN when the upper bound is below 1, so guard zero/negative counts -->
<bpmn:serviceTask id="Retry">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="pingDelegate" retries="3"/>
  </bpmn:extensionElements>
  <bpmn:multiInstanceLoopCharacteristics isSequential="true">
    <bpmn:extensionElements>
      <zeebe:loopCharacteristics inputCollection="=if attempts &gt; 0 then for i in 1..attempts return i else []"/>
    </bpmn:extensionElements>
  </bpmn:multiInstanceLoopCharacteristics>
</bpmn:serviceTask>
```

`outputCollection`/`outputElement` are added only when C7 code collected per-instance results; the output element expression comes from what that code collected (REVIEW; the collecting code becomes a deletion candidate in Stage 4). If the collection itself was computed by a listener on the MI body, that listener cannot run before activation in C8: precompute on the preceding element (TASK; on 8.10 a `beforeAll` execution listener on the MI body is an option to offer, not to apply silently).

---

## 7. Listeners (standard §5.5, §5.11)

### 7.1 Execution listeners (8.6+)

| C7 | C8 | Category |
|---|---|---|
| `event="start"` / `"end"` with class / delegateExpression / expression | `<zeebe:executionListener eventType="start|end" type="<job type per §3>"/>` | `execution-listener` |
| `event="take"` on a sequence flow | not supported | `execution-listener-unsupported` |
| `start` listener on a start event | not supported there; move to enclosing process/subprocess only with user approval | `execution-listener-unsupported` |
| `start` on boundary events, `end` on gateways, `end` on error end events | not supported by C8 on those elements | `execution-listener-unsupported` |
| `<camunda:script>` listener | job type per script rule, TASK | `script-to-worker` |
| listener `camunda:field` (static string) | 8.10: task header on the listener; otherwise ioMapping input on the element | `field-injection` |

```xml
<!-- C7 -->
<bpmn:serviceTask id="ShipOrder" camunda:class="com.acme.ShipDelegate">
  <bpmn:extensionElements>
    <camunda:executionListener class="com.acme.AuditListener" event="start"/>
    <camunda:executionListener delegateExpression="${metrics}" event="end"/>
  </bpmn:extensionElements>
</bpmn:serviceTask>
<!-- C8 -->
<bpmn:serviceTask id="ShipOrder">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="shipDelegate" retries="3"/>
    <zeebe:executionListeners>
      <zeebe:executionListener eventType="start" type="auditListener"/>
      <zeebe:executionListener eventType="end" type="metrics"/>
    </zeebe:executionListeners>
  </bpmn:extensionElements>
</bpmn:serviceTask>
```

C8 listeners are jobs: they block the element until completed, cannot throw BPMN errors, run outside any C7-style transaction, and a `(eventType, type)` pair must be unique per element.

### 7.2 Task listeners (8.8+)

| C7 `event` | C8 `eventType` |
|---|---|
| `create` | `creating` |
| `assignment` | `assigning` |
| `update` | `updating` |
| `complete` | `completing` |
| `delete` | `canceling` |
| `timeout` (with `camunda:timerEventDefinition`) | none → TASK: non-interrupting timer boundary event |

```xml
<!-- C7 -->
<bpmn:userTask id="ReviewOrder" name="Review order">
  <bpmn:extensionElements>
    <camunda:taskListener delegateExpression="${notifyAssignee}" event="assignment"/>
    <camunda:taskListener class="com.acme.CompletionAudit" event="complete"/>
  </bpmn:extensionElements>
</bpmn:userTask>
<!-- C8 (8.8+) -->
<bpmn:userTask id="ReviewOrder" name="Review order">
  <bpmn:extensionElements>
    <zeebe:taskListeners>
      <zeebe:taskListener eventType="assigning" type="notifyAssignee"/>
      <zeebe:taskListener eventType="completing" type="completionAudit"/>
    </zeebe:taskListeners>
    <zeebe:userTask/>
  </bpmn:extensionElements>
</bpmn:userTask>
```

Semantic notes for the REVIEW: C8 task-listener jobs run *before* the transition is final (a `completing` listener can deny the completion; C7's `complete` ran inside the completing transaction), and the listener sees task data through the job, not through a `DelegateTask`.

Timeout listener replacement:

```xml
<!-- C7 -->
<bpmn:userTask id="ReviewOrder" name="Review order">
  <bpmn:extensionElements>
    <camunda:taskListener class="com.acme.EscalateDelegate" event="timeout" id="Escalate">
      <bpmn:timerEventDefinition id="TimerEventDefinition_Escalate">
        <bpmn:timeDuration xsi:type="bpmn:tFormalExpression">P2D</bpmn:timeDuration>
      </bpmn:timerEventDefinition>
    </camunda:taskListener>
  </bpmn:extensionElements>
</bpmn:userTask>
<!-- C8: proposal only, applied after the user accepts the TASK resolution -->
<bpmn:boundaryEvent id="ReviewOrder_Timeout" attachedToRef="ReviewOrder" cancelActivity="false">
  <bpmn:outgoing>Flow_ReviewOrder_Timeout</bpmn:outgoing>
  <bpmn:timerEventDefinition id="TimerEventDefinition_ReviewOrder_Timeout">
    <bpmn:timeDuration xsi:type="bpmn:tFormalExpression">P2D</bpmn:timeDuration>
  </bpmn:timerEventDefinition>
</bpmn:boundaryEvent>
<bpmn:sequenceFlow id="Flow_ReviewOrder_Timeout" sourceRef="ReviewOrder_Timeout" targetRef="ReviewOrder_Escalate"/>
<bpmn:serviceTask id="ReviewOrder_Escalate" name="Escalate">
  <bpmn:extensionElements>
    <zeebe:taskDefinition type="escalateDelegate" retries="3"/>
  </bpmn:extensionElements>
  <bpmn:incoming>Flow_ReviewOrder_Timeout</bpmn:incoming>
  <bpmn:outgoing>Flow_ReviewOrder_Escalate_End</bpmn:outgoing>
</bpmn:serviceTask>
<bpmn:endEvent id="ReviewOrder_Escalate_End">
  <bpmn:incoming>Flow_ReviewOrder_Escalate_End</bpmn:incoming>
</bpmn:endEvent>
<bpmn:sequenceFlow id="Flow_ReviewOrder_Escalate_End" sourceRef="ReviewOrder_Escalate" targetRef="ReviewOrder_Escalate_End"/>
```

New elements need BPMNShape/BPMNEdge entries placed near the user task; record them as `elementMappings` with `c7Type` of the listener and `status: "manual"`.

---

## 8. Not supported (standard §4) — BLOCKER only

`complexGateway`, `transaction`, `cancelEventDefinition`, events with several event definitions (multiple / parallel multiple), `standardLoopCharacteristics`, compensation event subprocess, CMMN (`.cmmn`, `camunda:caseRef` on case tasks). Leave the element in the converted file untouched unless the user chose a redesign in Stage 1; mark `elementMappings[].status = "blocked"` and keep the finding verdict `blocked` with an open item.

## 9. Documentation-only elements

Data objects, data stores, data associations, text annotations, associations, groups, lanes, pools/participants, message flows: keep unchanged including their DI. Remove only `camunda:` attributes on them (`attribute-removed`).
