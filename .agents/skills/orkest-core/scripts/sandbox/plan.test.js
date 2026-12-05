const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toolsFor } = require('./plan.js');
const { buildScript } = require('./provision.js');
const fs = require('fs');
const path = require('path');
const list = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'toolchains.json'), 'utf-8'));

test('each engine asks only for tools the allow-list has, and the installer accepts them', () => {
  for (const [engine, version] of [['camunda', '8.9'], ['camunda', '8.6'], ['camunda7', null], ['kogito', null], ['temporal', null], ['pega-camunda8', '8.9']]) {
    const tools = toolsFor(engine, version);
    assert.ok(tools.length > 0, engine);
    assert.doesNotThrow(() => buildScript(tools, list), `${engine} ${version}: ${tools}`);
  }
});

test('the Java version follows the engine row', () => {
  assert.ok(toolsFor('camunda', '8.9').includes('java:21'));
  assert.ok(toolsFor('camunda', '8.6').includes('java:17'));
  assert.ok(toolsFor('kogito', null).includes('maven'));
  assert.ok(toolsFor('temporal', null).includes('temporal-cli'));
});
