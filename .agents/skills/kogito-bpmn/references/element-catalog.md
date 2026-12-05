# Kogito BPMN element catalog

Markup for the elements Kogito 10.2 executes. Every snippet follows an upstream example from `apache/incubator-kie-kogito-examples` (branch `10.2.x`) with the editor-only `drools:metaData` entries removed and readable ids.

Verification legend:
- **Workbench**: written by hand in a Quarkus project on Kogito 10.2.0, built, started and called through REST. The behavior stated was observed.
- **Upstream**: copied from an upstream example whose build and tests passed on 10.2.0 here, or that only upstream builds (stated per entry). Not re-run in a workbench.

Ids below use the `_name` style; the modeler writes `_<UUID>` ids, which are equally valid.

## Contents

- Skeleton
- Events
- Tasks
- Gateways
- Subprocesses

## Skeleton

Header, variables, process, flows and diagram. Everything outside `process` and the diagram is shared by all processes in the file.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<bpmn2:definitions xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns="http://www.omg.org/bpmn20"
    xmlns:bpmn2="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
    xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI"
    xmlns:drools="http://www.jboss.org/drools" id="_orders_definitions"
    xsi:schemaLocation="http://www.omg.org/spec/BPMN/20100524/MODEL BPMN20.xsd http://www.jboss.org/drools drools.xsd http://www.omg.org/spec/DD/20100524/DC DC.xsd http://www.omg.org/spec/DD/20100524/DI DI.xsd "
    exporter="jBPM Process Modeler" exporterVersion="2.0" targetNamespace="http://www.omg.org/bpmn20">
  <bpmn2:itemDefinition id="_orderItem" structureRef="org.acme.wb.Order"/>
  <bpmn2:itemDefinition id="_messageItem" structureRef="String"/>
  <bpmn2:process id="orders" drools:packageName="org.acme.wb" drools:version="1.0" drools:adHoc="false" name="orders" isExecutable="true" processType="Public">
    <bpmn2:property id="order" itemSubjectRef="_orderItem" name="order"/>
    <bpmn2:property id="message" itemSubjectRef="_messageItem" name="message"/>
    <bpmn2:startEvent id="_start" name="Order received"/>
    <bpmn2:endEvent id="_end" name="Order confirmed"/>
    <bpmn2:sequenceFlow id="_flow_start_end" sourceRef="_start" targetRef="_end"/>
  </bpmn2:process>
  <bpmndi:BPMNDiagram id="_orders_diagram">
    <bpmndi:BPMNPlane id="_orders_plane" bpmnElement="orders">
      <bpmndi:BPMNShape id="shape__start" bpmnElement="_start">
        <dc:Bounds height="56.0" width="56.0" x="100.0" y="100.0"/>
      </bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="shape__end" bpmnElement="_end">
        <dc:Bounds height="56.0" width="56.0" x="300.0" y="100.0"/>
      </bpmndi:BPMNShape>
      <bpmndi:BPMNEdge id="edge__flow_start_end" bpmnElement="_flow_start_end">
        <di:waypoint xsi:type="dc:Point" x="156.0" y="128.0"/>
        <di:waypoint xsi:type="dc:Point" x="300.0" y="128.0"/>
      </bpmndi:BPMNEdge>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn2:definitions>
```

Verified: Workbench (the same structure, with more nodes, in five processes). Shape sizes and spacing are in `.claude/standards/kogito-bpmn.md`.

## Events

### Terminate end event

Ends every flow of the process instance at once. Verified: Workbench.

```xml
<bpmn2:endEvent id="_endRejected" name="Order rejected">
  <bpmn2:terminateEventDefinition/>
</bpmn2:endEvent>
```

### Error end event with an event subprocess that handles it

Declare the error once at the top level, throw it from an error end event, and catch it with an event subprocess (`triggeredByEvent="true"`) that starts on the same error. Verified: Workbench (the instance ran the handler and completed with the handler's variable set).

```xml
<bpmn2:error id="Rejected" errorCode="Rejected"/>   <!-- top level, before the process -->

<bpmn2:endEvent id="_endRejected" name="Rejected">
  <bpmn2:errorEventDefinition drools:erefname="Rejected" errorRef="Rejected"/>
