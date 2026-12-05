import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBuildMap } from '../src/build-map.js';
import { engineLabel, stageLabel } from '../src/engines.js';

// Characterizes the one capitalising rule the server uses for names it has no description for: it raises only the
// first character and leaves the rest alone. It must stay the same wherever it is applied.
describe('capitalising a name nobody described', () => {
  it.each([
    ['newengine', 'Newengine'],
    ['camunda', 'Camunda 8'],
    ['mixedCase', 'MixedCase'],
    ['ALREADY', 'ALREADY'],
    ['', ''],
    ['élan', 'Élan'],
    ['1st', '1st'],
  ])('engineLabel(%j) is %j', (id, expected) => {
    expect(engineLabel(id)).toBe(expected);
  });

  it('turns dashes into spaces first for stages, and only raises the first letter', () => {
    expect(stageLabel('a-bC-d')).toBe('A bC d');
    expect(stageLabel('some-new-stage')).toBe('Some new stage');
    expect(stageLabel('x')).toBe('X');
  });
});

describe('the name of a connector the build map shows', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-case-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const label = (templateId: string) => {
    fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'resources', 'p.bpmn'), `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="D">
  <bpmn:process id="p" isExecutable="true"><bpmn:serviceTask id="T" name="Call" zeebe:modelerTemplate="${templateId}"><bpmn:extensionElements><zeebe:taskDefinition type="x:1" retries="3" /></bpmn:extensionElements></bpmn:serviceTask></bpmn:process>
</bpmn:definitions>`);
    return readBuildMap(dir, 'p', 'resources/p.bpmn').elements[0]?.implementation?.label;
  };

  it.each([
    ['io.camunda.connectors.email.v1', 'Email connector'],
    ['io.camunda.connectors.http-json.v2', 'Http json connector'],
    ['io.camunda.connectors.slack_post', 'Slack post connector'],
    ['plainid', 'Plainid connector'],
  ])('%s is shown as %j', (templateId, expected) => {
    expect(label(templateId)).toBe(expected);
  });
});
