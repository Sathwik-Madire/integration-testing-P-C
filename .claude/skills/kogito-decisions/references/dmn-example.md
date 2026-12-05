# A complete DMN decision and its process

Built and run on Kogito 10.2.0 on both Quarkus 3.27.2 and Spring Boot 3.5.10. `POST /pricing` with `{"amount":50}` returned `"discount":0.0` and with `{"amount":150}` returned `"discount":10.0` (HTTP 201). The Spring Boot project also had `org.drools:drools-decisions-spring-boot-starter` (`spring-boot.md`).

The model has no diagram section (`dmndi`). The engine does not need it; whether the Kogito DMN editor opens a model without one was not tested, so create the diagram in the editor if analysts will maintain the file.

## Contents

- `Discount.dmn`
- The process

## `Discount.dmn`

```xml
<?xml version="1.0" encoding="UTF-8"?>
<dmn:definitions xmlns:dmn="http://www.omg.org/spec/DMN/20180521/MODEL/" xmlns="https://kie.org/dmn/discount" xmlns:feel="http://www.omg.org/spec/DMN/20180521/FEEL/" xmlns:kie="http://www.drools.org/kie/dmn/1.2" id="_discount_definitions" name="Discount" typeLanguage="http://www.omg.org/spec/DMN/20180521/FEEL/" namespace="https://kie.org/dmn/discount">
  <dmn:inputData id="_amountInput" name="Amount">
    <dmn:variable id="_amountVariable" name="Amount" typeRef="number"/>
  </dmn:inputData>
  <dmn:decision id="_discountDecision" name="Discount">
    <dmn:variable id="_discountVariable" name="Discount" typeRef="number"/>
    <dmn:informationRequirement id="_discountRequirement">
      <dmn:requiredInput href="#_amountInput"/>
    </dmn:informationRequirement>
    <dmn:decisionTable id="_discountTable" hitPolicy="UNIQUE" preferredOrientation="Rule-as-Row">
      <dmn:input id="_amountColumn">
        <dmn:inputExpression id="_amountExpression" typeRef="number">
          <dmn:text>Amount</dmn:text>
        </dmn:inputExpression>
      </dmn:input>
      <dmn:output id="_discountColumn"/>
      <dmn:rule id="_ruleSmall">
        <dmn:inputEntry id="_ruleSmallIn"><dmn:text>&lt; 100</dmn:text></dmn:inputEntry>
        <dmn:outputEntry id="_ruleSmallOut"><dmn:text>0</dmn:text></dmn:outputEntry>
      </dmn:rule>
      <dmn:rule id="_ruleLarge">
        <dmn:inputEntry id="_ruleLargeIn"><dmn:text>&gt;= 100</dmn:text></dmn:inputEntry>
        <dmn:outputEntry id="_ruleLargeOut"><dmn:text>10</dmn:text></dmn:outputEntry>
      </dmn:rule>
    </dmn:decisionTable>
  </dmn:decision>
</dmn:definitions>
```

The input node is named `Amount` and the decision `Discount`; the task below uses those exact names.

## The process

Process variables are `Double` (see the variable-types note in `SKILL.md`):

