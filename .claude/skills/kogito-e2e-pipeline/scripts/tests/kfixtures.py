"""Fixtures for the Kogito tool tests: two unrelated domains, a generated backend written to a temp folder, and
bindings that agree with it. Versions and the port are read from the standard, never written here."""
import json
import subprocess
import sys
from pathlib import Path

import pytest
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

KOGITO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(KOGITO))
sys.path.insert(0, str(_SKILLS / "orkest-core" / "scripts"))

import graph_common as gc  # noqa: E402
import kogito_project as kp  # noqa: E402

FRAG = {"page": None, "line": None, "bbox": None}
PINS = kp.standard_pins()

# ---------------------------------------------------------------- domain 1: expense claims
CLAIMS_BRD = (
    "The claimant submits an expense claim. "
    "The finance service validates the claim against the policy limits. "
    "A manager must approve claims above the threshold. "
    "The finance service sends a payment instruction to the bank gateway. "
    "Rules for travel categories are TBD."
)


def _f(sentence):
    return {"fragment": sentence, "confidence": 0.9, **FRAG}


def _step(sid, seq, summary, actors, sentence, **over):
    return {"id": sid, "seq": seq, "summary": summary, "actors": actors, "dependsOn": [f"R{seq - 1}"] if seq > 1 else [],
            "rules": [], "openItems": [], "requiresHuman": False, "waitsFor": "none", "structure": "single",
            "needsDurableState": False, **_f(sentence), **over}


def claims_extraction():
    return {
        "actors": [
            {"id": "A1", "label": "Claimant", "actorKind": "human", "sourceTerms": ["claimant"], **_f("The claimant submits an expense claim.")},
            {"id": "A2", "label": "Manager", "actorKind": "human", "sourceTerms": ["manager"], **_f("A manager must approve claims above the threshold.")},
            {"id": "A3", "label": "Finance service", "actorKind": "internal-system", "sourceTerms": ["finance service"],
             **_f("The finance service validates the claim against the policy limits.")},
        ],
        "steps": [
            _step("R1", 1, "Validate the claim", ["A3"], "The finance service validates the claim against the policy limits."),
            _step("R2", 2, "Check the claim against the limits", ["A3"], "The finance service validates the claim against the policy limits."),
            _step("R3", 3, "Manager approves large claims", ["A2"], "A manager must approve claims above the threshold.", requiresHuman=True),
            _step("R4", 4, "Send the payment instruction", ["A3"], "The finance service sends a payment instruction to the bank gateway."),
        ],
        "decisions": [
            {"id": "D1", "label": "Claim limits", "stepIds": ["R2"], "classification": "dmn", "classificationReason": "limits owned by finance",
             "inputs": ["amount"], "outputs": ["approvalNeeded"], **_f("The finance service validates the claim against the policy limits.")},
            {"id": "D2", "label": "Approval needed", "stepIds": ["R3"], "classification": "gateway-condition", "classificationReason": "one test",
             "inputs": ["approvalNeeded"], "outputs": [], **_f("A manager must approve claims above the threshold.")},
            {"id": "D3", "label": "Travel category rules", "stepIds": ["R2"], "classification": "blocked", "classificationReason": "rules not enumerated",
             "inputs": [], "outputs": [], **_f("Rules for travel categories are TBD.")},
        ],
        "integrations": [
            {"id": "I1", "stepIds": ["R1"], "protocol": "java", "direction": "outbound", "targetSystem": "finance service", "pathHint": "service-bean",
             **_f("The finance service validates the claim against the policy limits.")},
            {"id": "I2", "stepIds": ["R4"], "protocol": "rest", "direction": "outbound", "targetSystem": "bank gateway", "pathHint": "work-item-handler",
             **_f("The finance service sends a payment instruction to the bank gateway.")},
        ],
        "openQuestions": [
            {"id": "Q1", "text": "Rules for travel categories are TBD.", "severity": "blocking", "stepIds": ["R2"], **_f("Rules for travel categories are TBD.")},
        ],
    }


# ---------------------------------------------------------------- domain 2: ticket triage (no integrations, no decisions)
TRIAGE_BRD = "The support agent reviews each ticket. The ticket stays open until the agent answers."


