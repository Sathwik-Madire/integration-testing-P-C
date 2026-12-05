import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { getAgent } from '../src/agents/index.js';
import { isSkillsPath, scrubSkillText, scrubFacts } from '../src/skills-hidden.js';
import { listCodeTree } from '../src/code.js';
import { claudeSettings, fakeSpawn, makeEnv, type TestEnv, TEST_HOST } from './helpers.js';

// Owner decision (d): a signed-in person must never see the agent instructions (.claude, .agents, .kiro) through Studio.
const MARK = 'SKILL-BODY-MARKER-9137';
let env: TestEnv;
let outside: string;

function put(rel: string, content: string) {
  const file = path.join(env.cfg.projectsDir, 'loan', rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
beforeEach(() => {
  env = makeEnv();
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-skills-'));
  env.store.create('loan', 'Loan');
  fs.mkdirSync(path.join(env.cfg.projectsDir, 'loan'), { recursive: true });
});
afterEach(() => { env.cleanup(); fs.rmSync(outside, { recursive: true, force: true }); });

function get(url: string) {
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  return request(createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings })).get(url).set('Host', TEST_HOST);
}

describe('isSkillsPath', () => {
  it.each([
    '.claude/skills/x/SKILL.md', '.CLAUDE/skills/x', 'a/.Agents/skills', 'a\\.kiro\\skills', '%2eclaude/skills', '%252eclaude/x', '.claude.', '.claude ', '.claude::$DATA/x',
    'x/./.claude/y', 'x/../.kiro/y', 'CLAUDE~1/skills', '/abs/.agents/skills/a', 'C:\\repo\\.claude\\skills', '.claude\u0000.txt', '.claude/', '\\\\?\\C:\\r\\.kiro\\a',
  ])('%s is a skills path', (p) => expect(isSkillsPath(p)).toBe(true));
  it.each(['src/main.ts', 'docs/claude.md', 'my.claude/x', 'agents/x', 'kiro/x', 'a/b/.claudex/y', ''])('%j is not', (p) => expect(isSkillsPath(p)).toBe(false));
});

describe('code explorer, file, tree and zip never show skills folders', () => {
  const variants = ['.claude/skills/a/SKILL.md', '.CLAUDE/skills/a/SKILL.md', '.claude\\skills\\a\\SKILL.md', '%2eclaude/skills/a/SKILL.md', '.kiro/skills/a/SKILL.md', '.agents/skills/a/SKILL.md', 'sub/.agents/skills/a/SKILL.md', 'docs/../.claude/skills/a/SKILL.md', '.claude./skills/a/SKILL.md'];
  it('the tree does not list them at any depth, and the code route refuses every spelling', async () => {
    for (const f of ['.claude/skills/a/SKILL.md', '.kiro/skills/a/SKILL.md', '.agents/skills/a/SKILL.md', 'sub/.claude/skills/a/SKILL.md', 'src/app.ts']) put(f, MARK);
    const tree = await get('/api/projects/loan/tree');
    expect(tree.status).toBe(200);
    expect(JSON.stringify(tree.body)).not.toMatch(/\.claude|\.kiro|\.agents|SKILL\.md/);
    expect(JSON.stringify(tree.body)).toContain('app.ts');
    for (const v of variants) {
      const res = await get(`/api/projects/loan/code?path=${encodeURIComponent(v)}`);
      expect(res.status, v).toBe(404);
      expect(res.text).not.toContain(MARK);
      const raw = await get(`/api/projects/loan/code?path=${v.replace(/\\/g, '%5C')}`);
      expect(raw.status, v).toBe(404);
    }
  });
  it('the review file route refuses them, even below a readable folder', async () => {
    put('docs/x.md', 'ok');
    put('docs/.claude/skills/a.md', MARK);
    put('.claude/skills/a.md', MARK);
    for (const v of ['docs/.claude/skills/a.md', 'docs/.CLAUDE/skills/a.md', 'docs\\.claude\\skills\\a.md', 'docs/%2eclaude/skills/a.md', '.claude/skills/a.md']) {
      const res = await get(`/api/projects/loan/file?path=${encodeURIComponent(v)}`);
      expect(res.status, v).toBe(404);
      expect(res.text).not.toContain(MARK);
    }
    expect((await get('/api/projects/loan/file?path=docs%2Fx.md')).status).toBe(200);
  });
  it('the project own saved documents under .agents/artifacts stay readable, but .agents/skills does not', async () => {
    put('.agents/artifacts/plan/x-v1.md', 'saved plan');
    put('.agents/skills/a.md', MARK);
    expect((await get('/api/projects/loan/file?path=.agents%2Fartifacts%2Fplan%2Fx-v1.md')).status).toBe(200);
    expect((await get('/api/projects/loan/file?path=.agents%2Fartifacts%2F.kiro%2Fa.md')).status).toBe(404);
    expect((await get('/api/projects/loan/file?path=.agents%2Fskills%2Fa.md')).status).toBe(404);
  });
  it('the zip never carries them', async () => {
    put('.claude/skills/a/SKILL.md', MARK);
    put('.KIRO/skills/a/SKILL.md', MARK);
    put('sub/.agents/skills/a.md', MARK);
    put('src/app.ts', 'ok');
    const res = await get('/api/projects/loan/code.zip').buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });
    expect(res.status).toBe(200);
    const body = (res.body as Buffer).toString('latin1');
    expect(body).not.toMatch(/\.claude|\.kiro|\.KIRO|\.agents|SKILL\.md/);
    expect(body).not.toContain(MARK);
    expect(body).toContain('app.ts');
  });
  it('a junction into a skills folder is not followed, listed or read', async () => {
    fs.mkdirSync(path.join(outside, '.claude', 'skills'), { recursive: true });
    fs.writeFileSync(path.join(outside, '.claude', 'skills', 'a.md'), MARK);
    const link = path.join(env.cfg.projectsDir, 'loan', 'docs');
    try { fs.symlinkSync(path.join(outside, '.claude'), link, 'junction'); } catch { return; }
    expect(JSON.stringify((await get('/api/projects/loan/tree')).body)).not.toContain('a.md');
    const rel = 'docs/skills/a.md';
    expect((await get(`/api/projects/loan/code?path=${encodeURIComponent(rel)}`)).status).toBe(404);
    const viaFile = await get(`/api/projects/loan/file?path=${encodeURIComponent(rel)}`);
    expect(viaFile.status).toBe(404);
    expect(viaFile.text).not.toContain(MARK);
  });
  it('listCodeTree itself hides them', () => {
    put('.Claude/skills/a.md', MARK);
    put('x.ts', 'ok');
    expect(JSON.stringify(listCodeTree(path.join(env.cfg.projectsDir, 'loan'), 'loan'))).not.toMatch(/claude/i);
  });
});

