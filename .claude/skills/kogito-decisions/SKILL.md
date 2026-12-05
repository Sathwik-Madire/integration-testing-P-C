---
name: kogito-decisions
license: Proprietary
description: |
  Calls business decisions from a Kogito (Apache KIE) process: a DMN model or DRL rule unit via a business rule task. Use when a process needs a decision table or rules. Not for gateway conditions (use kogito-expressions), the process (kogito-bpmn) or Camunda DMN (camunda-dmn). Details in references/.
---

# Kogito Decisions

A business rule task hands process data to a decision and maps the result back. Kogito runs two decision mechanisms inside the same application: **DMN** models and **DRL rule units**. Both are evaluated in process, with no external decision service.

## Prerequisites

- A Kogito project with its runtime chosen (`new-kogito-app`); load only the matching reference: [references/quarkus.md](references/quarkus.md) or [references/spring-boot.md](references/spring-boot.md). Spring Boot needs an extra starter for each mechanism.
- Process rules from `.claude/standards/kogito-bpmn.md`.

## Cross-References

- `kogito-development`: whether a decision is the right mechanism. `kogito-bpmn`: the process around the task. `kogito-expressions`: when a Java gateway condition is enough. `kogito-docs`: DMN and DRL syntax (chapter 2 of the 10.2 documentation).

## Choose the mechanism

| Situation | Use |
|---|---|
| A table or tree of business rules owned by analysts, several inputs, a defined result | DMN |
| Pattern-matching rules over facts that change the facts | DRL rule unit |
| One yes/no branch on a variable | A Java gateway condition (`kogito-expressions`), not a decision |

## DMN decision

1. Put the `.dmn` file under `src/main/resources`. Author it with the Kogito DMN editor (VS Code bundle) or start from the upstream `process-decisions-quarkus/TrafficViolation.dmn`. A small decision table written by hand also works: [references/dmn-example.md](references/dmn-example.md) is a complete model plus its process, built and run on both runtimes. The model has a `name` and a `namespace` on `dmn:definitions`; the task refers to both.
2. Add a business rule task with `implementation="http://www.jboss.org/drools/dmn"`. It has two literal inputs, `namespace` and `model`, one input per DMN input node (named exactly like the node), and one output per DMN decision (named exactly like the decision):

   ```xml
   <bpmn2:businessRuleTask id="_trafficViolation" name="Traffic violation" implementation="http://www.jboss.org/drools/dmn">
     <bpmn2:ioSpecification>
       <bpmn2:dataInput id="_trafficViolation_namespaceInputX" drools:dtype="java.lang.String" itemSubjectRef="_trafficViolation_namespaceInputXItem" name="namespace"/>
       <bpmn2:dataInput id="_trafficViolation_modelInputX" drools:dtype="java.lang.String" itemSubjectRef="_trafficViolation_modelInputXItem" name="model"/>
       <bpmn2:dataInput id="_trafficViolation_ViolationInputX" drools:dtype="org.kie.kogito.traffic.Violation" itemSubjectRef="_trafficViolation_ViolationInputXItem" name="Violation"/>
       <bpmn2:dataOutput id="_trafficViolation_FineOutputX" drools:dtype="org.kie.kogito.traffic.Fine" itemSubjectRef="_trafficViolation_FineOutputXItem" name="Fine"/>
       <bpmn2:inputSet> ...all dataInputRefs... </bpmn2:inputSet>
       <bpmn2:outputSet> ...all dataOutputRefs... </bpmn2:outputSet>
     </bpmn2:ioSpecification>
     <bpmn2:dataInputAssociation>      <!-- literals: assignment/from/to -->
       <bpmn2:targetRef>_trafficViolation_namespaceInputX</bpmn2:targetRef>
       <bpmn2:assignment>
         <bpmn2:from xsi:type="bpmn2:tFormalExpression"><![CDATA[<the DMN namespace>]]></bpmn2:from>
         <bpmn2:to xsi:type="bpmn2:tFormalExpression"><![CDATA[_trafficViolation_namespaceInputX]]></bpmn2:to>
       </bpmn2:assignment>
     </bpmn2:dataInputAssociation>
     <!-- same for "model" (the DMN name); process variables use sourceRef/targetRef -->
   </bpmn2:businessRuleTask>
   ```

   Source: `process-decisions-quarkus/src/main/resources/traffic-rules-dmn.bpmn` (build and test pass on 10.2.0 here, both runtimes). Read the whole task there before writing yours.

## DRL rule unit

1. A Java class implementing `RuleUnitData` whose fields are data stores, in `src/main/java`:

   ```java
   public class LicenseValidationService implements RuleUnitData {
       private SingletonStore<Driver> driver;
       public LicenseValidationService() { this(DataSource.createSingleton()); }
       public LicenseValidationService(SingletonStore<Driver> driver) { this.driver = driver; }
       public SingletonStore<Driver> getDriver() { return driver; }
       public void setDriver(SingletonStore<Driver> driver) { this.driver = driver; }
       public Date getCurrentTime() { return new Date(); }   // readable from rules as `currentTime`
   }
   ```

2. A `.drl` file under `src/main/resources` declaring the same package and `unit`, with rules reading the store by field name:

   ```
   package org.kie.kogito.traffic

   unit LicenseValidationService

   rule "Is driver license valid"
   when
       $driver: /driver[licenseExpiration.after(currentTime)]
   then
       $driver.setValidLicense(true);
   end
   ```

3. A business rule task with `implementation="http://www.jboss.org/drools/rule"` and `drools:ruleFlowGroup="unit:<fully qualified unit class>"`. Its inputs and outputs are named after the unit's fields (`driver`), typed with the fact class and mapped to a process variable on both sides. When no rule is left active the process continues.

   Sources: `process-decisions-quarkus` (`LicenseValidationService`, its `.drl`, the task in `traffic-rules-dmn.bpmn`) and `process-business-rules-quarkus` (`PersonValidationService`). Both build and pass on 10.2.0 here.

## Variable types

A top-level `java.math.BigDecimal` process variable fails the build when a persistence add-on is present (`kogito-persistence`). `java.lang.Double` worked on both runtimes, with and without persistence, as a DMN `number` input and output (the example returned `0.0` and `10.0`). The upstream decision examples carry `BigDecimal` values inside domain classes and run without persistence.

## FEEL

DMN expressions use the Drools FEEL implementation described in the Kogito documentation. Do not use the `camunda-feel` skill for them: it targets Camunda's FEEL engine, and its function list and quirks may not match Kogito's. Look syntax up with `kogito-docs` (chapter 2.1).

## Verify

1. Build (`mvn -B clean package -DskipTests`; validation runs in `package`, not `compile`) and run the checker on the BPMN (`kogito-bpmn`).
2. Start the app and `POST /<processId>` with inputs that hit each rule. The upstream test shows the pattern: it posts `{"driverId": "12345", "violation": {...}}` and asserts the decision outputs in the response (`suspended`, `driver.validLicense`).
3. Cover every rule row in `kogito-testing`.

## References

- [references/dmn-example.md](references/dmn-example.md): a complete hand-written decision table and the process that calls it, run on both runtimes.
- [references/quarkus.md](references/quarkus.md) and [references/spring-boot.md](references/spring-boot.md): dependencies and test setup per runtime.
