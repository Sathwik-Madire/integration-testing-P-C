import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, ev, fakeSpawn, makeEnv, settle, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

describe('a message with a short line to show', () => {
  async function send(body: object) {
    env = makeEnv();
    env.store.create('loan', 'Loan', { engineVersion: '8.9' });
    const spawned = fakeSpawn([{ lines: [ev.result()] }]);
    const settings = claudeSettings();
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => settings, undefined, () => []);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => settings, checkDocuments: checkNothing, detectInstalls: () => [] });
    const res = await request(app).post('/api/projects/loan/messages').set('Host', TEST_HOST).set('Origin', TEST_ORIGIN).send({ engine: 'camunda', ...body });
    await settle();
    return { res, spawned, users: env.hub.read('loan').flatMap((i) => (i.event.type === 'message' && i.event.role === 'user' ? [i.event.text] : [])) };
  }

  it('shows the short line in the chat and gives the agent the full request', async () => {
    const { res, spawned, users } = await send({ text: 'FULL REQUEST WITH ALL THE RULES', shown: 'Fixing: the scenario that fails' });
    expect(res.status).toBe(202);
    expect(users).toEqual(['Fixing: the scenario that fails']);
    expect(spawned.calls[0].args.join(' ')).toContain('FULL REQUEST WITH ALL THE RULES');
    expect(spawned.calls[0].args.join(' ')).not.toContain('Fixing: the scenario that fails');
  });

  it('shows the text itself when no line is given, and cleans and caps a line that is', async () => {
    expect((await send({ text: 'Where are we' })).users).toEqual(['Where are we']);
    const long = `Fixing:\n${'x'.repeat(500)}`;
    const { users } = await send({ text: 'req', shown: long });
    expect(users[0]).toHaveLength(200);
    expect(users[0]).not.toContain('\n');
    expect((await send({ text: 'req', shown: 5 })).users).toEqual(['req']);
  });

  it('refuses a pasted password: nothing is shown, stored or sent to the agent', async () => {
    const { res, spawned, users } = await send({ text: 'my app pass' + 'word: abc123xyz789' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Type it under Environment variables');
    expect(users).toEqual([]);
    expect(spawned.calls).toHaveLength(0);
    expect(JSON.stringify(env.hub.read('loan'))).not.toContain('abc123xyz789');
  });

  it('lets ordinary talk about passwords through', async () => {
    const { res, users } = await send({ text: 'the password policy requires 12 characters' });
    expect(res.status).toBe(202);
    expect(users).toEqual(['the password policy requires 12 characters']);
  });
});