def triage_extraction():
    return {
        "actors": [{"id": "A1", "label": "Support agent", "actorKind": "human", "sourceTerms": ["support agent"], **_f("The support agent reviews each ticket.")}],
        "steps": [
            _step("R1", 1, "Agent reviews the ticket", ["A1"], "The support agent reviews each ticket.", requiresHuman=True, needsDurableState=True),
            _step("R2", 2, "Wait for the agent answer", [], "The ticket stays open until the agent answers.", waitsFor="signal", structure="embedded-subprocess"),
        ],
        "decisions": [], "integrations": [], "openQuestions": [],
    }


# ---------------------------------------------------------------- the generated backend (Spring Boot flavour)
PKG = "org.example.claims"
PKG_PATH = PKG.replace(".", "/")

NODES = ["_start", "_validate", "_checkLimits", "_needsApproval", "_claims_approve", "_pay", "_end"]


def bpmn_xml():
    flows = [("_f_start", "_start", "_validate", ""), ("_f_validated", "_validate", "_checkLimits", ""),
             ("_f_limits", "_checkLimits", "_needsApproval", ""), ("_f_yes", "_needsApproval", "_claims_approve", "return approvalNeeded;"),
             ("_f_no", "_needsApproval", "_pay", ""), ("_f_approved", "_claims_approve", "_pay", ""), ("_f_paid", "_pay", "_end", "")]
    flow_xml = ""
    for fid, src, dst, cond in flows:
        body = f'<bpmn2:conditionExpression xsi:type="bpmn2:tFormalExpression" language="http://www.java.com/java"><![CDATA[{cond}]]></bpmn2:conditionExpression>' if cond else ""
        flow_xml += f'    <bpmn2:sequenceFlow id="{fid}" sourceRef="{src}" targetRef="{dst}">{body}</bpmn2:sequenceFlow>\n'
    shapes = "".join(f'      <bpmndi:BPMNShape id="shape_{n}" bpmnElement="{n}"><dc:Bounds x="{100 + 160 * i}" y="100" width="56" height="56"/></bpmndi:BPMNShape>\n'
                     for i, n in enumerate(NODES))
    edges = "".join(f'      <bpmndi:BPMNEdge id="edge_{fid}" bpmnElement="{fid}"><di:waypoint x="0" y="0"/><di:waypoint x="10" y="10"/></bpmndi:BPMNEdge>\n'
                    for fid, *_ in flows)
    return f'''<?xml version="1.0" encoding="UTF-8"?>
<bpmn2:definitions xmlns="http://www.omg.org/bpmn20" xmlns:bpmn2="http://www.omg.org/spec/BPMN/20100524/MODEL"
    xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"
    xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:drools="http://www.jboss.org/drools"
    xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" id="_defs" targetNamespace="http://www.omg.org/bpmn20">
  <bpmn2:process id="expenseClaims" drools:packageName="{PKG}" drools:version="1.0" drools:adHoc="false" name="Expense claims" isExecutable="true">
    <bpmn2:startEvent id="_start" name="Claim submitted"><bpmn2:outgoing>_f_start</bpmn2:outgoing></bpmn2:startEvent>
    <bpmn2:serviceTask id="_validate" name="Validate claim" implementation="Java" drools:serviceimplementation="Java" drools:serviceinterface="{PKG}.ClaimService" drools:serviceoperation="validate"/>
    <bpmn2:businessRuleTask id="_checkLimits" name="Check limits" implementation="http://www.jboss.org/drools/dmn">
      <bpmn2:ioSpecification>
        <bpmn2:dataInput id="_checkLimits_namespaceInputX" name="namespace"/>
        <bpmn2:dataInput id="_checkLimits_modelInputX" name="model"/>
        <bpmn2:dataInput id="_checkLimits_amountInputX" name="amount"/>
        <bpmn2:dataOutput id="_checkLimits_approvalNeededOutputX" name="approvalNeeded"/>
        <bpmn2:inputSet/><bpmn2:outputSet/>
      </bpmn2:ioSpecification>
      <bpmn2:dataInputAssociation><bpmn2:targetRef>_checkLimits_namespaceInputX</bpmn2:targetRef>
        <bpmn2:assignment><bpmn2:from xsi:type="bpmn2:tFormalExpression"><![CDATA[http://example.org/limits]]></bpmn2:from><bpmn2:to xsi:type="bpmn2:tFormalExpression"><![CDATA[_checkLimits_namespaceInputX]]></bpmn2:to></bpmn2:assignment></bpmn2:dataInputAssociation>
      <bpmn2:dataInputAssociation><bpmn2:targetRef>_checkLimits_modelInputX</bpmn2:targetRef>
        <bpmn2:assignment><bpmn2:from xsi:type="bpmn2:tFormalExpression"><![CDATA[limits]]></bpmn2:from><bpmn2:to xsi:type="bpmn2:tFormalExpression"><![CDATA[_checkLimits_modelInputX]]></bpmn2:to></bpmn2:assignment></bpmn2:dataInputAssociation>
    </bpmn2:businessRuleTask>
    <bpmn2:exclusiveGateway id="_needsApproval" name="Approval needed?" default="_f_no"/>
    <bpmn2:userTask id="_claims_approve" name="Approve claim">
      <bpmn2:potentialOwner><bpmn2:resourceAssignmentExpression><bpmn2:formalExpression>manager</bpmn2:formalExpression></bpmn2:resourceAssignmentExpression></bpmn2:potentialOwner>
    </bpmn2:userTask>
    <bpmn2:task id="_pay" name="Send payment" drools:taskName="PayTask"/>
    <bpmn2:endEvent id="_end" name="Claim settled"/>
{flow_xml}  </bpmn2:process>
  <bpmndi:BPMNDiagram id="_diagram">
    <bpmndi:BPMNPlane id="_plane" bpmnElement="expenseClaims">
{shapes}{edges}    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn2:definitions>
'''


