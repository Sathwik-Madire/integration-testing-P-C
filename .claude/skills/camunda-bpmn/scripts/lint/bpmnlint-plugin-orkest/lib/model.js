'use strict';

/**
 * Read access to one executable process for the governance rules: Zeebe extension elements (moddle types zeebe:TaskDefinition,
 * zeebe:TaskHeaders, zeebe:IoMapping, zeebe:AssignmentDefinition, zeebe:CalledElement, zeebe:Subscription, zeebe:Properties),
 * the flow graph of each scope and a few classifications (AI Agent host, mutation, connector).
 */

const { is, isAny } = require('bpmnlint-utils');

// AI Agent host job types (v1 and v2 templates), one list shared with .claude/skills/camunda-e2e-pipeline/scripts/graph_check.py.
const AGENT_JOB_TYPES = require('./agent-job-types.json').hostJobTypes;
const FAILED_CALL = 'FAILED_MODEL_CALL';
// A secret reference is the legacy {{secrets.NAME}} (8.8/8.9) or the 8.10 centralized FEEL form =camunda.secrets.NAME
// (backticks around a name with dashes, e.g. =camunda.secrets.`my-key`). The FEEL form is only valid as the whole value.
const SECRET_RE = /^(\{\{secrets\.[A-Za-z0-9_]+\}\}|=camunda\.secrets\.([A-Za-z_][A-Za-z0-9_]*|`[A-Za-z0-9_-]+`))$/;
// Embedded in a longer value (e.g. a Bearer header), only the legacy placeholder works.
const SECRET_INNER_RE = /\{\{secrets\.[A-Za-z0-9_]+\}\}/g;
const ISO_DURATION_RE = /^P(?=\d|T\d)(\d+Y)?(\d+M)?(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/;
const AI_HEADERS = new Set(['max_tokens', 'redact_pii', 'data_sensitivity', 'model_version', 'use_semantic_cache', 'prompt_registry_id',
  'response_schema_id', 'temperature', 'agent_role', 'authorized_tools', 'agent_tool_use', 'min_confidence']);
const AI_TYPE_RE = /agent|llm|anthropic|openai|claude|gpt|gemini/i;
const ACTIVITIES = ['bpmn:Task', 'bpmn:UserTask', 'bpmn:ServiceTask', 'bpmn:ScriptTask', 'bpmn:BusinessRuleTask', 'bpmn:ManualTask',
  'bpmn:SendTask', 'bpmn:ReceiveTask', 'bpmn:SubProcess', 'bpmn:AdHocSubProcess', 'bpmn:CallActivity', 'bpmn:Transaction'];

// Template generation by host job type: v1 = legacy template (8.8/8.9), v2 = native template (8.10).
const GENERATIONS = require('./agent-job-types.json').generations;

// Field paths of the AI Agent connector templates that the rules read, per generation. Source: the element templates of
// camunda/connectors (connectors/agentic-ai/connector-aiagent/element-templates: v1 files versions 5, 7, 13 and
// agenticai-ai-agent-subprocess.v2.json); table in .claude/skills/camunda-ai-agents/references/governance-fields.md.
// Fields that are the same in both generations (data.*, provider.type) are read with agentInput directly.
const AGENT_FIELDS = {
  // v1: provider.<p>.model.parameters.maxTokens | maxCompletionTokens | maxOutputTokens (Vertex AI)
  // v2: anthropic, bedrock, googleGemini: ...model.parameters.maxTokens; openai: api.<completions|responses>.maxCompletionTokens|maxOutputTokens;
  //     mistral: provider.mistral.parameters.maxTokens. The custom provider (provider.parameters, a map) is not read.
  tokenLimit: {
    v1: /^provider\.[^.]+\.model\.parameters\.(maxTokens|maxCompletionTokens|maxOutputTokens)$/,
    v2: /^provider\.(anthropic|bedrock|googleGemini)\.model\.parameters\.maxTokens$|^provider\.openai\.api\.(completions\.maxCompletionTokens|responses\.maxOutputTokens)$|^provider\.mistral\.parameters\.maxTokens$/
  },
  temperature: {
    v1: /^provider\.[^.]+\.model\.parameters\.temperature$/,
    v2: /^provider\.(anthropic|bedrock|googleGemini)\.model\.parameters\.temperature$|^provider\.openai\.api\.(completions|responses)\.temperature$|^provider\.mistral\.parameters\.temperature$/
  },
  // v1 Azure OpenAI names the model model.deploymentName; v2 has provider.<p>.model.model and, for custom, provider.model
  model: {
    v1: /^provider\.[^.]+\.model\.(model|deploymentName)$/,
    v2: /^provider\.[^.]+\.model\.model$|^provider\.model$/
  },
  timeout: {
    v1: /^provider\.[^.]+\.timeouts\.timeout$/,
    v2: /^provider\.[^.]+\.timeouts\.timeout$/
  },
  // v1: provider.<p>.authentication.apiKey; v2: provider.<p>.backend.<b>.apiKey or ...backend.<b>.authentication.apiKey (Bedrock: provider.bedrock.authentication.apiKey)
  apiKey: {
    v1: /\.authentication\.apiKey$/,
    v2: /^provider\.bedrock\.authentication\.apiKey$|^provider\.[^.]+\.backend\.[A-Za-z0-9-]+\.(authentication\.)?apiKey$/
  }
};
const TOKEN_LIMIT_FIELD = AGENT_FIELDS.tokenLimit.v1;
const TEMPERATURE_FIELD = AGENT_FIELDS.temperature.v1;
const MODEL_FIELD = AGENT_FIELDS.model.v1;
const TIMEOUT_FIELD = AGENT_FIELDS.timeout.v1;

const isTrue = (text) => String(text == null ? '' : text).trim().toLowerCase() === 'true';
const positiveInt = (text) => /^\d+$/.test(String(text == null ? '' : text).trim()) && parseInt(text, 10) > 0;
const number = (text) => {
  const t = String(text == null ? '' : text).trim().replace(/^=/, '').trim();
  return t !== '' && Number.isFinite(Number(t)) ? Number(t) : null;
};

function ext(el, type) {
  const values = el && el.extensionElements && el.extensionElements.values;
  return (values || []).find((v) => v.$type === type);
}

function node(type, el) {
  return is(el, type);
}

/** Strongly connected groups of nodes (a loop is a group with several nodes or a self edge). */
function loops(edges) {
  let counter = 0;
  const index = new Map(), low = new Map(), on = new Set(), stack = [], out = [];
  function visit(v) {
    index.set(v, counter); low.set(v, counter); counter++;
    stack.push(v); on.add(v);
    for (const w of edges.get(v) || []) {
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
    }
    if (low.get(v) === index.get(v)) {
      const group = [];
      for (;;) { const w = stack.pop(); on.delete(w); group.push(w); if (w === v) break; }
      if (group.length > 1 || (edges.get(v) || []).includes(v)) out.push(group);
    }
  }
  for (const v of edges.keys()) if (!index.has(v)) visit(v);
  return out;
}

class ProcessModel {
  constructor(process, cfg) {
    this.process = process;
    this.cfg = cfg;
    this._all = null;
  }

  // -- elements
  /** Every flow element of the process, in document order, nested scopes included. */
  all() {
    if (!this._all) {
      const out = [];
      const walk = (scope) => {
        for (const el of scope.flowElements || []) {
          out.push(el);
          if (el.flowElements) walk(el);
        }
      };
      walk(this.process);
      this._all = out;
    }
    return this._all;
  }

  els(...types) {
    return this.all().filter((e) => isAny(e, types));
  }

  scopes() {
    return [this.process, ...this.els('bpmn:SubProcess', 'bpmn:AdHocSubProcess', 'bpmn:Transaction')];
  }

  nodes(scope) { return (scope.flowElements || []).filter((e) => is(e, 'bpmn:FlowNode')); }
  flows(scope) { return (scope.flowElements || []).filter((e) => is(e, 'bpmn:SequenceFlow')); }
  boundaries(el) { return this.els('bpmn:BoundaryEvent').filter((b) => b.attachedToRef === el); }
  outgoing(scope, el) { return this.flows(scope).filter((f) => f.sourceRef === el); }
  parentOf(el) { return el.$parent; }
  definitions(el) { return el.eventDefinitions || []; }
  definition(el, type) { return this.definitions(el).find((d) => is(d, type)); }
  hasDefinition(el, type) { return !!this.definition(el, type); }

  // -- Zeebe extension elements
  taskDefinition(el) { return ext(el, 'zeebe:TaskDefinition'); }
  taskType(el) { const td = this.taskDefinition(el); return ((td && td.type) || '').trim(); }
  template(el) { return el.get('zeebe:modelerTemplate') || ''; }

  headers(el) {
    const out = {};
    const h = ext(el, 'zeebe:TaskHeaders');
    for (const x of (h && h.values) || []) out[x.key] = x.value == null ? '' : x.value;
    return out;
  }

  inputs(el) {
    const out = {};
    const io = ext(el, 'zeebe:IoMapping');
    for (const x of (io && io.inputParameters) || []) out[x.target] = x.source == null ? '' : x.source;
    return out;
  }

  outputs(el) {
    const out = {};
    const io = ext(el, 'zeebe:IoMapping');
    for (const x of (io && io.outputParameters) || []) out[x.target] = x.source == null ? '' : x.source;
    return out;
  }

  props() {
    const out = {};
    const p = ext(this.process, 'zeebe:Properties');
    for (const x of (p && p.properties) || []) out[x.name] = x.value == null ? '' : x.value;
    return out;
  }

  marker(name) { return (this.cfg.markers || {})[name] || ''; }

  // -- classification
  isAgent(el) { return is(el, 'bpmn:AdHocSubProcess') && AGENT_JOB_TYPES.some((t) => this.taskType(el).startsWith(t)); }
  agents() { return this.els('bpmn:AdHocSubProcess').filter((e) => this.isAgent(e)); }
  isAgentTool(el) { return !!el.$parent && this.isAgent(el.$parent); }
  isConnector(el) { return !!this.template(el) || this.taskType(el).startsWith('io.camunda:'); }

  headerAiTasks() {
    return this.els('bpmn:ServiceTask').filter((t) => !this.isConnector(t)
      && (AI_TYPE_RE.test(this.taskType(t)) || Object.keys(this.headers(t)).some((k) => AI_HEADERS.has(k))));
  }

  aiTasks() { return [...this.agents(), ...this.headerAiTasks()]; }

  isMutation(el) {
    if (isTrue(this.headers(el)[this.marker('mutationHeader')])) return true;
    const tokens = new Set(this.taskType(el).toLowerCase().split(/[^a-z0-9]+/));
    return (this.cfg.mutationVerbs || []).some((v) => tokens.has(v));
  }

  /** 'v1' (legacy template) or 'v2' (native template) by the host's job type; null when it is not an AI Agent host. */
  agentGeneration(host) {
    const type = this.taskType(host);
    return Object.keys(GENERATIONS).find((g) => GENERATIONS[g].some((t) => type.startsWith(t))) || null;
  }

  /** zeebe:modelerTemplateVersion of the host as a number, or null when the host does not record it. */
  agentTemplateVersion(host) {
    const n = parseInt(host.get('zeebe:modelerTemplateVersion'), 10);
    return Number.isFinite(n) ? n : null;
  }

  /** True when the host's token limit and temperature sit in a field the rules cannot read: the v2 custom provider keeps them in the free-form provider.parameters map. */
  agentFieldUnread(host) {
    return this.agentGeneration(host) === 'v2' && this.agentInput(host, 'provider.type') === 'custom';
  }

  /** Value of a generation-specific connector field (a key of AGENT_FIELDS), read with the host's own generation. */
  agentField(host, name) {
    const gen = this.agentGeneration(host) || 'v1';
    return this.agentInput(host, AGENT_FIELDS[name][gen]);
  }

  agentInput(host, test) {
    const inputs = this.inputs(host);
    const key = Object.keys(inputs).find((k) => (test instanceof RegExp ? test.test(k) : k.endsWith(test)));
    return key === undefined ? null : inputs[key];
  }

  // -- flow graph of one scope; a boundary event hangs off the task it is attached to
  graph(scope, boundaries = true) {
    const edges = new Map(this.nodes(scope).map((n) => [n, []]));
    for (const f of this.flows(scope)) {
      if (!edges.has(f.sourceRef)) edges.set(f.sourceRef, []);
      edges.get(f.sourceRef).push(f.targetRef);
    }
    if (boundaries) {
      for (const b of this.nodes(scope).filter((n) => is(n, 'bpmn:BoundaryEvent'))) {
        if (edges.has(b.attachedToRef)) edges.get(b.attachedToRef).push(b);
      }
    }
    return edges;
  }

  reach(scope, starts, stop = () => false, boundaries = true) {
    const edges = this.graph(scope, boundaries);
    const seen = [];
    const todo = [...starts];
    while (todo.length) {
      const n = todo.shift();
      if (!n || seen.includes(n)) continue;
      seen.push(n);
      if (!stop(n)) todo.push(...(edges.get(n) || []));
    }
    return seen;
  }

  /** The nodes a flow-out of `el` leads to (sequence flows only). */
  targets(scope, el) { return this.outgoing(scope, el).map((f) => f.targetRef); }

  catchesFailedCall(boundary) {
    const d = this.definition(boundary, 'bpmn:ErrorEventDefinition');
    return !!d && (!d.errorRef || d.errorRef.errorCode === FAILED_CALL);
  }

  written(el) {
    const names = new Set([...Object.keys(this.outputs(el)), ...Object.keys(this.inputs(el))]);
    const script = ext(el, 'zeebe:Script');
    if (script && script.resultVariable) names.add(script.resultVariable);
    return names;
  }
}

module.exports = {
  ProcessModel, ext, loops, node, is, isAny,
  AGENT_JOB_TYPES, FAILED_CALL, SECRET_RE, SECRET_INNER_RE, ISO_DURATION_RE, ACTIVITIES,
  AGENT_FIELDS, TOKEN_LIMIT_FIELD, TEMPERATURE_FIELD, MODEL_FIELD, TIMEOUT_FIELD,
  isTrue, positiveInt, number
};