</bpmn2:endEvent>
<bpmn2:subProcess id="_onRejected" name="Handle rejection" triggeredByEvent="true">
  <bpmn2:startEvent id="_errorStart" name="Rejected">
    <bpmn2:errorEventDefinition drools:erefname="Rejected" errorRef="Rejected"/>
  </bpmn2:startEvent>
  <bpmn2:scriptTask id="_handle" name="Record rejection" scriptFormat="http://www.java.com/java">
    <bpmn2:script><![CDATA[kcontext.setVariable("message", "rejection handled");]]></bpmn2:script>
  </bpmn2:scriptTask>
  <bpmn2:endEvent id="_handled" name="Handled"/>
  <bpmn2:sequenceFlow id="_h1" sourceRef="_errorStart" targetRef="_handle"/>
  <bpmn2:sequenceFlow id="_h2" sourceRef="_handle" targetRef="_handled"/>
</bpmn2:subProcess>
```

A catch-all uses the Java type as the code: `<bpmn2:error id="java.lang.Throwable" errorCode="java.lang.Throwable"/>` with `errorRef="java.lang.Throwable"`. Upstream: `process-error-handling/hello-error.bpmn`. Boundary error events are not used by any upstream example; use the event subprocess pattern.

### Signal catch

Declare the signal at the top level and catch it with an intermediate catch event. Kogito generates `POST /<processId>/{id}/<signalName>`. Verified: Workbench (`POST /waiter/{id}/go` resumed the instance, which then completed).

```xml
<bpmn2:signal id="_goSignal" name="go"/>             <!-- top level -->

<bpmn2:intermediateCatchEvent id="_wait" name="Wait for go">
  <bpmn2:signalEventDefinition signalRef="_goSignal"/>
</bpmn2:intermediateCatchEvent>
```

A signal start event and a signal end event (throw) use the same `signalEventDefinition` inside `startEvent` and `endEvent`. Upstream: `flexible-process-quarkus/service-desk.bpmn`.

### Timer boundary event on a task

An interrupting timer cancels the host task when it expires. `drools:boundaryca="true"` marks it interrupting. The duration is an ISO 8601 literal or an expression such as `#{delay}`. Verified: Workbench (a 5-second timer on a user task fired and took the escalation path).

```xml
<bpmn2:boundaryEvent id="_reviewTimeout" drools:boundaryca="true" attachedToRef="_review">
  <bpmn2:timerEventDefinition>
    <bpmn2:timeDuration xsi:type="bpmn2:tFormalExpression">PT60S</bpmn2:timeDuration>
  </bpmn2:timerEventDefinition>
</bpmn2:boundaryEvent>
```

The boundary event has no incoming flow; its outgoing flow leads to the escalation path. In the diagram, place its 56x56 shape on the lower edge of the host. Timers run inside the application with no extra service (see `kogito-persistence` for what survives a restart). Upstream timers: `process-timer-quarkus` (`timer-on-task.bpmn` duration `#{delay}`, `timersCycle.bpmn` `timeCycle` with `language="none"`).

### Message events

Message start, intermediate and end events carry `<bpmn2:messageEventDefinition drools:msgref="travellers" messageRef="..."/>` and a top-level `<bpmn2:message id=".." itemRef=".." name="travellers"/>`. Upstream: `process-kafka-quickstart-quarkus/handle-travellers.bpmn`. Delivery in and out of the application is configured through a messaging connector, which is an external-service concern; see `kogito-eventing`. Use signals when the sender is inside the same application.

### Compensation

A compensation boundary event is attached to an activity and linked by an `association` to the compensation task (`isForCompensation="true"`); a compensation end event or an event subprocess triggers it. Upstream: `process-saga-quarkus/order-saga-error-handling.bpmn2` (builds and passes here).

## Tasks

### Script task

Java code with `kcontext`. Verified: Workbench.

```xml
<bpmn2:scriptTask id="_confirm" name="Confirm order" scriptFormat="http://www.java.com/java">
  <bpmn2:script><![CDATA[kcontext.setVariable("message", "Order " + order.getId() + " confirmed");]]></bpmn2:script>
</bpmn2:scriptTask>
```

Process variables are readable by name inside the script; write them with `kcontext.setVariable`. A script can call a static method (`org.acme.wb.Audit.log(...)`), which keeps logic out of XML: that is the upstream pattern in `process-error-handling` (`ErrorHandlingScript.init(kcontext)`).

### Service task, user task, business rule task, custom task

These need Java or model files beside the XML, so their full markup lives with the skill that owns them:

- Service task calling a bean (`implementation="Java"`, `drools:serviceinterface`, `drools:serviceoperation`, `ioSpecification`): `kogito-service-tasks`.
- User task (`potentialOwner`, `GroupId`, `TaskName`, `ActorId` output): `kogito-user-tasks`.
- Business rule task with `implementation="http://www.jboss.org/drools/dmn"` or a rule unit in `drools:ruleFlowGroup="unit:..."`: `kogito-decisions`.
- Custom task declared in a `.wid` file (`drools:taskName="CustomTask"`): `kogito-service-tasks`.

