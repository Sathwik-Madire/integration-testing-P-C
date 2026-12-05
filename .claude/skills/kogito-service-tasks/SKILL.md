---
name: kogito-service-tasks
license: Proprietary
description: |
  Implements automated Kogito (Apache KIE) steps: Java service tasks on CDI or Spring beans and work item handlers (.wid). Use when writing the bean and its BPMN service task or a work item handler. Not for process structure (use kogito-bpmn) or human steps (use kogito-user-tasks).
---

# Kogito Service Tasks

A Kogito service task calls a method on a bean in the same application, in process. There is no job worker, no polling and no external runtime: the engine invokes the method directly.

## Prerequisites

- A Kogito project with its runtime chosen (`new-kogito-app`, `.claude/standards/kogito-implementation.md`). Load only the matching reference: [references/quarkus.md](references/quarkus.md) or [references/spring-boot.md](references/spring-boot.md).
- The process model rules in `.claude/standards/kogito-bpmn.md`.

## Cross-References

- `kogito-development`: bean service task or custom task or something else.
- `kogito-bpmn`: the surrounding process and its validation. `kogito-expressions`: script tasks that call static helpers. `kogito-testing`: tests for the step.

## Choose the mechanism

| Need | Use |
|---|---|
| Call application logic with typed Java parameters | Bean service task (this skill) |
| Reusable task type with its own name in the palette, or full control of the work item lifecycle (complete, abort, retry strategies) | Custom task with a work item handler (this skill) |
| Small data tweak | Script task (`kogito-expressions`) |
| A business decision | Business rule task (`kogito-decisions`) |

## Bean service task

Two pieces that must agree: the bean method and the BPMN task.

1. **The bean.** A plain class with a public method, registered as a CDI bean (Quarkus) or Spring bean. Parameters are the process data; the return value becomes the result. See the runtime reference for the annotation.

   ```java
   public boolean reserve(Order order) { ... }
   ```

2. **The BPMN task.** Declare the class and method as an `interface` and `operation` at the top level, and point the task at them. The input is named `Parameter` and the output `Result` when the method has one parameter and a result:

   ```xml
   <bpmn2:interface id="_reserve_ServiceInterface" name="org.acme.wb.StockService" implementationRef="org.acme.wb.StockService">
     <bpmn2:operation id="_reserve_ServiceOperation" name="reserve" implementationRef="reserve"/>
   </bpmn2:interface>

   <bpmn2:serviceTask id="_reserve" drools:serviceimplementation="Java" drools:serviceinterface="org.acme.wb.StockService" drools:serviceoperation="reserve" name="Reserve stock" implementation="Java" operationRef="_reserve_ServiceOperation">
     <bpmn2:ioSpecification>
       <bpmn2:dataInput id="_reserve_ParameterInputX" drools:dtype="org.acme.wb.Order" itemSubjectRef="_reserve_ParameterInputXItem" name="Parameter"/>
       <bpmn2:dataOutput id="_reserve_ResultOutputX" drools:dtype="java.lang.Boolean" itemSubjectRef="_reserve_ResultOutputXItem" name="Result"/>
       <bpmn2:inputSet><bpmn2:dataInputRefs>_reserve_ParameterInputX</bpmn2:dataInputRefs></bpmn2:inputSet>
       <bpmn2:outputSet><bpmn2:dataOutputRefs>_reserve_ResultOutputX</bpmn2:dataOutputRefs></bpmn2:outputSet>
     </bpmn2:ioSpecification>
     <bpmn2:dataInputAssociation>
       <bpmn2:sourceRef>order</bpmn2:sourceRef>
       <bpmn2:targetRef>_reserve_ParameterInputX</bpmn2:targetRef>
     </bpmn2:dataInputAssociation>
     <bpmn2:dataOutputAssociation>
       <bpmn2:sourceRef>_reserve_ResultOutputX</bpmn2:sourceRef>
       <bpmn2:targetRef>reserved</bpmn2:targetRef>
     </bpmn2:dataOutputAssociation>
   </bpmn2:serviceTask>
   ```

   The two `itemDefinition` elements the data inputs refer to (`_reserve_ParameterInputXItem`, `_reserve_ResultOutputXItem`) are declared at the top level with the same `structureRef` as the `dtype`.

   Verified: Workbench on Kogito 10.2.0, both runtimes (the process confirmed and rejected orders through this task).

### Several parameters

Declare one `dataInput` per parameter, each with its own association, and list them in the `inputSet` in the order of the method's parameters. **Binding is by position, not by name**: with `greet(String who, Integer n)` and inputs named `name` and `times`, the call received `"Ann"` and `3` correctly. Name the BPMN inputs after the process variables for readability, and keep the order identical to the signature. Omit the `dataOutput` and its association for a `void` method. Verified: Workbench, both runtimes.

### The task name is part of the API

The task `name` becomes a path segment (`Reserve stock` gives `/orders/{id}/Reserve_stock/{taskId}`). Keep names stable, as in `kogito-bpmn`.

### Process context

The documentation shows a method may take an extra parameter of type `org.kie.kogito.internal.process.runtime.KogitoProcessContext` to read the executing process instance. This is documented for 10.2 but was not run here; build before relying on it.