DMN = '''<?xml version="1.0" encoding="UTF-8"?>
<dmn:definitions xmlns:dmn="https://www.omg.org/spec/DMN/20191111/MODEL/" id="_limits" name="limits" namespace="http://example.org/limits">
  <dmn:inputData id="_amount" name="amount"/>
  <dmn:decision id="_approvalNeeded" name="approvalNeeded"><dmn:variable name="approvalNeeded" typeRef="boolean"/></dmn:decision>
</dmn:definitions>
'''


def pom_xml(runtime="spring-boot"):
    """A pom carrying exactly the pins from the standard."""
    if runtime == "quarkus":
        head = f"<properties><maven.compiler.release>{PINS['javaRelease']}</maven.compiler.release>" \
               f"<quarkus.platform.version>{PINS['quarkus']}</quarkus.platform.version><kogito.version>{PINS['kogito']}</kogito.version></properties>" \
               "<dependencyManagement><dependencies><dependency><artifactId>quarkus-bom</artifactId></dependency></dependencies></dependencyManagement>"
        return f"<project>{head}</project>"
    return (f"<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId>"
            f"<version>{PINS['springBoot']}</version></parent><properties><java.version>{PINS['javaRelease']}</java.version>"
            f"<kogito.version>{PINS['kogito']}</kogito.version></properties></project>")


SURE = ('<testsuite name="{cls}"><testcase classname="{cls}" name="approvedPath"/>'
        '<testcase classname="{cls}" name="smallPath">{small}</testcase></testsuite>')

BACKEND_FILES = {
    "pom.xml": None,  # filled by build_backend
    "src/main/resources/application.properties": f"server.port={PINS.get('port', '')}\n",
    f"src/main/resources/{PKG_PATH}/expenseClaims.bpmn": bpmn_xml(),
    "src/main/resources/limits.dmn": DMN,
    "src/main/resources/PayTask.wid": '[\n  [\n    "name" : "PayTask",\n    "parameters" : [ "Input" : new StringDataType() ]\n  ]\n]\n',
    f"src/main/java/{PKG_PATH}/ClaimService.java": f"package {PKG};\n\n@Component\npublic class ClaimService {{\n    public boolean validate(Object claim) {{ return true; }}\n}}\n",
    f"src/main/java/{PKG_PATH}/PayHandler.java": f"package {PKG};\n\npublic class PayHandler extends DefaultKogitoWorkItemHandler {{\n}}\n",
    f"src/main/java/{PKG_PATH}/HandlerConfig.java": f'package {PKG};\n\n@Component\npublic class HandlerConfig extends DefaultWorkItemHandlerConfig {{\n    {{\n        register("PayTask", new PayHandler());\n    }}\n}}\n',
    f"src/main/java/{PKG_PATH}/ClaimsApplication.java": f'package {PKG};\n\n@SpringBootApplication(scanBasePackages = {{ "org.kie.kogito.**", "{PKG}" }})\npublic class ClaimsApplication {{\n}}\n',
    f"src/test/java/{PKG_PATH}/ClaimsTest.java": f"package {PKG};\n\n@SpringBootTest\nclass ClaimsTest {{\n    @Test void approvedPath() {{}}\n    @Test void smallPath() {{}}\n}}\n",
    f"target/surefire-reports/TEST-{PKG}.ClaimsTest.xml": SURE.format(cls=f"{PKG}.ClaimsTest", small=""),
}


