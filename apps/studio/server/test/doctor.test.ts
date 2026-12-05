import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StudioConfig } from '../src/config.js';
import { defaultRunTool, formatDoctorText, runDoctor, type DoctorDeps, type ToolRun } from '../src/doctor.js';
import { EMPTY_SETTINGS } from '../src/settings.js';
import { claudeSettings } from './helpers.js';

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-doctor-'));
  dirs.push(d);
  return d;
};

function repo(): string {
  const root = tmp();
  fs.mkdirSync(path.join(root, '.claude', 'skills', 'orkest-core', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(root, 'apps', 'studio'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps', 'studio', 'package.json'), JSON.stringify({ engines: { node: '>=22.18' } }));
  return root;
}

const cfgFor = (root: string): StudioConfig => ({
  repoRoot: root, brdDir: path.join(root, 'BRD'), projectsDir: path.join(root, 'projects'), backupsDir: path.join(root, 'backups'),
  host: '127.0.0.1', port: 4100, webPort: 4101, pegaServicePort: 4102, maxFileBytes: 1, maxFiles: 1, maxLibraryFiles: 1, webDist: '', agentIdleMs: 1, agentMaxRunMs: 1, agentMaxTurns: 1,
});

/** Tools that all exist and work, unless the test says otherwise. */
const tools = (over: Record<string, ToolRun> = {}) => async (name: string): Promise<ToolRun> =>
  over[name] ?? { found: true, ok: true, output: name === 'java' ? 'openjdk version "21.0.1"' : name === 'git' ? 'git version 2.46.0' : 'Apache Maven 3.9.9' };

function deps(root: string, over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    cfg: cfgFor(root),
    settings: claudeSettings(),
    env: {},
    platform: 'linux',
    nodeVersion: '22.18.0',
    settingsEnv: { STUDIO_SETTINGS_FILE: path.join(tmp(), 'settings.json') },
    runTool: tools(),
    python: () => ({ found: { file: 'python3', args: [], version: '3.13.5', label: 'the .venv folder' } }),
    pythonPackages: async () => true,
    portFree: async () => true,
    studioAnswers: async () => false,
    installs: () => [],
    probe: async () => ({ ok: true, version: '2.1.302' }),
    ...over,
  };
}
const byId = (report: Awaited<ReturnType<typeof runDoctor>>, id: string) => report.checks.find((c) => c.id === id)!;

describe('runDoctor on a healthy computer', () => {
  it('is ready, with every row ok or only informative', async () => {
    const root = repo();
    fs.mkdirSync(path.join(root, '.venv'));
    const report = await runDoctor(deps(root));
    expect(report.verdict).toBe('ready');
    expect(report.headline).toMatch(/ready/i);
    expect(report.checks.map((c) => c.id)).toEqual(expect.arrayContaining(['node', 'python', 'packages', 'git', 'port', 'folders', 'settings', 'agent', 'repo']));
    for (const c of report.checks) expect(['ok', 'info']).toContain(c.status);
  });
});

describe('Node', () => {
  it('fails below the version in package.json and says how to fix it', async () => {
    const root = repo();
    const report = await runDoctor(deps(root, { nodeVersion: '20.11.1' }));
    const node = byId(report, 'node');
    expect(node.status).toBe('fail');
    expect(node.detail).toContain('20.11.1');
    expect(node.fix).toMatch(/22\.18/);
    expect(report.verdict).toBe('blocked');
  });
  it('accepts a newer major', async () => {
    expect(byId(await runDoctor(deps(repo(), { nodeVersion: '24.13.0' })), 'node').status).toBe('ok');
  });
});

describe('Python', () => {
  it('fails with the plain install text when none is found and lists what was tried', async () => {
    const report = await runDoctor(deps(repo(), { python: () => ({ found: null, tried: ['python3', 'python'] }) }));
    const py = byId(report, 'python');
    expect(py.status).toBe('fail');
    expect(py.fix).toMatch(/Python 3 was not found/);
    expect(py.detail).toMatch(/python3, python/);
    expect(byId(report, 'packages').status).toBe('info');
  });
  it('fails when the packages the tools import are missing, and points at npm run setup', async () => {
    const report = await runDoctor(deps(repo(), { pythonPackages: async () => false }));
    expect(byId(report, 'packages').status).toBe('fail');
    expect(byId(report, 'packages').fix).toMatch(/npm run setup/);
  });
  it('warns when there is no .venv folder', async () => {
    const check = byId(await runDoctor(deps(repo())), 'venv');
    expect(check.status).toBe('warn');
    expect(check.fix).toMatch(/npm run setup/);
  });
});

describe('git', () => {
  it('warns about a missing git, with the fix', async () => {
    const report = await runDoctor(deps(repo(), { runTool: tools({ git: { found: false, ok: false, output: '' } }) }));
    expect(byId(report, 'git').status).toBe('warn');
    expect(byId(report, 'git').fix).toMatch(/git-scm\.com/);
  });
});

describe('port', () => {
  it('fails when the port is taken, naming the setting to change', async () => {
    const check = byId(await runDoctor(deps(repo(), { portFree: async () => false })), 'port');
    expect(check.status).toBe('fail');
    expect(check.fix).toMatch(/STUDIO_PORT/);
  });
  it('is fine when a Studio that was started earlier answers on it (npm run doctor while Studio runs)', async () => {
    const check = byId(await runDoctor(deps(repo(), { portFree: async () => false, studioAnswers: async () => true })), 'port');
    expect(check.status).toBe('ok');
    expect(check.detail).toMatch(/already running/);
  });
  it('is fine when Studio itself is running on it', async () => {
    const check = byId(await runDoctor(deps(repo(), { running: true, portFree: async () => false })), 'port');
    expect(check.status).toBe('ok');
    expect(check.detail).toMatch(/running/);
  });
});

describe('folders', () => {
  it('fails when a folder cannot be written, naming the folder by its role and not its path', async () => {
    const root = repo();
    const report = await runDoctor(deps(root, { writable: (dir) => !dir.endsWith('projects') }));
    const check = byId(report, 'folders');
    expect(check.status).toBe('fail');
    expect(check.detail).toMatch(/projects/);
  });
  it('is fine for folders that do not exist yet but can be created', async () => {
    expect(byId(await runDoctor(deps(repo())), 'folders').status).toBe('ok');
  });
});

describe('Settings file', () => {
  it('warns about an unreadable file and says a copy was kept', async () => {
    const dir = tmp();
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, '{ broken');
    const check = byId(await runDoctor(deps(repo(), { settingsEnv: { STUDIO_SETTINGS_FILE: file } })), 'settings');
    expect(check.status).toBe('warn');
    expect(check.detail).toMatch(/could not be read/);
    expect(check.detail).toMatch(/\.bak/);
  });
  it('says plainly that a newer Studio saved the file', async () => {
    const dir = tmp();
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 99 }));
    const check = byId(await runDoctor(deps(repo(), { settingsEnv: { STUDIO_SETTINGS_FILE: file } })), 'settings');
    expect(check.status).toBe('info');
    expect(check.detail).toMatch(/newer/);
  });
});

