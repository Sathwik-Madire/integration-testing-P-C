"""Builds the provider-failover chain the pipeline generates for an agentic Camunda workflow, as BPMN XML with diagram interchange.

Shape (see .claude/skills/camunda-ai-agents/references/provider-fallback.md):

    Start -> Set up (providerIdx = 0) -> Retry join -> Pick provider -> Agent_0 .. Agent_n -> Done join -> End
    Agent_i --FAILED_MODEL_CALL--> Next provider_i (providerIdx + 1) -> Retry join
    Pick provider --(no provider left)--> Alert -> Wait (timer) -> Start over (providerIdx = 0) -> Cycles gateway
        -> Retry join (or Operator action first, when maxWaitCycles is set)

Tests use it for the pass fixture and, through `flaws`, one deliberately broken variant per rule of check [9b]. The integration run
in docs/provider-failover.md deploys the very same output. Names only: a key never appears here; `{{secrets.NAME}}` stands for it.
"""
from __future__ import annotations

import json
from pathlib import Path
from xml.sax.saxutils import quoteattr
_SKILLS = next(p for p in Path(__file__).resolve().parents if p.name == "skills")  # the .claude/skills folder

REGISTRY = json.loads((_SKILLS / "orkest-core" / "scripts" / "llm-providers.json").read_text(encoding="utf-8"))["providers"]
TEMPLATE_ID = "io.camunda.connectors.agenticai.aiagent.jobworker.v1"
TEMPLATE_VERSION = "8"
ERROR_EXPRESSION = 'if error.code = "FAILED_MODEL_CALL" then bpmnError("FAILED_MODEL_CALL", error.message, {providerError: error}) else null'
ROW = 380


def _name(names: dict, fid: str) -> str:
    return f" name={quoteattr(names[fid])}" if fid in names else ""


def _attr(value: str) -> str:
    return quoteattr(value)


def _provider_inputs(entry: dict, flaws: set[str], index: int) -> list[tuple[str, str]]:
    meta = next(p for p in REGISTRY if p["id"] == entry["provider"])
    kind = {"openai-compatible": "openaiCompatible"}.get(meta["camundaProvider"], meta["camundaProvider"])
    key = f"{{{{secrets.{entry['secretName']}}}}}"
    if "literal_key" in flaws and index == 0:
        key = "sk-literal-not-a-secret"
    model = entry["model"] + ("-other" if "wrong_model" in flaws and index == 0 else "")
    rows = [("provider.type", kind)]
    if kind == "openaiCompatible":
        rows.append(("provider.openaiCompatible.endpoint", entry.get("baseUrl") or meta["baseUrl"]))
    token_field = {"openai": "maxCompletionTokens", "openaiCompatible": "maxCompletionTokens", "googleVertexAi": "maxOutputTokens", "google-vertex-ai": "maxOutputTokens"}.get(kind, "maxTokens")
    rows += [(f"provider.{kind}.authentication.apiKey", key), (f"provider.{kind}.model.model", model), (f"provider.{kind}.timeouts.timeout", "PT60S"),
             (f"provider.{kind}.model.parameters.{token_field}", "=2000"), (f"provider.{kind}.model.parameters.temperature", "=0.2")]
    return rows