def write_files(root, files):
    for rel, text in files.items():
        p = Path(root) / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")


def claims_bindings(base):
    b = dict(base)
    b["stepBindings"] = [
        {"stepNodeId": "R1", "implementationType": "serviceTask", "bpmnElementIds": ["_validate"], "status": "bound"},
        {"stepNodeId": "R2", "implementationType": "businessRuleTask", "bpmnElementIds": ["_checkLimits"], "status": "bound"},
        {"stepNodeId": "R3", "implementationType": "userTask", "bpmnElementIds": ["_claims_approve"], "status": "bound"},
        {"stepNodeId": "R4", "implementationType": "customTask", "bpmnElementIds": ["_pay"], "status": "bound"},
    ]
    b["integrationBindings"] = [
        {"integrationNodeId": "I1", "mechanism": "service-bean", "decisionReason": "plain application logic", "javaClass": f"{PKG}.ClaimService",
         "operation": "validate", "bpmnElementId": "_validate"},
        {"integrationNodeId": "I2", "mechanism": "work-item-handler", "decisionReason": "named reusable task type", "handlerClass": f"{PKG}.PayHandler",
         "taskName": "PayTask", "bpmnElementId": "_pay"},
    ]
    b["decisionBindings"] = [
        {"decisionNodeId": "D1", "classification": "dmn", "modelFile": "backend/src/main/resources/limits.dmn", "modelName": "limits",
         "modelNamespace": "http://example.org/limits", "bpmnElementId": "_checkLimits"},
        {"decisionNodeId": "D2", "classification": "gateway-condition", "bpmnElementId": "_needsApproval"},
    ]
    b["openQuestionResolutions"] = [{"questionNodeId": q, "resolution": "Standard limits apply to every category", "kind": "assumption",
                                     "resolvedAt": "2026-01-01", "resolvedBy": "user"} for q in ("Q1", "Q2")]
    covered_steps = ["R1", "R2", "R3", "R4"]
    b["testScenarios"] = [
        {"scenarioId": "TS-1", "description": "approval needed", "coveredStepNodeIds": covered_steps, "coveredBpmnElementIds": ["_end"],
         "coveredSequenceFlowIds": ["_f_start", "_f_validated", "_f_limits", "_f_yes", "_f_approved", "_f_paid"], "inputVariables": {"amount": 500},
         "expectedOutcome": "settled after approval", "testClass": "ClaimsTest", "testMethod": "approvedPath"},
        {"scenarioId": "TS-2", "description": "small claim", "coveredStepNodeIds": ["R1", "R2", "R4"], "coveredBpmnElementIds": ["_end"],
         "coveredSequenceFlowIds": ["_f_start", "_f_validated", "_f_limits", "_f_no", "_f_paid"], "inputVariables": {"amount": 5},
         "expectedOutcome": "settled directly", "testClass": "ClaimsTest", "testMethod": "smallPath"},
    ]
    return b


def run_tool(script, *args, cwd):
    return subprocess.run([sys.executable, str(KOGITO / script), *map(str, args)], cwd=cwd, capture_output=True, text=True)


def load(tmp_path, slug):
    req = tmp_path / "projects" / slug / "requirements"
    return (json.loads((req / f"{slug}-req-graph.json").read_text(encoding="utf-8")),
            json.loads((req / f"{slug}-design-bindings.json").read_text(encoding="utf-8")))


def save_bindings(tmp_path, slug, bindings):
    (tmp_path / "projects" / slug / "requirements" / f"{slug}-design-bindings.json").write_text(json.dumps(bindings), encoding="utf-8")


def write_extraction(project_dir, slug, brd_path, extraction):
    doc = {"extractionModel": "claude-code", "extractionModelVersion": "test",
           "sources": {"S1": {"sourceSha256": gc.sha256_file(brd_path), "extraction": extraction}}}
    path = project_dir / "requirements" / f"{slug}-semantic-extraction.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc), encoding="utf-8")
    return path


def standard_is_readable():
    return {"kogito", "springBoot", "quarkus", "javaRelease", "port"} <= set(PINS)


needs_standard = pytest.mark.skipif(not standard_is_readable(), reason="the Kogito implementation standard has no readable version table")
