import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { agentIds, getAgent } from '../src/agents/index.js';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { skillsStatus } from '../src/skills.js';
import { EMPTY_SETTINGS } from '../src/settings.js';
import { fakeSpawn, makeEnv, type TestEnv, TEST_HOST } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const HOST = TEST_HOST;

/** A repository with `count` skills in `.claude/skills` and the same skills copied into each listed folder. */
function repoWith(count: number, copies: Record<string, number>) {
  env = makeEnv();
  const put = (dir: string, n: number) => {
    for (let i = 0; i < n; i++) {
      fs.mkdirSync(path.join(env.root, dir, `skill-${i}`), { recursive: true });
      fs.writeFileSync(path.join(env.root, dir, `skill-${i}`, 'SKILL.md'), `skill ${i}\n`);
    }
  };
  put('.claude/skills', count);
  for (const [dir, n] of Object.entries(copies)) put(dir, n);
  return env.root;
}

describe('which skills folder each agent uses', () => {
  const expected: Record<string, string> = {
    claude: '.claude/skills', codex: '.agents/skills', kiro: '.kiro/skills', cursor: '.agents/skills', devin: '.agents/skills', antigravity: '.agents/skills', opencode: '.agents/skills', custom: '.agents/skills',
  };

  it('names the folder every registered agent reads', () => {
    expect(agentIds.sort()).toEqual(Object.keys(expected).sort());
    for (const id of agentIds) expect(getAgent(id)!.skillsDir, id).toBe(expected[id]);
  });

  it('shares .agents/skills only between the agents whose docs say they read it', () => {
    const sharing = agentIds.filter((id) => getAgent(id)!.skillsDir === '.agents/skills').sort();
    // OpenCode (and the Custom model agent, which runs OpenCode) discovers the shared folder too; no `.opencode/skills` copy is generated.
    expect(sharing).toEqual(['antigravity', 'codex', 'cursor', 'custom', 'devin', 'opencode']);
    const others = agentIds.filter((id) => !sharing.includes(id)).map((id) => getAgent(id)!.skillsDir);
    expect(new Set(others).size).toBe(others.length);
  });
});

describe('skillsStatus', () => {
  it('is ready when the agent folder holds every skill of the source', () => {
    const root = repoWith(3, { '.agents/skills': 3 });
    expect(skillsStatus(root, getAgent('codex')!)).toEqual({ dir: '.agents/skills', count: 3, expected: 3, state: 'ready' });
  });

  it('counts only folders that hold a SKILL.md', () => {
    const root = repoWith(2, { '.kiro/skills': 2 });
    fs.mkdirSync(path.join(root, '.kiro/skills/not-a-skill'), { recursive: true });
    fs.writeFileSync(path.join(root, '.kiro/skills/loose.txt'), 'x');
    expect(skillsStatus(root, getAgent('kiro')!)).toMatchObject({ count: 2, state: 'ready' });
  });

  it('says missing when the folder does not exist', () => {
    const root = repoWith(3, {});
    expect(skillsStatus(root, getAgent('cursor')!)).toEqual({ dir: '.agents/skills', count: 0, expected: 3, state: 'missing' });
  });

  it('says short when the folder has fewer skills than the source', () => {
    const root = repoWith(3, { '.agents/skills': 1 });
    expect(skillsStatus(root, getAgent('devin')!)).toEqual({ dir: '.agents/skills', count: 1, expected: 3, state: 'short' });
  });

  it('is ready for Claude Code, whose folder is the source', () => {
    const root = repoWith(3, {});
    expect(skillsStatus(root, getAgent('claude')!)).toMatchObject({ dir: '.claude/skills', count: 3, state: 'ready' });
  });

  it('never creates or writes anything', () => {
    const root = repoWith(3, {});
    const before = fs.readdirSync(root).sort();
    skillsStatus(root, getAgent('antigravity')!);
    expect(fs.readdirSync(root).sort()).toEqual(before);
    expect(fs.existsSync(path.join(root, '.agents'))).toBe(false);
  });
});

describe('GET /api/settings/skills', () => {
  function build() {
    env = makeEnv();
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, () => ({ ...EMPTY_SETTINGS }));
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: () => ({ ...EMPTY_SETTINGS }), writeSettings: (s) => s });
    return request(app);
  }

  it('answers the folder, the count and the state for the agent asked about', async () => {
    const api = build();
    for (const n of [0, 1, 2]) {
      fs.mkdirSync(path.join(env.root, '.claude/skills', `s${n}`), { recursive: true });
      fs.writeFileSync(path.join(env.root, '.claude/skills', `s${n}`, 'SKILL.md'), 'x');
    }
    const missing = await api.get('/api/settings/skills?agent=codex').set('Host', HOST);
    expect(missing.status).toBe(200);
    expect(missing.body).toEqual({ dir: '.agents/skills', count: 0, expected: 3, state: 'missing' });
    fs.mkdirSync(path.join(env.root, '.agents/skills/s0'), { recursive: true });
    fs.writeFileSync(path.join(env.root, '.agents/skills/s0/SKILL.md'), 'x');
    expect((await api.get('/api/settings/skills?agent=codex').set('Host', HOST)).body.state).toBe('short');
    expect((await api.get('/api/settings/skills?agent=claude').set('Host', HOST)).body.state).toBe('ready');
  });

  it('refuses an agent that is not registered, and a missing one', async () => {
    const api = build();
    expect((await api.get('/api/settings/skills?agent=emacs').set('Host', HOST)).status).toBe(400);
    expect((await api.get('/api/settings/skills').set('Host', HOST)).status).toBe(400);
  });
});