def _agent(i: int, entry: dict, flaws: set[str], retries: str, backoff: str) -> str:
    inputs = _provider_inputs(entry, flaws, i)
    mapping = "".join(f"<zeebe:input source={_attr(v)} target={_attr(k)} />" for k, v in inputs)
    expr = ERROR_EXPRESSION if not ("no_error_expression" in flaws and i == 0) else "null"
    return f"""    <bpmn:adHocSubProcess id="Agent_{i}" name="Ask {entry['provider']}" zeebe:modelerTemplate="{TEMPLATE_ID}" zeebe:modelerTemplateVersion="{TEMPLATE_VERSION}">
      <bpmn:extensionElements>
        <zeebe:taskDefinition type="io.camunda.agenticai:aiagent-job-worker:1" retries="{retries}" />
        <zeebe:ioMapping>
          {mapping}
          <zeebe:input source={_attr('="You are a support agent. Use the tool to look up the status, then answer in one sentence."')} target="data.systemPrompt.prompt" />
          <zeebe:input source={_attr('=question')} target="data.userPrompt.prompt" />
          <zeebe:input target="agentContext" />
          <zeebe:input source="in-process" target="data.memory.storage.type" />
          <zeebe:input source="=20" target="data.memory.contextWindowSize" />
          <zeebe:input source="=6" target="data.limits.maxModelCalls" />
          <zeebe:input source="WAIT_FOR_TOOL_CALL_RESULTS" target="data.events.behavior" />
          <zeebe:input source="text" target="data.response.format.type" />
          <zeebe:input source="=false" target="data.response.format.parseJson" />
          <zeebe:input source="=false" target="data.response.includeAssistantMessage" />
          <zeebe:input source="=false" target="data.response.includeAgentContext" />
          <zeebe:input target="agent" />
          <zeebe:output source="=agent" target="agent" />
        </zeebe:ioMapping>
        <zeebe:taskHeaders>
          <zeebe:header key="elementTemplateVersion" value="{TEMPLATE_VERSION}" />
          <zeebe:header key="elementTemplateId" value="{TEMPLATE_ID}" />
          <zeebe:header key="errorExpression" value={_attr('=' + expr)} />
          <zeebe:header key="retryBackoff" value="{backoff}" />
          <zeebe:header key="agent_role" value="Support assistant" />
          <zeebe:header key="authorized_tools" value="Tool_LookupStatus_{i}" />
          <zeebe:header key="min_confidence" value="0.75" />
          <zeebe:header key="prompt_registry_id" value="PR-1001" />
          <zeebe:header key="response_schema_id" value="answer-text-v1" />
          <zeebe:header key="use_semantic_cache" value="false" />
          <zeebe:header key="data_sensitivity" value="low" />
          <zeebe:header key="deterministic" value="true" />
        </zeebe:taskHeaders>
        <zeebe:adHoc outputCollection="toolCallResults" outputElement="={{id: toolCall._meta.id, name: toolCall._meta.name, content: toolCallResult}}" />
      </bpmn:extensionElements>
      <bpmn:incoming>Flow_Pick_{i}</bpmn:incoming>
      <bpmn:outgoing>Flow_Done_{i}</bpmn:outgoing>
      <bpmn:scriptTask id="Tool_LookupStatus_{i}" name="Look up status">
        <bpmn:documentation>Look up the status of the request. Returns a short status text. Call it once before answering.</bpmn:documentation>
        <bpmn:extensionElements><zeebe:script expression="=&quot;in progress&quot;" resultVariable="toolCallResult" /></bpmn:extensionElements>
      </bpmn:scriptTask>
    </bpmn:adHocSubProcess>
"""