## Custom task with a work item handler

Use it when the step needs the work item lifecycle or should appear as its own task type.

1. **Declare the task** in a `.wid` file under `src/main/resources`, next to the BPMN (the upstream example and the workbench both did this). Parameters and results use Kogito data types:

   ```
   [
       [
           "name" : "CustomTask",
           "displayName" : "Custom Task",
           "category" : "Custom Task",
           "documentation" : "Basic minimal custom task.",
           "parameters" : [ "Input" : new StringDataType() ],
           "results" : [ "Result" : new StringDataType() ]
       ]
   ]
   ```

2. **Model the task** with `drools:taskName` equal to the `.wid` name. It carries the parameter inputs, a `TaskName` input assigned the same name, and the result output:

   ```xml
   <bpmn2:task id="_custom" drools:taskName="CustomTask" name="Custom Task">
     <bpmn2:ioSpecification>
       <bpmn2:dataInput id="_custom_InputInputX" drools:dtype="String" itemSubjectRef="_custom_InputInputXItem" name="Input"/>
       <bpmn2:dataInput id="_custom_TaskNameInputX" drools:dtype="Object" name="TaskName"/>
       <bpmn2:dataOutput id="_custom_ResultOutputX" drools:dtype="String" itemSubjectRef="_custom_ResultOutputXItem" name="Result"/>
       <bpmn2:inputSet>
         <bpmn2:dataInputRefs>_custom_InputInputX</bpmn2:dataInputRefs>
         <bpmn2:dataInputRefs>_custom_TaskNameInputX</bpmn2:dataInputRefs>
       </bpmn2:inputSet>
       <bpmn2:outputSet><bpmn2:dataOutputRefs>_custom_ResultOutputX</bpmn2:dataOutputRefs></bpmn2:outputSet>
     </bpmn2:ioSpecification>
     <bpmn2:dataInputAssociation>
       <bpmn2:sourceRef>name</bpmn2:sourceRef>
       <bpmn2:targetRef>_custom_InputInputX</bpmn2:targetRef>
     </bpmn2:dataInputAssociation>
     <bpmn2:dataInputAssociation>
       <bpmn2:targetRef>_custom_TaskNameInputX</bpmn2:targetRef>
       <bpmn2:assignment>
         <bpmn2:from xsi:type="bpmn2:tFormalExpression"><![CDATA[CustomTask]]></bpmn2:from>
         <bpmn2:to xsi:type="bpmn2:tFormalExpression"><![CDATA[_custom_TaskNameInputX]]></bpmn2:to>
       </bpmn2:assignment>
     </bpmn2:dataInputAssociation>
     <bpmn2:dataOutputAssociation>
       <bpmn2:sourceRef>_custom_ResultOutputX</bpmn2:sourceRef>
       <bpmn2:targetRef>message</bpmn2:targetRef>
     </bpmn2:dataOutputAssociation>
   </bpmn2:task>
   ```

3. **Write and register the handler.** Extend `DefaultKogitoWorkItemHandler`, return a transition from `activateWorkItemHandler`, and register it by task name in a `DefaultWorkItemHandlerConfig` subclass (the annotation differs per runtime; see the reference):

   ```java
   public class CustomTaskWorkItemHandler extends DefaultKogitoWorkItemHandler {
       @Override
       public Optional<WorkItemTransition> activateWorkItemHandler(KogitoWorkItemManager manager,
               KogitoWorkItemHandler handler, KogitoWorkItem workItem, WorkItemTransition transition) {
           String input = (String) workItem.getParameter("Input");
           Map<String, Object> results = new HashMap<>();
           results.put("Result", "Hello " + input);
           return Optional.of(handler.completeTransition(workItem.getPhaseStatus(), results));
       }
   }
   ```

   Always finish the work item (`completeTransition`, or `abortTransition`), otherwise the process waits forever. Verified: Workbench, both runtimes (`Hello Bob` came back through `Result`).

Handler failure strategies come from the upstream example (`process-error-handling`, which builds and passes here): throw `ProcessWorkItemHandlerException("<errorCode>", HandlingStrategy.RETRY | COMPLETE | ABORT | RETHROW, cause)` and handle the error with an event subprocess (`kogito-bpmn` catalog).

## When the bean throws

Observed on 10.2.0 (Quarkus): an exception in the bean fails the `POST /<processId>` call with HTTP 500 and a JSON body `{"message": "...", "failedNodeId": "<task id>", "id": "<instance id>"}`. The instance stays addressable by that id (`GET /<processId>/{id}` returns its variables), but the management `/error` endpoint reported it as not in error state in that configuration, so do not build recovery on it. Model expected failures as data (return a status and branch on it with a gateway) or as an error end event with an event subprocess, and keep exceptions for the unexpected.

## Verify

1. Build with `mvn -B clean package -DskipTests` (process validation runs in `package`, not `compile`), and run the BPMN checker (`kogito-bpmn`).
2. Start the app, then `POST /<processId>` with realistic input and check the result variables.
3. Cover the step in `kogito-testing`, including the failure path.

## References

- [references/quarkus.md](references/quarkus.md): CDI beans, handler registration, injection.
- [references/spring-boot.md](references/spring-boot.md): Spring beans, handler registration.
