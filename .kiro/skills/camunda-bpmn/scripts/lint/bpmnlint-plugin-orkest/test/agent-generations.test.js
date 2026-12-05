'use strict';

/**
 * The agent rules read the connector fields of the template generation of the host: v1 (legacy, job type
 * io.camunda.agenticai:aiagent-job-worker:1, 8.8/8.9) and v2 (native, io.camunda.agenticai:aiagent:subprocess:2, 8.10).
 * Field paths: .claude/skills/camunda-ai-agents/references/governance-fields.md.
 */
const nodeTest = require('node:test');
const assert = require('node:assert');
const { createRequire } = require('node:module');
const path = require('node:path');

const requireFromLint = createRequire(path.join(path.resolve(__dirname, '..', '..'), 'package.json'));
const { createModdle } = requireFromLint('bpmnlint/lib/testers/helper');
const { Linter } = requireFromLint('bpmnlint');
const NodeResolver = requireFromLint('bpmnlint/lib/resolver/node-resolver');
const zeebe = requireFromLint('zeebe-bpmn-moddle/resources/zeebe.json');
const { ProcessModel } = require('../lib/model');

const V1 = 'io.camunda.agenticai:aiagent-job-worker:1';
const V2 = 'io.camunda.agenticai:aiagent:subprocess:2';
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function host(jobType, inputs, { version, headers } = {}) {
  const io = Object.entries(inputs).map(([k, v]) => `<zeebe:input source="${esc(v)}" target="${k}" />`).join('');
  const hdr = Object.entries(headers || {}).map(([k, v]) => `<zeebe:header key="${k}" value="${esc(v)}" />`).join('');
  const ver = version ? ` zeebe:modelerTemplateVersion="${version}"` : '';
  return `<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="D"><bpmn:process id="p" isExecutable="true"><bpmn:adHocSubProcess id="Agent"${ver}><bpmn:extensionElements><zeebe:taskDefinition type="${jobType}" retries="2" /><zeebe:ioMapping>${io}</zeebe:ioMapping>${hdr ? `<zeebe:taskHeaders>${hdr}</zeebe:taskHeaders>` : ''}</bpmn:extensionElements><bpmn:scriptTask id="Tool_1" name="Look up status" /></bpmn:adHocSubProcess></bpmn:process></bpmn:definitions>`;
}

async function lint(rule, xml, config = {}) {
  const linter = new Linter({ config: { rules: { [`orkest/${rule}`]: ['error', config] } }, resolver: new NodeResolver({ require: requireFromLint }) });
  const { root } = await createModdle(xml, { zeebe });
  return (await linter.lint(root))[`orkest/${rule}`] || [];
}

nodeTest.describe('agentGeneration', () => {
  nodeTest.it('tells v1 from v2 by the host job type', async () => {
    for (const [type, gen] of [[V1, 'v1'], [V2, 'v2']]) {
      const { root } = await createModdle(host(type, {}), { zeebe });
      const proc = root.rootElements[0];
      const m = new ProcessModel(proc, {});
      assert.strictEqual(m.agentGeneration(m.agents()[0]), gen);
    }
  });
});

// [rule, label, v1 inputs (pass), v1 inputs (fail), v2 inputs (pass), v2 inputs (fail)]
const CASES = [
  ['token-limit-guardrail', 'GOV-001 token limit',
    { 'provider.type': 'anthropic', 'provider.anthropic.model.parameters.maxTokens': '2000' },
    { 'provider.type': 'anthropic' },
    { 'provider.type': 'anthropic', 'provider.anthropic.model.parameters.maxTokens': '2000' },
    { 'provider.type': 'anthropic' }],
  ['token-limit-guardrail', 'GOV-001 token limit (OpenAI)',
    { 'provider.type': 'openai', 'provider.openai.model.parameters.maxCompletionTokens': '2000' },
    // a v2 path on a v1 host is not read
    { 'provider.type': 'openai', 'provider.openai.api.responses.maxOutputTokens': '2000' },
    { 'provider.type': 'openai', 'provider.openai.api.responses.maxOutputTokens': '2000' },
    // a v1 path on a v2 host is not read
    { 'provider.type': 'openai', 'provider.openai.model.parameters.maxCompletionTokens': '2000' }],
  ['model-version-locking', 'GOV-003 model version',
    { 'provider.type': 'azureOpenAi', 'provider.azureOpenAi.model.deploymentName': 'gpt-4o-2024-08-06' },
    { 'provider.type': 'azureOpenAi', 'provider.azureOpenAi.model.deploymentName': 'gpt-latest' },
    { 'provider.type': 'openai', 'provider.openai.model.model': 'gpt-4o-2024-08-06' },
    { 'provider.type': 'openai', 'provider.openai.model.model': 'latest' }],
  ['timeout-guardrail', 'GOV-017 timeout and call limit',
    { 'provider.type': 'anthropic', 'provider.anthropic.timeouts.timeout': 'PT60S', 'data.limits.maxModelCalls': '10' },
    { 'provider.type': 'anthropic', 'data.limits.maxModelCalls': '10' },
    { 'provider.type': 'anthropic', 'provider.anthropic.timeouts.timeout': 'PT60S', 'data.limits.maxModelCalls': '10' },
    { 'provider.type': 'anthropic', 'data.limits.maxModelCalls': '10' }]
];