```xml
<bpmn2:itemDefinition id="_amountItem" structureRef="java.lang.Double"/>
<bpmn2:itemDefinition id="_discountItem" structureRef="java.lang.Double"/>
<bpmn2:itemDefinition id="_rule_namespaceInputXItem" structureRef="java.lang.String"/>
<bpmn2:itemDefinition id="_rule_modelInputXItem" structureRef="java.lang.String"/>
<bpmn2:itemDefinition id="_rule_AmountInputXItem" structureRef="java.lang.Double"/>
<bpmn2:itemDefinition id="_rule_DiscountOutputXItem" structureRef="java.lang.Double"/>

<bpmn2:process id="pricing" drools:packageName="org.acme.wb" drools:version="1.0" drools:adHoc="false" name="pricing" isExecutable="true" processType="Public">
  <bpmn2:property id="amount" itemSubjectRef="_amountItem" name="amount"/>
  <bpmn2:property id="discount" itemSubjectRef="_discountItem" name="discount"/>
  <bpmn2:startEvent id="_start" name="Price requested"/>
  <bpmn2:businessRuleTask id="_rule" name="Discount" implementation="http://www.jboss.org/drools/dmn">
    <bpmn2:ioSpecification>
      <bpmn2:dataInput id="_rule_namespaceInputX" drools:dtype="java.lang.String" itemSubjectRef="_rule_namespaceInputXItem" name="namespace"/>
      <bpmn2:dataInput id="_rule_modelInputX" drools:dtype="java.lang.String" itemSubjectRef="_rule_modelInputXItem" name="model"/>
      <bpmn2:dataInput id="_rule_AmountInputX" drools:dtype="java.lang.Double" itemSubjectRef="_rule_AmountInputXItem" name="Amount"/>
      <bpmn2:dataOutput id="_rule_DiscountOutputX" drools:dtype="java.lang.Double" itemSubjectRef="_rule_DiscountOutputXItem" name="Discount"/>
      <bpmn2:inputSet>
        <bpmn2:dataInputRefs>_rule_namespaceInputX</bpmn2:dataInputRefs>
        <bpmn2:dataInputRefs>_rule_modelInputX</bpmn2:dataInputRefs>
        <bpmn2:dataInputRefs>_rule_AmountInputX</bpmn2:dataInputRefs>
      </bpmn2:inputSet>
      <bpmn2:outputSet>
        <bpmn2:dataOutputRefs>_rule_DiscountOutputX</bpmn2:dataOutputRefs>
      </bpmn2:outputSet>
    </bpmn2:ioSpecification>
    <bpmn2:dataInputAssociation>
      <bpmn2:targetRef>_rule_namespaceInputX</bpmn2:targetRef>
      <bpmn2:assignment>
        <bpmn2:from xsi:type="bpmn2:tFormalExpression"><![CDATA[https://kie.org/dmn/discount]]></bpmn2:from>
        <bpmn2:to xsi:type="bpmn2:tFormalExpression"><![CDATA[_rule_namespaceInputX]]></bpmn2:to>
      </bpmn2:assignment>
    </bpmn2:dataInputAssociation>
    <bpmn2:dataInputAssociation>
      <bpmn2:targetRef>_rule_modelInputX</bpmn2:targetRef>
      <bpmn2:assignment>
        <bpmn2:from xsi:type="bpmn2:tFormalExpression"><![CDATA[Discount]]></bpmn2:from>
        <bpmn2:to xsi:type="bpmn2:tFormalExpression"><![CDATA[_rule_modelInputX]]></bpmn2:to>
      </bpmn2:assignment>
    </bpmn2:dataInputAssociation>
    <bpmn2:dataInputAssociation>
      <bpmn2:sourceRef>amount</bpmn2:sourceRef>
      <bpmn2:targetRef>_rule_AmountInputX</bpmn2:targetRef>
    </bpmn2:dataInputAssociation>
    <bpmn2:dataOutputAssociation>
      <bpmn2:sourceRef>_rule_DiscountOutputX</bpmn2:sourceRef>
      <bpmn2:targetRef>discount</bpmn2:targetRef>
    </bpmn2:dataOutputAssociation>
  </bpmn2:businessRuleTask>
  <bpmn2:endEvent id="_end" name="Priced"/>
  <bpmn2:sequenceFlow id="_f1" sourceRef="_start" targetRef="_rule"/>
  <bpmn2:sequenceFlow id="_f2" sourceRef="_rule" targetRef="_end"/>
</bpmn2:process>
```

Add the diagram section as in the `kogito-bpmn` catalog. The `namespace` literal equals the DMN `namespace`, and `model` equals the DMN `name`.