## Gateways

### Exclusive gateway (diverging)

Every outgoing flow carries a Java condition. At least one must be true at runtime. Verified: Workbench (both branches taken).

```xml
<bpmn2:exclusiveGateway id="_reservedGateway" name="Stock reserved?" gatewayDirection="Diverging"/>
<bpmn2:sequenceFlow id="_flow_yes" name="Yes" sourceRef="_reservedGateway" targetRef="_confirm">
  <bpmn2:conditionExpression xsi:type="bpmn2:tFormalExpression" language="http://www.java.com/java"><![CDATA[return reserved;]]></bpmn2:conditionExpression>
</bpmn2:sequenceFlow>
<bpmn2:sequenceFlow id="_flow_no" name="No" sourceRef="_reservedGateway" targetRef="_reject">
  <bpmn2:conditionExpression xsi:type="bpmn2:tFormalExpression" language="http://www.java.com/java"><![CDATA[return !reserved;]]></bpmn2:conditionExpression>
</bpmn2:sequenceFlow>
```

A converging exclusive gateway has `gatewayDirection="Converging"`, no conditions, and passes each arriving token on.

### Parallel gateway (fork and join)

Verified: Workbench (both branches ran before the join continued).

```xml
<bpmn2:parallelGateway id="_fork" name="Record and notify" gatewayDirection="Diverging"/>
<bpmn2:parallelGateway id="_join" name="Done" gatewayDirection="Converging"/>
```

Flows: `_fork` to each branch task, each branch task to `_join`, `_join` onward. The join waits for every incoming flow.

### Inclusive and event-based gateways

Same element shape with `bpmn2:inclusiveGateway` (conditions on outgoing flows; the matching join is also inclusive) and `bpmn2:eventBasedGateway` (diverging only, followed by catch events, the first event wins). Upstream: `process-saga-quarkus/order-saga.bpmn2` (inclusive), `kogito-travel-agency/extended/travels/travels.bpmn2` (event-based). Not run in a workbench.

## Subprocesses

### Call activity (reusable subprocess)

Calls another process by its `id`. Data goes in and out through the `ioSpecification` and associations, and the names must match variables of the called process. Verified: Workbench (`wrapper` called `orders`; `message` came back).

```xml
<bpmn2:itemDefinition id="_callOrders_orderInputXItem" structureRef="org.acme.wb.Order"/>      <!-- top level -->
<bpmn2:itemDefinition id="_callOrders_messageOutputXItem" structureRef="String"/>              <!-- top level -->

<bpmn2:callActivity id="_callOrders" drools:independent="true" drools:waitForCompletion="true" name="Process order" calledElement="orders">
  <bpmn2:ioSpecification>
    <bpmn2:dataInput id="_callOrders_orderInputX" drools:dtype="org.acme.wb.Order" itemSubjectRef="_callOrders_orderInputXItem" name="order"/>
    <bpmn2:dataOutput id="_callOrders_messageOutputX" drools:dtype="String" itemSubjectRef="_callOrders_messageOutputXItem" name="message"/>
    <bpmn2:inputSet><bpmn2:dataInputRefs>_callOrders_orderInputX</bpmn2:dataInputRefs></bpmn2:inputSet>
    <bpmn2:outputSet><bpmn2:dataOutputRefs>_callOrders_messageOutputX</bpmn2:dataOutputRefs></bpmn2:outputSet>
  </bpmn2:ioSpecification>
  <bpmn2:dataInputAssociation>
    <bpmn2:sourceRef>order</bpmn2:sourceRef>
    <bpmn2:targetRef>_callOrders_orderInputX</bpmn2:targetRef>
  </bpmn2:dataInputAssociation>
  <bpmn2:dataOutputAssociation>
    <bpmn2:sourceRef>_callOrders_messageOutputX</bpmn2:sourceRef>
    <bpmn2:targetRef>message</bpmn2:targetRef>
  </bpmn2:dataOutputAssociation>
</bpmn2:callActivity>
```

### Embedded and ad hoc subprocesses

The documentation lists embedded subprocess (shares the parent's data, needs a start event and at least one end event, no multi-instance) and ad hoc subprocess (activities run in flexible order). No upstream example in the checked set uses an embedded subprocess; the ad hoc one is `flexible-process-quarkus/service-desk.bpmn` (`drools:adHoc="true"` process with a `bpmn2:adHocSubProcess`). Build any other subprocess before relying on it.
