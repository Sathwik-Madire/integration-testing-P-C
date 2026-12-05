'use strict';

/**
 * GOV-025 secret references (legacy {{secrets.NAME}} and the 8.10 FEEL form =camunda.secrets.NAME) and the AI Agent host job
 * types (v1 and v2), through the same Linter the recommended config uses.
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

const V1 = 'io.camunda.agenticai:aiagent-job-worker:1';
const V2 = 'io.camunda.agenticai:aiagent:subprocess:2';
const V1_KEY = 'provider.openai.authentication.apiKey';
const V2_KEY = 'provider.openai.backend.openai.apiKey';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const host = (jobType, keyTarget, keySource) => `<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="D"><bpmn:process id="p" isExecutable="true"><bpmn:adHocSubProcess id="Agent" name="Ask model"><bpmn:extensionElements><zeebe:taskDefinition type="${jobType}" retries="2" /><zeebe:ioMapping><zeebe:input source="openai" target="provider.type" /><zeebe:input source="${esc(keySource)}" target="${keyTarget}" /></zeebe:ioMapping></bpmn:extensionElements><bpmn:scriptTask id="Tool_1" name="Look up status" /></bpmn:adHocSubProcess></bpmn:process></bpmn:definitions>`;

async function lint(rule, xml) {
  const linter = new Linter({ config: { rules: { [`orkest/${rule}`]: ['error', {}] } }, resolver: new NodeResolver({ require: requireFromLint }) });
  const { root } = await createModdle(xml, { zeebe });
  return (await linter.lint(root))[`orkest/${rule}`] || [];
}

nodeTest.describe('GOV-025 secret-management accepts both secret forms', () => {
  for (const ok of ['{{secrets.OPENAI_API_KEY}}', '=camunda.secrets.OPENAI_API_KEY', '=camunda.secrets.`my-key`']) {
    nodeTest.it(`accepts ${ok}`, async () => {
      assert.strictEqual((await lint('secret-management', host(V1, V1_KEY, ok))).length, 0);
    });
  }
  for (const bad of ['sk-literal', '"=camunda.secrets.K"', '=if x then camunda.secrets.K else null', '=[camunda.secrets.K]', '=camunda.secrets.my-key']) {
    nodeTest.it(`rejects ${bad}`, async () => {
      assert.ok((await lint('secret-management', host(V1, V1_KEY, bad))).length > 0);
    });
  }
});

nodeTest.describe('the AI Agent host is recognised for v1 and v2 job types', () => {
  for (const [label, type, key] of [['v1', V1, V1_KEY], ['v2', V2, V2_KEY]]) {
    nodeTest.it(`GOV-049 passes the key of a ${label} host (secret form)`, async () => {
      const reports = await lint('provider-fallback-declared', host(type, key, '=camunda.secrets.K'));
      assert.ok(!reports.some((r) => /API key|secret reference/.test(r.message)), reports.map((r) => r.message).join('\n'));
      assert.ok(reports.some((r) => /FAILED_MODEL_CALL/.test(r.message)), `${label} host was not treated as an agent`);
    });
    nodeTest.it(`GOV-049 flags a literal key on a ${label} host`, async () => {
      const reports = await lint('provider-fallback-declared', host(type, key, 'sk-literal'));
      assert.ok(reports.some((r) => /not a secret reference/.test(r.message)));
    });
  }
});