def build(providers: list[dict], wait: str = "PT15M", max_wait_cycles: int = 0, flaws: set[str] | frozenset[str] = frozenset(),
          alert_url: str = "http://127.0.0.1:18102/alert", process_id: str = "llm_failover_chain", retries: str = "2", backoff: str = "PT30S") -> str:
    """BPMN XML for a chain over `providers` (entries as in bindings llm.providers). `flaws` names the deliberate breakages."""
    flaws = set(flaws)
    n = len(providers)
    agents_n = n - 1 if "missing_agent" in flaws else n
    p: list[str] = []  # process elements
    flows: list[tuple[str, str, str, str | None]] = []  # id, source, target, condition
    names: dict[str, str] = {}

    def flow(fid, src, dst, cond=None, default=False):
        flows.append((fid, src, dst, cond))
        if default:
            defaults[src] = fid

    defaults: dict[str, str] = {}
    out_of: dict[str, list[str]] = {}
    in_of: dict[str, list[str]] = {}

    flow("Flow_Start", "Start_Request", "Task_SetUp")
    flow("Flow_SetUp", "Task_SetUp", "Gateway_Retry")
    flow("Flow_Retry", "Gateway_Retry", "Gateway_Pick")
    for i in range(agents_n):
        flow(f"Flow_Pick_{i}", "Gateway_Pick", f"Agent_{i}", f"=providerIdx = {i}")
        names[f"Flow_Pick_{i}"] = f"Use {providers[i]['provider']}"
        flow(f"Flow_Done_{i}", f"Agent_{i}", "Gateway_Done")
        if not ("no_boundary" in flaws and i == 0):
            flow(f"Flow_Failed_{i}", f"Boundary_Failed_{i}", f"Task_Next_{i}")
            flow(f"Flow_Next_{i}", f"Task_Next_{i}", "Event_End_Error" if "error_end" in flaws and i == 0 else "Gateway_Retry")
    flow("Flow_Exhausted", "Gateway_Pick", "Event_Wait" if "no_alert" in flaws else "Task_Alert", default=True)
    names["Flow_Exhausted"] = "None left"
    if "no_alert" not in flaws:
        after_alert = "Task_Reset" if "no_timer" in flaws else "Event_Wait"
        if "alert_no_boundary" in flaws:
            flow("Flow_Alerted", "Task_Alert", after_alert)
        else:
            flow("Flow_Alerted", "Task_Alert", "Gateway_Alerted")
            flow("Flow_AlertFailed", "Boundary_AlertFailed", "Gateway_Alerted")
            flow("Flow_AlertTimeout", "Boundary_AlertTimeout", "Gateway_Alerted")
            flow("Flow_AlertDone", "Gateway_Alerted", after_alert)
    if "no_timer" not in flaws:
        flow("Flow_Waited", "Event_Wait", "Task_Reset")
    operator = max_wait_cycles > 0 and "no_operator" not in flaws
    if operator:
        flow("Flow_Reset", "Task_Reset", "Gateway_Cycles")
        flow("Flow_Operator_Needed", "Gateway_Cycles", "Task_Operator", "=waitCycles >= maxWaitCycles")
        names["Flow_Operator_Needed"] = "Yes"
        flow("Flow_Operator_Done", "Task_Operator", "Gateway_Retry")
        flow("Flow_Operator_Timeout", "Boundary_OperatorTimeout", "Gateway_Retry")
        flow("Flow_Keep_Waiting", "Gateway_Cycles", "Gateway_Retry", default=True)
        names["Flow_Keep_Waiting"] = "No"
    else:
        flow("Flow_Keep_Waiting", "Task_Reset", "Gateway_Retry")
    flow("Flow_Merged", "Gateway_Done", "Gateway_Confidence")
    flow("Flow_Answered", "Gateway_Confidence", "End_Answered", default=True)
    names["Flow_Answered"] = "No"
    flow("Flow_LowConfidence", "Gateway_Confidence", "Task_Review", "=low_confidence = true")
    names["Flow_LowConfidence"] = "Yes"
    flow("Flow_Reviewed", "Task_Review", "End_Reviewed")
    flow("Flow_ReviewOverdue", "Boundary_ReviewTimeout", "End_ReviewOverdue")

    for fid, src, dst, _ in flows:
        out_of.setdefault(src, []).append(fid)
        in_of.setdefault(dst, []).append(fid)

    def io(node):
        return "".join(f"<bpmn:incoming>{f}</bpmn:incoming>" for f in in_of.get(node, [])) + "".join(f"<bpmn:outgoing>{f}</bpmn:outgoing>" for f in out_of.get(node, []))

    p.append(f'    <bpmn:startEvent id="Start_Request" name="Request received">{io("Start_Request")}</bpmn:startEvent>')
    p.append(f"""    <bpmn:scriptTask id="Task_SetUp" name="Start with first provider">
      <bpmn:extensionElements>
        <zeebe:script expression="=0" resultVariable="providerIdx" />
        <zeebe:ioMapping><zeebe:output source="=0" target="providerIdx" /><zeebe:output source="=0" target="waitCycles" /><zeebe:output source={_attr(chr(61) + chr(34) + wait + chr(34))} target="exhaustedWait" /><zeebe:output source="={max_wait_cycles}" target="maxWaitCycles" /></zeebe:ioMapping>
      </bpmn:extensionElements>{io("Task_SetUp")}</bpmn:scriptTask>""")
    p.append(f'    <bpmn:exclusiveGateway id="Gateway_Retry">{io("Gateway_Retry")}</bpmn:exclusiveGateway>')
    pick_default = f' default="{defaults["Gateway_Pick"]}"'
    p.append(f'    <bpmn:exclusiveGateway id="Gateway_Pick" name="Which provider is next?"{pick_default}>{io("Gateway_Pick")}</bpmn:exclusiveGateway>')
    for i in range(agents_n):
        p.append(_agent(i, providers[i], flaws, retries, backoff))
        if not ("no_boundary" in flaws and i == 0):
            p.append(f"""    <bpmn:boundaryEvent id="Boundary_Failed_{i}" name="Model call failed" attachedToRef="Agent_{i}"><bpmn:outgoing>Flow_Failed_{i}</bpmn:outgoing><bpmn:errorEventDefinition id="ErrDef_Failed_{i}" errorRef="Error_FailedModelCall" /></bpmn:boundaryEvent>
    <bpmn:scriptTask id="Task_Next_{i}" name="Switch to the next provider">
      <bpmn:extensionElements><zeebe:script expression="=providerIdx + 1" resultVariable="providerIdx" /></bpmn:extensionElements>{io(f"Task_Next_{i}")}</bpmn:scriptTask>""")
    if "no_alert" not in flaws:
        p.append(f"""    <bpmn:serviceTask id="Task_Alert" name="Alert the team">
      <bpmn:extensionElements>
        <zeebe:taskDefinition type="io.camunda:http-json:1" retries="3" />
        <zeebe:ioMapping>
          <zeebe:input source="noAuth" target="authentication.type" />
          <zeebe:input source="post" target="method" />
          <zeebe:input source={_attr(alert_url)} target="url" />
          <zeebe:input source={_attr('={text: "Every AI model provider is out of quota. The workflow is waiting and will try again.", waitedCycles: waitCycles}')} target="body" />
        </zeebe:ioMapping>
        <zeebe:taskHeaders>
          <zeebe:header key="errorExpression" value={_attr('=bpmnError("ALERT_FAILED", "The alert could not be sent", {alertError: error})')} />
          <zeebe:header key="retryBackoff" value="PT5S" />
          <zeebe:header key="idempotency-key" value="provider-quota-alert" />
          <zeebe:header key="resultVariable" value="alertResponse" />
          <zeebe:header key="circuit_breaker_enabled" value="true" />
          <zeebe:header key="failure_threshold" value="5" />
          <zeebe:header key="owner_team" value="platform-team" />
        </zeebe:taskHeaders>
      </bpmn:extensionElements>{io("Task_Alert")}</bpmn:serviceTask>""")
        if "alert_no_boundary" not in flaws:
            p.append(f'    <bpmn:boundaryEvent id="Boundary_AlertFailed" name="Alert failed" attachedToRef="Task_Alert"><bpmn:outgoing>Flow_AlertFailed</bpmn:outgoing><bpmn:errorEventDefinition id="ErrDef_AlertFailed" errorRef="Error_AlertFailed" /></bpmn:boundaryEvent>')
            p.append(f'    <bpmn:boundaryEvent id="Boundary_AlertTimeout" name="Alert took too long" attachedToRef="Task_Alert"><bpmn:outgoing>Flow_AlertTimeout</bpmn:outgoing><bpmn:timerEventDefinition id="Timer_AlertTimeout"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">PT2M</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:boundaryEvent>')
    if "no_timer" not in flaws:
        p.append(f'    <bpmn:intermediateCatchEvent id="Event_Wait" name="Wait, then try again">{io("Event_Wait")}<bpmn:timerEventDefinition id="Timer_Wait"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">=exhaustedWait</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:intermediateCatchEvent>')
    p.append(f"""    <bpmn:scriptTask id="Task_Reset" name="Start over with first provider">
      <bpmn:extensionElements>
        <zeebe:script expression="=0" resultVariable="providerIdx" />
        <zeebe:ioMapping><zeebe:output source="=0" target="providerIdx" /><zeebe:output source="=waitCycles + 1" target="waitCycles" /></zeebe:ioMapping>
      </bpmn:extensionElements>{io("Task_Reset")}</bpmn:scriptTask>""")
    if operator:
        p.append(f'    <bpmn:exclusiveGateway id="Gateway_Cycles" name="Asked an operator yet?" default="{defaults["Gateway_Cycles"]}">{io("Gateway_Cycles")}</bpmn:exclusiveGateway>')
        p.append(f'    <bpmn:userTask id="Task_Operator" name="Fix model providers"><bpmn:extensionElements><zeebe:userTask /><zeebe:formDefinition formId="provider-operator-action" /><zeebe:assignmentDefinition candidateGroups="provider-operators" /></bpmn:extensionElements>{io("Task_Operator")}</bpmn:userTask>')
        p.append('    <bpmn:boundaryEvent id="Boundary_OperatorTimeout" name="Operator did not answer" attachedToRef="Task_Operator"><bpmn:outgoing>Flow_Operator_Timeout</bpmn:outgoing><bpmn:timerEventDefinition id="Timer_OperatorTimeout"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">PT24H</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:boundaryEvent>')
    if "no_alert" not in flaws and "alert_no_boundary" not in flaws:
        p.append(f'    <bpmn:exclusiveGateway id="Gateway_Alerted">{io("Gateway_Alerted")}</bpmn:exclusiveGateway>')
    p.append(f'    <bpmn:exclusiveGateway id="Gateway_Done">{io("Gateway_Done")}</bpmn:exclusiveGateway>')
    p.append(f'    <bpmn:exclusiveGateway id="Gateway_Confidence" name="Low confidence?" default="Flow_Answered">{io("Gateway_Confidence")}</bpmn:exclusiveGateway>')
    p.append(f'    <bpmn:endEvent id="End_Answered" name="Request answered">{io("End_Answered")}</bpmn:endEvent>')
    p.append(f'    <bpmn:userTask id="Task_Review" name="Review answer"><bpmn:extensionElements><zeebe:userTask /><zeebe:assignmentDefinition candidateGroups="answer-reviewers" /></bpmn:extensionElements>{io("Task_Review")}</bpmn:userTask>')
    p.append('    <bpmn:boundaryEvent id="Boundary_ReviewTimeout" name="Not reviewed in time" attachedToRef="Task_Review"><bpmn:outgoing>Flow_ReviewOverdue</bpmn:outgoing><bpmn:timerEventDefinition id="Timer_ReviewTimeout"><bpmn:timeDuration xsi:type="bpmn:tFormalExpression">PT24H</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:boundaryEvent>')
    p.append(f'    <bpmn:endEvent id="End_Reviewed" name="Answer reviewed">{io("End_Reviewed")}</bpmn:endEvent>')
    p.append(f'    <bpmn:endEvent id="End_ReviewOverdue" name="Review overdue">{io("End_ReviewOverdue")}</bpmn:endEvent>')
    if "error_end" in flaws:
        p.append(f'    <bpmn:endEvent id="Event_End_Error" name="Providers failed">{io("Event_End_Error")}<bpmn:errorEventDefinition id="ErrDef_End" errorRef="Error_FailedModelCall" /></bpmn:endEvent>')

    seq = "".join(
        f'    <bpmn:sequenceFlow id="{fid}"{_name(names, fid)} sourceRef="{src}" targetRef="{dst}">'
        + (f'<bpmn:conditionExpression xsi:type="bpmn:tFormalExpression">{cond}</bpmn:conditionExpression>' if cond else "")
        + "</bpmn:sequenceFlow>\n"
        for fid, src, dst, cond in flows
    )
    errors = '  <bpmn:error id="Error_FailedModelCall" name="FAILED_MODEL_CALL" errorCode="FAILED_MODEL_CALL" />\n  <bpmn:error id="Error_AlertFailed" name="ALERT_FAILED" errorCode="ALERT_FAILED" />\n'
    xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" xmlns:modeler="http://camunda.org/schema/modeler/1.0" id="Definitions_{process_id}" targetNamespace="http://bpmn.io/schema/bpmn" modeler:executionPlatform="Camunda Cloud" modeler:executionPlatformVersion="8.9.0">
  <bpmn:process id="{process_id}" name="AI answer with model failover" isExecutable="true">
    <bpmn:extensionElements><zeebe:properties><zeebe:property name="process_version" value="v1.0.0" /><zeebe:property name="sla_duration" value="PT24H" /><zeebe:property name="tenantId" value="default" /><zeebe:property name="productLine" value="ai-agents" /><zeebe:property name="region" value="eu-central-1" /><zeebe:property name="owner_team" value="platform-team" /><zeebe:property name="primary_region" value="eu-central-1" /><zeebe:property name="failover_region" value="eu-west-1" /><zeebe:property name="incident_notification_target" value="slack:incidents" /></zeebe:properties></bpmn:extensionElements>
{chr(10).join(p)}
{seq}  </bpmn:process>
{errors}{_diagram(process_id, n if "missing_agent" not in flaws else n - 1, flows, flaws, max_wait_cycles, names)}</bpmn:definitions>
"""
    return xml


# ---- diagram interchange: fixed grid, one row per provider, the wait loop above ----

def _diagram(process_id, agents_n, flows, flaws, max_wait_cycles, names) -> str:
    top = 280
    cy = top + 100
    shapes: dict[str, tuple[int, int, int, int]] = {
        "Start_Request": (30, cy - 18, 36, 36), "Task_SetUp": (130, cy - 40, 100, 80), "Gateway_Retry": (300, cy - 25, 50, 50),
        "Gateway_Pick": (450, cy - 25, 50, 50), "Gateway_Done": (950, cy - 25, 50, 50), "End_Answered": (1190, cy - 18, 36, 36),
        "Gateway_Confidence": (1060, cy - 25, 50, 50), "Task_Review": (1160, 470, 100, 80), "Boundary_ReviewTimeout": (1192, 532, 36, 36),
        "End_Reviewed": (1320, 492, 36, 36), "End_ReviewOverdue": (1192, 610, 36, 36),
        "Task_Alert": (590, 100, 100, 80), "Gateway_Alerted": (730, 115, 50, 50), "Event_Wait": (820, 122, 36, 36), "Task_Reset": (900, 100, 100, 80),
        "Gateway_Cycles": (1120, 115, 50, 50), "Task_Operator": (1270, 100, 100, 80), "Event_End_Error": (820, 122, 36, 36),
        "Boundary_AlertFailed": (622, 162, 36, 36), "Boundary_AlertTimeout": (642, 82, 36, 36), "Boundary_OperatorTimeout": (1352, 122, 36, 36),
    }
    for i in range(agents_n):
        y = top + i * ROW
        shapes[f"Agent_{i}"] = (590, y, 300, 200)
        shapes[f"Tool_LookupStatus_{i}"] = (690, y + 60, 100, 80)
        shapes[f"Boundary_Failed_{i}"] = (722, y + 182, 36, 36)
        shapes[f"Task_Next_{i}"] = (680, y + 270, 100, 80)
    mid = lambda k: (shapes[k][0] + shapes[k][2] // 2, shapes[k][1] + shapes[k][3] // 2)
    right = lambda k: (shapes[k][0] + shapes[k][2], mid(k)[1])
    left = lambda k: (shapes[k][0], mid(k)[1])
    top_of = lambda k: (mid(k)[0], shapes[k][1])
    bottom = lambda k: (mid(k)[0], shapes[k][1] + shapes[k][3])
    pts: dict[str, list[tuple[int, int]]] = {}
    for fid, src, dst, _ in flows:
        if fid.startswith("Flow_Pick_"):
            i = int(fid.rsplit("_", 1)[1])
            a, b = (right(src), left(dst)) if i == 0 else (bottom(src), left(dst))
            pts[fid] = [a, b] if i == 0 else [a, (a[0], b[1]), b]
        elif fid.startswith("Flow_Done_"):
            i = int(fid.rsplit("_", 1)[1])
            a, b = right(src), left(dst) if i == 0 else bottom(dst)
            pts[fid] = [a, b] if i == 0 else [a, (b[0], a[1]), b]
        elif fid.startswith("Flow_Failed_"):
            a, b = bottom(src), left(dst)
            pts[fid] = [a, (a[0], b[1]), b]
        elif fid.startswith("Flow_Next_"):
            a = left(src)
            b = bottom("Gateway_Retry")
            pts[fid] = [a, (b[0], a[1]), b] if dst != "Event_End_Error" else [right(src), (880, a[1]), (880, 140), (856, 140)]
        elif fid == "Flow_Exhausted":
            a, b = top_of(src), left(dst)
            pts[fid] = [a, (a[0], b[1]), b]
        elif fid == "Flow_AlertFailed":
            a, b = bottom(src), bottom(dst)
            
            pts[fid] = [a, (a[0], 245), (b[0], 245), b]
        elif fid == "Flow_LowConfidence":
            a, b = bottom(src), left(dst)
            pts[fid] = [a, (a[0], b[1]), b]
        elif fid == "Flow_ReviewOverdue":
            pts[fid] = [bottom(src), top_of(dst)]
        elif fid == "Flow_AlertTimeout":
            a, b = top_of(src), top_of(dst)
            pts[fid] = [a, (a[0], 70), (b[0], 70), b]
        elif fid == "Flow_Operator_Timeout":
            a, b = right(src), top_of("Gateway_Retry")
            pts[fid] = [a, (1410, a[1]), (1410, 34), (b[0], 34), b]
        elif fid == "Flow_Keep_Waiting":
            a = top_of(src)
            b = top_of("Gateway_Retry")
            pts[fid] = [a, (a[0], 10), (b[0], 10), b]
        elif fid == "Flow_Operator_Needed":
            pts[fid] = [right(src), left(dst)]
        elif fid == "Flow_Operator_Done":
            a, b = top_of(src), top_of("Gateway_Retry")
            pts[fid] = [a, (a[0], 22), (b[0], 22), b]
        else:
            pts[fid] = [right(src), left(dst)]
    out = [f'  <bpmndi:BPMNDiagram id="Diagram_{process_id}"><bpmndi:BPMNPlane id="Plane_{process_id}" bpmnElement="{process_id}">']
    for k, (x, y, w, h) in shapes.items():
        if k.startswith("Boundary_Failed_") and int(k.rsplit("_", 1)[1]) >= agents_n:
            continue
        if k.startswith(("Agent_", "Tool_", "Task_Next_")) and int(k.rsplit("_", 1)[1]) >= agents_n:
            continue
        if k in ("Task_Operator", "Gateway_Cycles", "Boundary_OperatorTimeout") and not (max_wait_cycles > 0 and "no_operator" not in flaws):
            continue
        if (k == "Task_Alert" and "no_alert" in flaws) or (k == "Event_Wait" and "no_timer" in flaws) or (k in ("Boundary_AlertFailed", "Boundary_AlertTimeout") and ({"no_alert", "alert_no_boundary"} & flaws)):
            continue
        if k == "Event_End_Error" and "error_end" not in flaws:
            continue
        if k.startswith("Boundary_Failed_") and "no_boundary" in flaws and k.endswith("_0"):
            continue
        extra = ' isExpanded="true"' if k.startswith("Agent_") else ""
        label = _label(k, x, y, w, h)
        out.append(f'    <bpmndi:BPMNShape id="{k}_di" bpmnElement="{k}"{extra}><dc:Bounds x="{x}" y="{y}" width="{w}" height="{h}" />{label}</bpmndi:BPMNShape>')
    for fid, line in pts.items():
        label = ""
        if fid == "Flow_Keep_Waiting" and fid in names:  # its last horizontal segment is at the top edge: the name sits beside the first vertical one
            label = f'<bpmndi:BPMNLabel><dc:Bounds x="{line[0][0] + 6}" y="76" width="40" height="27" /></bpmndi:BPMNLabel>'
        elif fid in names:  # the name sits just above the flow's last horizontal segment
            (x1, y1), (x2, y2) = next((a, b) for a, b in reversed(list(zip(line, line[1:]))) if a[1] == b[1])
            width = max(40, 7 * len(names[fid]) + 10)
            label = f'<bpmndi:BPMNLabel><dc:Bounds x="{(x1 + x2) // 2 - width // 2}" y="{y1 - 32}" width="{width}" height="27" /></bpmndi:BPMNLabel>'
        out.append(f'    <bpmndi:BPMNEdge id="{fid}_di" bpmnElement="{fid}">' + "".join(f'<di:waypoint x="{x}" y="{y}" />' for x, y in line) + label + "</bpmndi:BPMNEdge>")
    out.append("  </bpmndi:BPMNPlane></bpmndi:BPMNDiagram>\n")
    return "\n".join(out)


def _label(key: str, x: int, y: int, w: int, h: int) -> str:
    """Explicit label bounds for the elements whose name is drawn outside the shape (events and gateways)."""
    if key == "Event_Wait":
        box = (x + w // 2 - 45, y - 31, 90, 27)
    elif key == "Gateway_Confidence":
        box = (x, y - 40, 100, 27)
    elif key.startswith(("Start_", "End_", "Event_")):
        box = (x + w // 2 - 45, y + h + 4, 90, 27)
    elif key in ("Gateway_Pick", "Gateway_Cycles"):
        box = (x - 85, y - 32, 80, 27)
    elif key.startswith("Gateway_"):
        return ""
    elif key == "Boundary_AlertTimeout":
        box = (x - 94, y - 32, 90, 27)
    elif key == "Boundary_OperatorTimeout":
        box = (x + w + 4, y + h + 12, 90, 27)
    elif key.startswith("Boundary_"):
        box = (x + w + 4, y + h + 2, 80, 27)
    else:
        return ""
    return f'<bpmndi:BPMNLabel><dc:Bounds x="{box[0]}" y="{box[1]}" width="{box[2]}" height="{box[3]}" /></bpmndi:BPMNLabel>'