nodeTest.describe('agent field rules read the paths of the host generation', () => {
  for (const [rule, label, v1ok, v1bad, v2ok, v2bad] of CASES) {
    nodeTest.it(`${label}: v1 host`, async () => {
      assert.strictEqual((await lint(rule, host(V1, v1ok))).length, 0, 'v1 pass case');
      assert.ok((await lint(rule, host(V1, v1bad))).length > 0, 'v1 fail case');
    });
    nodeTest.it(`${label}: v2 host`, async () => {
      assert.strictEqual((await lint(rule, host(V2, v2ok))).length, 0, 'v2 pass case');
      assert.ok((await lint(rule, host(V2, v2bad))).length > 0, 'v2 fail case');
    });
  }

  nodeTest.it('GOV-007 reads the v2 OpenAI temperature under api.<type>', async () => {
    const headers = { deterministic: 'true' };
    const ok = { 'provider.type': 'openai', 'provider.openai.api.type': 'responses', 'provider.openai.api.responses.temperature': '0.2' };
    const hot = { ...ok, 'provider.openai.api.responses.temperature': '0.9' };
    const v1ok = { 'provider.type': 'anthropic', 'provider.anthropic.model.parameters.temperature': '0.2' };
    assert.strictEqual((await lint('temperature-bound', host(V2, ok, { headers }))).length, 0);
    assert.ok((await lint('temperature-bound', host(V2, hot, { headers }))).length > 0);
    assert.strictEqual((await lint('temperature-bound', host(V1, v1ok, { headers }))).length, 0);
    const v1OpenAi = { 'provider.type': 'openai', 'provider.openai.model.parameters.temperature': '0.2' };
    assert.strictEqual((await lint('temperature-bound', host(V1, v1OpenAi, { headers }))).length, 0);
    assert.ok((await lint('temperature-bound', host(V2, v1OpenAi, { headers }))).length > 0, 'a v1-only path is not read on a v2 host');
  });

  nodeTest.it('GOV-017 does not require a provider timeout on the v1 template before version 7 (8.8)', async () => {
    const inputs = { 'provider.type': 'anthropic', 'data.limits.maxModelCalls': '10' };
    assert.strictEqual((await lint('timeout-guardrail', host(V1, inputs, { version: 5 }))).length, 0);
    assert.ok((await lint('timeout-guardrail', host(V1, inputs, { version: 7 }))).length > 0);
    assert.ok((await lint('timeout-guardrail', host(V1, inputs))).length > 0, 'version unknown: required');
    const vertex = { 'provider.type': 'google-vertex-ai', 'data.limits.maxModelCalls': '10' };
    assert.strictEqual((await lint('timeout-guardrail', host(V1, vertex, { version: 7 }))).length, 0, 'Vertex AI has no timeout field before 13');
    assert.ok((await lint('timeout-guardrail', host(V1, vertex, { version: 13 }))).length > 0);
  });
});

nodeTest.describe('GOV-049 and GOV-025 on credentials of each generation', () => {
  const missingKey = (reports) => reports.some((r) => /no API key input/.test(r.message));

  nodeTest.it('v2 OpenAI default backend needs backend.openai.apiKey; a v1 key path does not count', async () => {
    assert.ok(missingKey(await lint('provider-fallback-declared', host(V2, { 'provider.type': 'openai', 'provider.openai.authentication.apiKey': '{{secrets.K}}' }))));
    assert.ok(!missingKey(await lint('provider-fallback-declared', host(V2, { 'provider.type': 'openai', 'provider.openai.backend.openai.apiKey': '=camunda.secrets.K' }))));
  });

  nodeTest.it('v1 OpenAI needs authentication.apiKey; a v2 key path does not count', async () => {
    assert.ok(missingKey(await lint('provider-fallback-declared', host(V1, { 'provider.type': 'openai', 'provider.openai.backend.openai.apiKey': '{{secrets.K}}' }))));
    assert.ok(!missingKey(await lint('provider-fallback-declared', host(V1, { 'provider.type': 'openai', 'provider.openai.authentication.apiKey': '{{secrets.K}}' }))));
  });

  nodeTest.it('v2 backends that do not use an API key are not flagged for a missing key', async () => {
    const foundry = { 'provider.type': 'openai', 'provider.openai.backend.type': 'foundry', 'provider.openai.backend.foundry.authentication.type': 'managedIdentity' };
    assert.ok(!missingKey(await lint('provider-fallback-declared', host(V2, foundry))));
  });

  nodeTest.it('GOV-025 flags a literal v2 client secret and a literal Google JSON key', async () => {
    const bad = (key) => host(V2, { 'provider.type': 'openai', [key]: 'literal-value' });
    assert.ok((await lint('secret-management', bad('provider.openai.backend.custom.authentication.clientSecret'))).length > 0);
    assert.ok((await lint('secret-management', bad('provider.googleGemini.backend.googleVertexAi.authentication.jsonKey'))).length > 0);
    assert.strictEqual((await lint('secret-management', host(V2, { 'provider.type': 'openai', 'provider.openai.backend.custom.authentication.clientSecret': '=camunda.secrets.S' }))).length, 0);
  });
});

nodeTest.describe('v2 custom provider', () => {
  const custom = { 'provider.type': 'custom', 'provider.providerType': 'my-provider', 'provider.parameters': '={maxTokens: 100}', 'provider.model': 'my-model-2026-01' };
  nodeTest.it('GOV-001 and GOV-007 skip a v2 custom provider (limits sit in provider.parameters, not read); GOV-003 reads provider.model', async () => {
    assert.strictEqual((await lint('token-limit-guardrail', host(V2, custom))).length, 0);
    assert.strictEqual((await lint('temperature-bound', host(V2, custom, { headers: { deterministic: 'true' } }))).length, 0);
    assert.strictEqual((await lint('model-version-locking', host(V2, custom))).length, 0);
    assert.ok((await lint('model-version-locking', host(V2, { ...custom, 'provider.model': 'latest' }))).length > 0);
  });
});
