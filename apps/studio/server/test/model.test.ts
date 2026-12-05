import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../src/agents/claude/index.js';
import type { AgentAdapter, AgentRunContext } from '../src/agents/types.js';
import { createApp } from '../src/app.js';
import { HttpError } from '../src/errors.js';
import { Runner } from '../src/runner.js';
import { parseSettingsInput } from '../src/settings-input.js';
import { EMPTY_SETTINGS, normalizeSettings } from '../src/settings.js';
import { claudeSettings, fakeSpawn, makeEnv, settle, type TestEnv, TEST_HOST } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const ctx: AgentRunContext = { prompt: 'hi', sessionId: null, extraDirs: [], style: 's', allowedTools: ['Read'], model: null };

describe('the model setting', () => {
  it.each(['claude-sonnet-5-5', 'gpt-5.1', 'anthropic/claude_x:1', 'a'.repeat(80)])('accepts %s', (model) => {
    expect(parseSettingsInput({ model }).model).toBe(model);
  });

  it.each(['has space', 'semi;colon', 'quote"d', '$(x)', '--flag value', 'back\\slash', 'a'.repeat(81), 42])('refuses %j with a plain 400', (model) => {
    expect(() => parseSettingsInput({ model })).toThrow(HttpError);
    try {
      parseSettingsInput({ model });
    } catch (e) {
      expect((e as HttpError).status).toBe(400);
      expect(String((e as HttpError).message)).not.toContain('semi');
    }
  });

  it.each([undefined, null, '', '   '])('treats %j as the agent CLI default', (model) => {
    expect(parseSettingsInput({ model }).model ?? null).toBeNull();
  });

  it('is never required and keeps only a clean string when saved', () => {
    expect(normalizeSettings({ agentId: 'claude', model: ' claude-sonnet-5-5 ' }).model).toBe('claude-sonnet-5-5');
    expect(normalizeSettings({ model: 7 }).model ?? null).toBeNull();
    expect(normalizeSettings({}).model ?? null).toBeNull();
  });

  it('passes --model to Claude Code only when set', () => {
    expect(claudeAdapter.buildArgs(ctx)).not.toContain('--model');
    expect(claudeAdapter.buildArgs({ ...ctx, model: undefined })).not.toContain('--model');
    const args = claudeAdapter.buildArgs({ ...ctx, model: 'claude-sonnet-5-5' });
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'claude-sonnet-5-5']);
  });
});

describe('the model that did the work', () => {
  it('reads an old project record as having no known model', () => {
    env = makeEnv();
    env.store.create('loan', 'Loan');
    const file = path.join(env.store.brdPath('loan'), '.studio.json');
    const old = JSON.parse(fs.readFileSync(file, 'utf-8'));
    delete old.model;
    fs.writeFileSync(file, JSON.stringify(old));
    expect(env.store.get('loan').model).toBeNull();
  });

  const fake = (): AgentAdapter => ({
    id: 'claude', label: 'Claude Code', verified: true, supportsResume: true, slashCommands: true, endsWithResultEvent: false, skillsDir: '.fake/skills', supportsWsl: true,
    binaries: [], probeArgs: [], findHelp: { windows: [], macos: [], linux: [] },
    buildArgs: (c) => ['--model', String(c.model)],
    parseLine: (line) => [{ kind: 'model', id: line }],
  });

  it('stores the model fact on the project, passes the setting to the run, and the detail names agent and model', async () => {
    env = makeEnv();
    env.store.create('loan', 'Loan');
    const spawned = fakeSpawn([{ lines: ['claude-sonnet-5-5'] }]);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => claudeSettings({ model: 'chosen-model' }), () => fake());
    runner.send('loan', { text: 'go', engine: 'auto' });
    await settle();
    expect(spawned.calls[0].args).toEqual(['--model', 'chosen-model']);
    expect(env.store.get('loan').model).toBe('claude-sonnet-5-5');
    env.store.update('loan', { agentId: 'claude' });
    expect(env.hub.read('loan').filter((i) => i.event.type === 'message').length).toBe(0);

    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => EMPTY_SETTINGS });
    const res = await request(app).get('/api/projects/loan').set('Host', TEST_HOST);
    expect(res.body.model).toEqual({ agent: 'Claude Code', id: 'claude-sonnet-5-5' });
  });

  it('says nothing about a model while none is known', async () => {
    env = makeEnv();
    env.store.create('loan', 'Loan');
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => EMPTY_SETTINGS });
    const res = await request(app).get('/api/projects/loan').set('Host', TEST_HOST);
    expect(res.body.model).toBeNull();
  });
});