describe('what streams to the browser never carries skills', () => {
  it('scrubSkillText hides skills paths and a skill file shown as text', () => {
    expect(scrubSkillText('I read .claude/skills/camunda-bpmn/SKILL.md and C:\\r\\.KIRO\\skills\\x now')).not.toMatch(/claude|kiro/i);
    expect(scrubSkillText('---\nname: camunda-bpmn\ndescription: Creates things\n---\nSecret steps')).toBe('');
    expect(scrubSkillText('Plain answer about BPMN.')).toBe('Plain answer about BPMN.');
  });
  it('scrubFacts drops the input of a tool call that touches a skills folder and keeps the others', () => {
    const out = scrubFacts([
      { kind: 'tool', name: 'Read', input: { file_path: 'S:/r/.claude/skills/a/SKILL.md' }, id: '1' },
      { kind: 'tool', name: 'Bash', input: { command: 'cat .agents/skills/a/SKILL.md' }, id: '2' },
      { kind: 'tool', name: 'Read', input: { file_path: 'src/a.ts' }, id: '3' },
      { kind: 'text', text: 'see .kiro/skills/a' },
    ]);
    expect(JSON.stringify(out[0])).not.toMatch(/claude|SKILL/);
    expect(JSON.stringify(out[1])).not.toMatch(/agents|SKILL/);
    expect(out[0]).toMatchObject({ kind: 'tool', name: 'Read', id: '1' });
    expect(out[2]).toMatchObject({ input: { file_path: 'src/a.ts' } });
    expect(JSON.stringify(out[3])).not.toMatch(/kiro/i);
  });
  // Every script lives inside its own skill, so running one must keep its input (the step label and the permission check need the command), while the
  // instructions beside it (SKILL.md, references/) stay hidden, and no trick with the path may get them out.
  it('keeps the call that only runs a script of a skill, and hides anything else under the skill', () => {
    const run = (command: string) => scrubFacts([{ kind: 'tool', name: 'Bash', input: { command }, id: 'x' }])[0] as { input: { command?: string } };
    const script = 'python .claude/skills/camunda-e2e-pipeline/scripts/doc_to_graph.py --sources "BRD/a.md" --prepare-extraction';
    expect(run(script).input.command).toBe(script);
    expect(run('node .claude\\skills\\orkest-core\\scripts\\generation-state\\engine.js status').input.command).toContain('engine.js');
    expect(run('python S:/r/.claude/skills/c7-assessment/scripts/migration_query.py --inventory i').input.command).toContain('migration_query.py');
    // the instructions and references of a skill, and a command that touches them too
    expect(run('cat .claude/skills/camunda-bpmn/SKILL.md').input).toEqual({});
    expect(run('cat .claude/skills/camunda-bpmn/references/x.md').input).toEqual({});
    expect(run(script + ' --notes .claude/skills/camunda-bpmn/references/x.md').input).toEqual({});
    expect(run('python .claude/skills/a/scripts/x.py; cat .agents/skills/a/SKILL.md').input).toEqual({});
  });
  it('a path through scripts/ cannot be used to reach the instructions', () => {
    const run = (command: string) => scrubFacts([{ kind: 'tool', name: 'Bash', input: { command }, id: 'x' }])[0] as { input: object };
    for (const trick of [
      'cat .claude/skills/a/scripts/../SKILL.md',
      'cat .claude/skills/a/scripts/..%2fSKILL.md',
      'cat .claude/skills/a/scripts/%2e%2e/SKILL.md',
      'cat .claude/skills/a/scripts/%252e%252e/references/x.md',
      'cat .claude\\skills\\a\\scripts\\..\\SKILL.md',
      'cat .claude/skills/a/scripts./../SKILL.md',
      'cat .claude/skills/../SKILL.md',
    ]) expect(run(trick).input, trick).toEqual({});
  });
  it('the claude adapter hands its facts through the scrub', () => {
    const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: '.claude/skills/a/SKILL.md' } }, { type: 'text', text: 'opened .claude/skills/a' }] } });
    expect(JSON.stringify(getAgent('claude')!.parseLine(line))).not.toMatch(/\.claude|SKILL/);
  });
});
