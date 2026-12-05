import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { EventHub } from '../src/hub.js';
import { ProjectStore } from '../src/projects.js';
import { REPO_ROOT, TEST_PORTS, makeEnv, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const message = (text: string) => ({ type: 'message' as const, id: text, role: 'user' as const, text, at: '2026-01-01T00:00:00Z' });

describe('EventHub', () => {
  it('numbers events in order and replays from any point', () => {
    env = makeEnv();
    env.store.create('demo', 'Demo');
    const seqs = ['a', 'b', 'c'].map((t) => env.hub.append('demo', message(t)).seq);
    expect(seqs).toEqual([1, 2, 3]);
    expect(env.hub.read('demo', 1).map((i) => (i.event as { text: string }).text)).toEqual(['b', 'c']);
  });

  it('keeps numbering after a restart, because the log is the record', () => {
    env = makeEnv();
    env.store.create('demo', 'Demo');
    env.hub.append('demo', message('a'));
    env.hub.append('demo', message('b'));
    const restarted = new EventHub(new ProjectStore(env.cfg));
    expect(restarted.append('demo', message('c')).seq).toBe(3);
  });

  it('ignores a torn final line instead of failing', () => {
    env = makeEnv();
    env.store.create('demo', 'Demo');
    env.hub.append('demo', message('a'));
    fs.appendFileSync(path.join(env.store.brdPath('demo'), '.studio-chat.jsonl'), '{"seq":2,"event":');
    expect(env.hub.read('demo')).toHaveLength(1);
  });

  it('delivers live events to subscribers until they leave', () => {
    env = makeEnv();
    env.store.create('demo', 'Demo');
    const seen: number[] = [];
    const leave = env.hub.subscribe('demo', (i) => seen.push(i.seq));
    env.hub.append('demo', message('a'));
    leave();
    env.hub.append('demo', message('b'));
    expect(seen).toEqual([1]);
  });

  it('keeps projects separate', () => {
    env = makeEnv();
    env.store.create('one', 'One');
    env.store.create('two', 'Two');
    env.hub.append('one', message('a'));
    expect(env.hub.read('two')).toEqual([]);
  });
});

describe('ProjectStore', () => {
  it('refuses slugs that could escape the folder', () => {
    env = makeEnv();
    for (const bad of ['../x', 'a/b', 'A', '', '-x', 'x'.repeat(49)]) expect(() => env.store.brdPath(bad)).toThrow(/Unknown project/);
  });

  it('refuses to create the same project twice', () => {
    env = makeEnv();
    env.store.create('demo', 'Demo');
    expect(() => env.store.create('demo', 'Demo')).toThrow(/already exists/);
  });

  it('lists newest first and ignores folders that are not projects', () => {
    env = makeEnv();
    env.store.create('old', 'Old');
    env.store.update('old', { createdAt: '2020-01-01T00:00:00Z' });
    env.store.create('new', 'New');
    fs.mkdirSync(path.join(env.cfg.brdDir, 'loose-notes'));
    expect(env.store.list().map((p) => p.slug)).toEqual(['new', 'old']);
  });

  it('does not list its own bookkeeping as an uploaded file', () => {
    env = makeEnv();
    env.store.create('demo', 'Demo');
    fs.writeFileSync(path.join(env.store.brdPath('demo'), 'brd.md'), 'x');
    expect(env.store.files('demo')).toEqual([{ name: 'brd.md', size: 1 }]);
  });
});

describe('loadConfig', () => {
  it('has safe defaults and only binds to this computer', () => {
    const cfg = loadConfig({});
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.port).toBe(TEST_PORTS.studio);
    expect(cfg.repoRoot).toBe(REPO_ROOT);
    expect(path.basename(cfg.brdDir)).toBe('BRD');
  });

  it('puts generated projects where the Python tools write them: both read configuration/paths.json', () => {
    const shared = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'configuration', 'paths.json'), 'utf-8')) as Record<string, string>;
    const cfg = loadConfig({});
    expect(cfg.projectsDir).toBe(path.join(REPO_ROOT, shared.projectsDir));
    expect(cfg.brdDir).toBe(path.join(REPO_ROOT, shared.brdDir));
    expect(cfg.backupsDir).toBe(path.join(REPO_ROOT, shared.backupsDir));
    const python = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'skills', 'orkest-core', 'scripts', 'graph_common.py'), 'utf-8');
    expect(python).toContain('configuration');
    expect(python).not.toMatch(/PROJECTS_DIR = Path\("/);
  });

  it('takes the data folders from the shared file of the repository it was pointed at, and lets the environment win', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-paths-'));
    try {
      fs.mkdirSync(path.join(root, 'configuration'));
      fs.writeFileSync(path.join(root, 'configuration', 'paths.json'), JSON.stringify({ brdDir: 'in', projectsDir: 'out/apps', backupsDir: 'old' }));
      expect(loadConfig({ STUDIO_REPO_ROOT: root })).toMatchObject({ brdDir: path.join(root, 'in'), projectsDir: path.join(root, 'out', 'apps'), backupsDir: path.join(root, 'old') });
      expect(loadConfig({ STUDIO_REPO_ROOT: root, PROJECTS_DIR: path.join(root, 'mine') }).projectsDir).toBe(path.join(root, 'mine'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('falls back to the plain folder names when the shared file is missing or unreadable', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-paths-'));
    try {
      expect(loadConfig({ STUDIO_REPO_ROOT: root }).projectsDir).toBe(path.join(root, 'projects'));
      fs.mkdirSync(path.join(root, 'configuration'));
      fs.writeFileSync(path.join(root, 'configuration', 'paths.json'), '{ nope');
      expect(loadConfig({ STUDIO_REPO_ROOT: root }).projectsDir).toBe(path.join(root, 'projects'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps no agent executable in the environment, and waits two minutes for output by default', () => {
    expect(loadConfig({ CLAUDE_BIN: 'x' })).not.toHaveProperty('claudeBin');
    expect(loadConfig({}).agentIdleMs).toBe(120_000);
    expect(loadConfig({ STUDIO_AGENT_IDLE_SECONDS: '30' }).agentIdleMs).toBe(30_000);
    expect(() => loadConfig({ STUDIO_AGENT_IDLE_SECONDS: '0' })).toThrow(/STUDIO_AGENT_IDLE_SECONDS/);
  });

  it('caps a run by wall-clock time and by turns, with documented defaults that the environment can change', () => {
    expect(loadConfig({})).toMatchObject({ agentMaxRunMs: 120 * 60_000, agentMaxTurns: 1000 });
    expect(loadConfig({ STUDIO_MAX_RUN_MINUTES: '30', STUDIO_MAX_TURNS: '50' })).toMatchObject({ agentMaxRunMs: 30 * 60_000, agentMaxTurns: 50 });
    expect(() => loadConfig({ STUDIO_MAX_RUN_MINUTES: '0' })).toThrow(/STUDIO_MAX_RUN_MINUTES/);
    expect(() => loadConfig({ STUDIO_MAX_TURNS: 'many' })).toThrow(/STUDIO_MAX_TURNS/);
  });

  it('reads overrides and rejects nonsense', () => {
    expect(loadConfig({ STUDIO_PORT: '5000', STUDIO_MAX_FILE_MB: '2' })).toMatchObject({ port: 5000, maxFileBytes: 2 * 1024 * 1024 });
    expect(() => loadConfig({ STUDIO_PORT: 'abc' })).toThrow(/STUDIO_PORT/);
    expect(() => loadConfig({ STUDIO_MAX_FILES: '0' })).toThrow(/STUDIO_MAX_FILES/);
  });
});