describe('coding agent', () => {
  it('warns when none is chosen', async () => {
    const check = byId(await runDoctor(deps(repo(), { settings: EMPTY_SETTINGS })), 'agent');
    expect(check.status).toBe('warn');
    expect(check.fix).toMatch(/Detect/);
  });
  it('fails with the reason when the chosen program does not work', async () => {
    const check = byId(await runDoctor(deps(repo(), { probe: async () => ({ ok: false, reason: 'That file was not found.' }) })), 'agent');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('That file was not found.');
  });
  it('shows the version, and warns when it is older than the documented minimum', async () => {
    const ok = byId(await runDoctor(deps(repo())), 'agent');
    expect(ok.status).toBe('ok');
    expect(ok.detail).toContain('2.1.302');
    const old = byId(await runDoctor(deps(repo(), { probe: async () => ({ ok: true, version: '1.0.0', warning: 'Claude Code 1.0.0 is older than 2.0.0.' }) })), 'agent');
    expect(old.status).toBe('warn');
    expect(old.detail).toMatch(/older than/);
  });
  it('mentions when the version changed since it was saved', async () => {
    const check = byId(await runDoctor(deps(repo(), { settings: claudeSettings({ cliVersion: '2.0.5' }) })), 'agent');
    expect(check.detail).toMatch(/2\.0\.5/);
  });
});

describe('repository', () => {
  it('fails when the repository folders are not where Studio looks', async () => {
    const empty = tmp();
    const check = byId(await runDoctor(deps(empty)), 'repo');
    expect(check.status).toBe('fail');
    expect(check.fix).toMatch(/STUDIO_REPO_ROOT/);
  });
});

describe('plain words', () => {
  it('uses none of the internal jargon in any row', async () => {
    const missing = { found: false, ok: false, output: '' };
    const report = await runDoctor(deps(repo(), { nodeVersion: '18.0.0', python: () => ({ found: null, tried: ['python'] }), runTool: tools({ git: missing }), portFree: async () => false, probe: async () => ({ ok: false, reason: 'x' }) }));
    const all = report.checks.map((c) => `${c.label} ${c.detail} ${c.fix ?? ''}`).join('\n');
    expect(all).not.toMatch(/stack|exception|errno|EADDRINUSE|ENOENT|spawn|stdout|undefined|null/i);
  });
  it('the text form lists a mark, the label and the detail for each row, then the fix', async () => {
    const report = await runDoctor(deps(repo(), { nodeVersion: '18.0.0' }));
    const text = formatDoctorText(report);
    expect(text).toMatch(/\[FAIL\] Node/);
    expect(text).toMatch(/Fix: /);
    expect(text.split('\n')[0]).toBe(report.headline);
  });
});

describe('defaultRunTool', () => {
  it('reports a tool that is not on the path as not found, without throwing', async () => {
    const result = await defaultRunTool('definitely-not-a-real-tool-xyz', ['--version'], { env: { PATH: tmp() }, platform: process.platform });
    expect(result).toEqual({ found: false, ok: false, output: '' });
  });
  it('runs a tool that exists and captures a version line', async () => {
    const result = await defaultRunTool(process.execPath, ['--version'], { env: process.env, platform: process.platform });
    expect(result.found).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.output).toContain(process.version.replace(/^v/, ''));
  });
});
