/** scanProject (catalog from repo), generateTest (JUnit skeleton), smokeDeploy (REST deploy + start). */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanProject, generateTest, smokeDeploy } from '../lib.mjs';
import { proc, procRoots, CLEAN, EXPR } from './builders.mjs';

const TOOL = fileURLToPath(new URL('../camunda-tool.mjs', import.meta.url));

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'cam7-scan-'));
  const j = join(dir, 'src/main/java/org/acme'); mkdirSync(j, { recursive: true });
  const r = join(dir, 'src/main/resources'); mkdirSync(r, { recursive: true });
  mkdirSync(join(dir, 'node_modules/x'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/x/Ignored.java'), '@Component("ignored") class I implements JavaDelegate {}');
  writeFileSync(join(j, 'CreditScoring.java'), `@Component("creditScoring")\npublic class CreditScoring implements JavaDelegate { }`);
  writeFileSync(join(j, 'SendMail.java'), `@Service\npublic class SendMail implements JavaDelegate { }`);
  writeFileSync(join(j, 'Helper.java'), `@Component("helper")\npublic class Helper { }`);
  writeFileSync(join(j, 'Worker.java'), `@ExternalTaskSubscription("charge-card")\n@Component class Worker implements ExternalTaskHandler {}\n` +
    `@ExternalTaskSubscription(topicName = "ship-order") @Component class W2 implements ExternalTaskHandler {}`);
  writeFileSync(join(j, 'Client.java'), `client.subscribe("reserve-stock").handler(h).open();`);
  writeFileSync(join(r, 'risk.dmn'), `<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/"><decision id="riskDecision" name="Risk"/></definitions>`);
  writeFileSync(join(r, 'review.form'), JSON.stringify({ id: 'loanReviewForm', type: 'default', components: [] }));
  writeFileSync(join(r, 'plain.form'), JSON.stringify({ components: [] }));
  writeFileSync(join(r, 'app.bpmn'), procRoots(`
    <bpmn:userTask id="U" camunda:candidateGroups="analysts,ops" camunda:formRef="loanReviewForm"/>
    <bpmn:serviceTask id="X" camunda:type="external" camunda:topic="from-bpmn"/>
    <bpmn:serviceTask id="Y" camunda:delegateExpression="${EXPR('fromBpmnBean')}"/>`,
    `<bpmn:message id="M" name="PaymentReceived"/><bpmn:error id="E" name="Boom" errorCode="PAYMENT_FAILED"/><bpmn:signal id="S" name="BatchClosed"/>`));
  writeFileSync(join(r, 'application.yaml'), `camunda.bpm:\n  generic-properties:\n    properties:\n      historyTimeToLive: P90D\n`);
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('scan: delegates by @Component name, decapitalised class name, ignoring non-delegates and node_modules', async () => {
  const c = await scanProject(dir);
  const refs = c.activities.filter((a) => a.type === 'delegate').map((a) => a.ref).sort();
  assert.deepEqual(refs, ['creditScoring', 'fromBpmnBean', 'sendMail']);
});
test('scan: external topics from annotations, client.subscribe and bpmn', async () => {
  const c = await scanProject(dir);
  const topics = c.activities.filter((a) => a.type === 'external').map((a) => a.ref).sort();
  assert.deepEqual(topics, ['charge-card', 'from-bpmn', 'reserve-stock', 'ship-order']);
});
test('scan: decisions, forms, messages, errors, signals, roles', async () => {
  const c = await scanProject(dir);
  assert.deepEqual(c.decisions.map((d) => d.ref), ['riskDecision']);
  assert.deepEqual(c.forms.map((f) => f.ref).sort(), ['loanReviewForm', 'plain']);
  assert.deepEqual(c.messages.map((m) => m.name), ['PaymentReceived']);
  assert.deepEqual(c.errors.map((m) => m.errorCode), ['PAYMENT_FAILED']);
  assert.deepEqual(c.signals.map((m) => m.name), ['BatchClosed']);
  assert.deepEqual(c.roles.map((r) => r.ref).sort(), ['analysts', 'ops']);
});
test('scan: conventions from application.yaml and every entry marked with its source', async () => {
  const c = await scanProject(dir);
  assert.equal(c.conventions.historyTimeToLive, 'P90D');
  assert.ok(c.activities.every((a) => a.source));
});
test('scan CLI prints catalog JSON', () => {
  const r = spawnSync('node', [TOOL, 'scan', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).activities.length >= 7);
});

const FLOW = proc(`
  <bpmn:startEvent id="S"><bpmn:outgoing>a</bpmn:outgoing></bpmn:startEvent>
  <bpmn:serviceTask id="Svc" name="Do" camunda:delegateExpression="${EXPR('doIt')}"><bpmn:incoming>a</bpmn:incoming><bpmn:outgoing>b</bpmn:outgoing></bpmn:serviceTask>
  <bpmn:exclusiveGateway id="G" default="fd"><bpmn:incoming>b</bpmn:incoming><bpmn:outgoing>c</bpmn:outgoing><bpmn:outgoing>fd</bpmn:outgoing></bpmn:exclusiveGateway>
  <bpmn:serviceTask id="Ext" name="Charge" camunda:type="external" camunda:topic="charge-card"><bpmn:incoming>c</bpmn:incoming><bpmn:outgoing>e</bpmn:outgoing></bpmn:serviceTask>
  <bpmn:userTask id="Review" name="Review" camunda:formRef="f"><bpmn:incoming>fd</bpmn:incoming><bpmn:outgoing>g</bpmn:outgoing></bpmn:userTask>
  <bpmn:endEvent id="E"><bpmn:incoming>e</bpmn:incoming><bpmn:incoming>g</bpmn:incoming></bpmn:endEvent>
  <bpmn:sequenceFlow id="a" sourceRef="S" targetRef="Svc"/><bpmn:sequenceFlow id="b" sourceRef="Svc" targetRef="G"/>
  <bpmn:sequenceFlow id="c" sourceRef="G" targetRef="Ext"><bpmn:conditionExpression>${EXPR('amount > 100')}</bpmn:conditionExpression></bpmn:sequenceFlow>
  <bpmn:sequenceFlow id="fd" sourceRef="G" targetRef="Review"/>
  <bpmn:sequenceFlow id="e" sourceRef="Ext" targetRef="E"/><bpmn:sequenceFlow id="g" sourceRef="Review" targetRef="E"/>`);

test('gen-test: JUnit 5 class keyed on process id, mocks delegates, follows default flow', async () => {
  const j = await generateTest(FLOW, { resource: 'p.bpmn' });
  assert.match(j, /class PProcessTest/);
  assert.match(j, /@Deployment\(resources = \{ "p\.bpmn" \}\)/);
  assert.match(j, /Mocks\.register\("doIt"/);
  assert.match(j, /startProcessInstanceByKey\("p"/);
  assert.match(j, /isWaitingAt\("Review"\)/);
  assert.match(j, /complete\(task\(\)\)/);
  assert.match(j, /isEnded\(\)/);
  assert.doesNotMatch(j, /charge-card/); // default branch taken, not the conditional one
  assert.match(j, /amount/);              // variable hint from the condition
});
test('gen-test: external task + message + timer waits', async () => {
  const x = procRoots(`
    <bpmn:startEvent id="S"><bpmn:outgoing>a</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="Ext" camunda:type="external" camunda:topic="charge-card"><bpmn:incoming>a</bpmn:incoming><bpmn:outgoing>b</bpmn:outgoing></bpmn:serviceTask>
    <bpmn:intermediateCatchEvent id="Msg"><bpmn:incoming>b</bpmn:incoming><bpmn:outgoing>c</bpmn:outgoing><bpmn:messageEventDefinition messageRef="M"/></bpmn:intermediateCatchEvent>
    <bpmn:intermediateCatchEvent id="Tmr"><bpmn:incoming>c</bpmn:incoming><bpmn:outgoing>fd</bpmn:outgoing><bpmn:timerEventDefinition><bpmn:timeDuration>PT1H</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:intermediateCatchEvent>
    <bpmn:endEvent id="E"><bpmn:incoming>fd</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="a" sourceRef="S" targetRef="Ext"/><bpmn:sequenceFlow id="b" sourceRef="Ext" targetRef="Msg"/>
    <bpmn:sequenceFlow id="c" sourceRef="Msg" targetRef="Tmr"/><bpmn:sequenceFlow id="fd" sourceRef="Tmr" targetRef="E"/>`,
    `<bpmn:message id="M" name="PaymentReceived"/>`);
  const j = await generateTest(x, { resource: 'p.bpmn' });
  assert.match(j, /completeExternalTask\("charge-card"\)/);
  assert.match(j, /createMessageCorrelation\("PaymentReceived"\)/);
  assert.match(j, /execute\(job\(\)\)/);
});
test('gen-test: asyncBefore/asyncAfter nodes get execute(job()) in the right order', async () => {
  const x = proc(`
    <bpmn:startEvent id="S"><bpmn:outgoing>a</bpmn:outgoing></bpmn:startEvent>
    <bpmn:userTask id="U" camunda:asyncBefore="true" camunda:asyncAfter="true"><bpmn:incoming>a</bpmn:incoming><bpmn:outgoing>b</bpmn:outgoing></bpmn:userTask>
    <bpmn:endEvent id="E"><bpmn:incoming>b</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="a" sourceRef="S" targetRef="U"/><bpmn:sequenceFlow id="b" sourceRef="U" targetRef="E"/>`);
  const j = await generateTest(x, { resource: 'p.bpmn' });
  const i = (re) => j.search(re);
  const wait = j.indexOf('isWaitingAt("U")'), done = j.indexOf('complete(task())');
  assert.ok(j.indexOf('asyncBefore on U') > 0 && j.indexOf('asyncBefore on U') < wait, 'job before wait');
  assert.ok(wait < done && done < j.indexOf('asyncAfter on U'), 'job after completion');
});
test('gen-test CLI writes java to stdout', () => {
  const f = join(dir, 'clean.bpmn'); writeFileSync(f, CLEAN);
  const r = spawnSync('node', [TOOL, 'gen-test', f], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /class PProcessTest/);
});

function fakeEngine() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}`);
      const json = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/engine-rest/deployment/create') return json({ id: 'dep1', deployedProcessDefinitions: { 'p:1': { id: 'p:1', key: 'p' } } });
      if (req.url === '/engine-rest/process-definition/key/p/start') return json({ id: 'inst1' });
      if (req.url.startsWith('/engine-rest/incident')) return json([{ activityId: 'Svc', incidentMessage: 'no bean' }]);
      if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }
      return json({ message: 'nope ' + req.url }, 404);
    });
  });
  return new Promise((ok) => srv.listen(0, () => ok({ srv, calls, url: `http://localhost:${srv.address().port}/engine-rest` })));
}

test('smoke: deploys, starts, reports incidents, cleans up', async () => {
  const { srv, calls, url } = await fakeEngine();
  try {
    const f = join(dir, 'p.bpmn'); writeFileSync(f, CLEAN);
    const r = await smokeDeploy(url, [f], { cleanup: true });
    assert.equal(r.deploymentId, 'dep1');
    assert.equal(r.processKey, 'p');
    assert.equal(r.instanceId, 'inst1');
    assert.equal(r.incidents.length, 1);
    assert.equal(r.ok, false);
    assert.ok(calls.includes('DELETE /engine-rest/deployment/dep1?cascade=true'));
  } finally { srv.close(); }
});
test('smoke: start=false only deploys; a rejected deploy throws with the engine message', async () => {
  const { srv, calls, url } = await fakeEngine();
  try {
    const f = join(dir, 'p.bpmn'); writeFileSync(f, CLEAN);
    const r = await smokeDeploy(url, [f], { start: false });
    assert.equal(r.instanceId, undefined);
    assert.ok(!calls.some((c) => c.includes('/start')));
    await assert.rejects(smokeDeploy(url + '/bad', [f]), /nope|404/);
  } finally { srv.close(); }
});

test('smoke CLI: exit 1 and prints incidents', async () => {
  const { spawn } = await import('node:child_process');
  const { srv, url } = await fakeEngine();
  try {
    const f = join(dir, 'p.bpmn'); writeFileSync(f, CLEAN);
    const out = await new Promise((ok) => {
      const c = spawn('node', [TOOL, 'smoke', url, f, '--cleanup', '--var', 'amount=5']);
      let so = ''; c.stdout.on('data', (d) => (so += d)); c.on('close', (code) => ok({ code, so }));
    });
    assert.equal(out.code, 1);
    assert.match(out.so, /INCIDENTS \(1\)/);
    assert.match(out.so, /Deployment removed/);
  } finally { srv.close(); }
});

test('gen-test: a BPMN name or id cannot break out of a generated // comment or the Javadoc (security audit PEGA-10)', async () => {
  const bs = String.fromCharCode(92);
  const x = proc(`
    <bpmn:startEvent id="S"><bpmn:outgoing>a</bpmn:outgoing></bpmn:startEvent>
    <bpmn:serviceTask id="Ext" name="x&#10;Runtime.getRuntime().exec(&quot;calc&quot;);&#10;/* y */ ${bs}u000a z" camunda:type="external" camunda:topic="t"><bpmn:incoming>a</bpmn:incoming><bpmn:outgoing>b</bpmn:outgoing></bpmn:serviceTask>
    <bpmn:userTask id="U" name="a&#10;System.exit(1);"><bpmn:incoming>b</bpmn:incoming><bpmn:outgoing>c</bpmn:outgoing></bpmn:userTask>
    <bpmn:endEvent id="E"><bpmn:incoming>c</bpmn:incoming></bpmn:endEvent>
    <bpmn:sequenceFlow id="a" sourceRef="S" targetRef="Ext"/><bpmn:sequenceFlow id="b" sourceRef="Ext" targetRef="U"/><bpmn:sequenceFlow id="c" sourceRef="U" targetRef="E"/>`);
  const j = await generateTest(x, { resource: 'p.bpmn' });
  const lines = j.split(String.fromCharCode(10)).filter((l) => /Runtime\.getRuntime|System\.exit/.test(l));
  assert.ok(lines.length >= 2, 'the hostile text should still be visible as comment text');
  for (const l of lines) assert.match(l, /\/\/ /, `must sit after a // on its own line: ${l}`);
  assert.ok(!j.includes(bs + 'u000a'), 'no unicode escape may reach the generated source');
});
