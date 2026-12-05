import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import type { StudioConfig } from '../src/config.js';
import { formatDoctorText, runDoctor, type DoctorDeps, type ToolRun } from '../src/doctor.js';
import { claudeSettings } from './helpers.js';

const require = createRequire(import.meta.url);
const registry = require('../../../../.claude/skills/orkest-core/scripts/generation-state/engine.js') as { ENGINES: Record<string, unknown> };

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
  delete registry.ENGINES.fake;
});
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-doctor-req-'));
  dirs.push(d);
  return d;
};
function repo(withProgram?: string): string {
  const root = tmp();
  fs.mkdirSync(path.join(root, '.claude', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(root, 'apps', 'studio'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps', 'studio', 'package.json'), JSON.stringify({ engines: { node: '>=22.18' } }));
  if (withProgram) {
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', withProgram), '');
  }
  return root;
}
const cfgFor = (root: string): StudioConfig => ({
  repoRoot: root, brdDir: path.join(root, 'BRD'), projectsDir: path.join(root, 'projects'), backupsDir: path.join(root, 'backups'),
  host: '127.0.0.1', port: 4100, webPort: 4101, pegaServicePort: 4102, maxFileBytes: 1, maxFiles: 1, maxLibraryFiles: 1, webDist: '', agentIdleMs: 1, agentMaxRunMs: 1, agentMaxTurns: 1,
});
const OUTPUT: Record<string, string> = {
  git: 'git version 2.46.0', java: 'openjdk version "21.0.1"', mvn: 'Apache Maven 3.9.9',
  docker: 'Docker version 27.0.0', psql: 'psql (PostgreSQL) 16.3', node: 'v22.18.0', npm: '10.9.0', go: 'go version go1.23 linux/amd64', gradle: 'Gradle 8.9',
};
const NOT_FOUND: ToolRun = { found: false, ok: false, output: '' };
/** Every tool works unless named in `missing`; `outputs` replaces what a tool prints. Records each call. */
const runner = (missing: string[] = [], outputs: Record<string, string> = {}, calls: string[] = []) => async (name: string): Promise<ToolRun> => {
  const base = path.basename(name).replace(/\.exe$/, '');
  calls.push(name);
  if (missing.includes(base)) return NOT_FOUND;
  return { found: true, ok: true, output: outputs[base] ?? OUTPUT[base] ?? 'ok' };
};
function deps(root: string, over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    cfg: cfgFor(root), settings: claudeSettings(), env: {}, platform: 'linux', nodeVersion: '22.18.0',
    settingsEnv: { STUDIO_SETTINGS_FILE: path.join(tmp(), 'settings.json') },
    runTool: runner(),
    python: () => ({ found: { file: 'python3', args: [], version: '3.13.5', label: 'the .venv folder' } }),
    pythonPackages: async () => true, portFree: async () => true, installs: () => [], probe: async () => ({ ok: true, version: '2.1.302' }),
    ...over,
  };
}
const ALWAYS = ['node', 'python', 'packages', 'venv', 'git', 'port', 'folders', 'settings', 'agent', 'repo'];
const ids = async (d: DoctorDeps) => (await runDoctor(d)).checks.map((c) => c.id);
const row = (report: Awaited<ReturnType<typeof runDoctor>>, id: string) => report.checks.find((c) => c.id === id)!;

describe('the rows follow the chosen engine', () => {
  it.each([
    ['camunda', ['java', 'maven', 'camunda-8-run'], ['docker', 'postgres']],
    ['migration', ['java', 'maven', 'camunda-8-run'], ['docker', 'postgres']],
  ])('%s shows exactly its own rows', async (engine, shown, hidden) => {
    const got = await ids(deps(repo(), { engine }));
    expect([...got].sort()).toEqual([...ALWAYS, ...shown].sort());
    for (const id of hidden) expect(got).not.toContain(id);
  });

  it('shows only the always-needed rows, and a line saying what to do, when no engine is chosen', async () => {
    const report = await runDoctor(deps(repo()));
    expect(report.checks.map((c) => c.id).sort()).toEqual([...ALWAYS].sort());
    expect(report.note).toBe('Pick what you are building and Studio shows what that needs.');
    expect(formatDoctorText(report)).toContain('Pick what you are building');
  });

  it('ignores an engine it does not know, says so in plain words and shows the always-needed rows', async () => {
    const report = await runDoctor(deps(repo(), { engine: 'nonsense' }));
    expect(report.checks.map((c) => c.id).sort()).toEqual([...ALWAYS].sort());
    expect(report.note).toMatch(/does not know/);
    expect(report.note).not.toMatch(/undefined|null/);
  });

  it('an engine added to the registry appears with its declared requirements and no doctor change', async () => {
    registry.ENGINES.fake = {
      stages: [],
      requirements: [
        { id: 'rustc', label: 'Rust compiler', level: 'required', why: 'It builds the thing.', fix: 'Install Rust from rust-lang.org.', detect: { kind: 'command', command: 'rustc', args: ['--version'] } },
        { id: 'cargo-audit', label: 'Cargo audit', level: 'optional', why: 'Only for the audit.', fix: null, detect: { kind: 'command', command: 'cargo-audit', args: ['--version'] } },
      ],
    };
    const report = await runDoctor(deps(repo(), { engine: 'fake', runTool: runner(['rustc', 'cargo-audit']) }));
    expect(report.checks.map((c) => c.id)).toEqual(expect.arrayContaining(['rustc', 'cargo-audit']));
    expect(row(report, 'rustc').status).toBe('fail');
    expect(row(report, 'rustc').detail).toContain('It builds the thing.');
    expect(row(report, 'rustc').fix).toMatch(/rust-lang/);
    expect(row(report, 'cargo-audit').status).toBe('info');
    expect(report.verdict).toBe('blocked');
  });
});

describe('Java, Maven, Docker per engine', () => {
  it.each(['camunda', 'migration'])('fails for %s when Java or Maven is missing', async (engine) => {
    const report = await runDoctor(deps(repo(), { engine, runTool: runner(['java', 'mvn']) }));
    expect(row(report, 'java').status).toBe('fail');
    expect(row(report, 'maven').status).toBe('fail');
  });
  it('fails when Java is older than 21', async () => {
    const report = await runDoctor(deps(repo(), { engine: 'camunda', runTool: runner([], { java: 'java version "1.8.0_292"' }) }));
    expect(row(report, 'java').status).toBe('fail');
    expect(row(report, 'java').detail).toMatch(/too old/);
  });
  it('does not look for Docker for the migration: its process tests run against Camunda 8 Run', async () => {
    const report = await runDoctor(deps(repo(), { engine: 'migration', runTool: runner(['docker']) }));
    expect(report.checks.some((c) => c.id === 'docker')).toBe(false);
    expect(row(report, 'camunda-8-run')).toBeTruthy();
  });
  it('uses ORKEST_MVN for Maven when set', async () => {
    const calls: string[] = [];
    await runDoctor(deps(repo(), { engine: 'camunda', env: { ORKEST_MVN: '/opt/mvn/bin/mvn' }, runTool: runner([], {}, calls) }));
    expect(calls).toContain('/opt/mvn/bin/mvn');
  });
});

describe('Camunda 8 Run', () => {
  it('warns when absent, ok when found', async () => {
    expect(row(await runDoctor(deps(repo(), { engine: 'camunda' })), 'camunda-8-run').status).toBe('warn');
    const ok = row(await runDoctor(deps(repo(), { engine: 'camunda', installs: () => [{ version: '8.9.19', minor: '8.9', dir: '/x', runnable: true }] })), 'camunda-8-run');
    expect(ok.status).toBe('ok');
    expect(ok.detail).toContain('8.9');
  });
  it('needs the version of the project when it is known', async () => {
    const installs = () => [{ version: '8.9.19', minor: '8.9', dir: '/x', runnable: true }];
    const wrong = row(await runDoctor(deps(repo(), { engine: 'camunda', engineVersion: '8.10', installs })), 'camunda-8-run');
    expect(wrong.status).toBe('warn');
    expect(wrong.detail).toMatch(/8\.10/);
    expect(row(await runDoctor(deps(repo(), { engine: 'camunda', engineVersion: '8.9', installs })), 'camunda-8-run').status).toBe('ok');
  });
});

describe('Camunda 8 Run patch versions', () => {
  const at = (version: string) => ({ version, minor: version.split('.').slice(0, 2).join('.'), dir: '/x', runnable: true });
  it.each(['8.9.0', '8.9.19', '8.9.21', '8.9.47'])('accepts %s for an 8.9 project and names it', async (version) => {
    const check = row(await runDoctor(deps(repo(), { engine: 'camunda', engineVersion: '8.9', installs: () => [at(version)] })), 'camunda-8-run');
    expect(check.status).toBe('ok');
    expect(check.detail).toContain(version);
  });
  it.each([['8.8', '8.8.12'], ['8.8', '8.8.3'], ['8.10', '8.10.0-alpha1'], ['8.10', '8.10.7']])('accepts any patch of %s (%s), not one fixed number', async (minor, version) => {
    const check = row(await runDoctor(deps(repo(), { engine: 'camunda', engineVersion: minor, installs: () => [at(version)] })), 'camunda-8-run');
    expect(check.status).toBe('ok');
    expect(check.detail).toContain(version);
  });
  it('does not accept another minor version in its place', async () => {
    expect(row(await runDoctor(deps(repo(), { engine: 'camunda', engineVersion: '8.8', installs: () => [at('8.9.19')] })), 'camunda-8-run').status).toBe('warn');
  });
  it('picks the newest patch of the project version and lists every install', async () => {
    const check = row(await runDoctor(deps(repo(), { engine: 'camunda', engineVersion: '8.9', installs: () => [at('8.10.1'), at('8.9.21'), at('8.9.19')] })), 'camunda-8-run');
    expect(check.detail).toContain('8.9.21 will run');
    expect(check.detail).toContain('8.10.1');
  });
  it('says where to point Studio when nothing is found', async () => {
    expect(row(await runDoctor(deps(repo(), { engine: 'camunda' })), 'camunda-8-run').detail).toContain('C8RUN_DIR');
  });
});

describe('a healthy Camunda computer', () => {
  it('is ready', async () => {
    const root = repo();
    fs.mkdirSync(path.join(root, '.venv'));
    expect((await runDoctor(deps(root, { engine: 'camunda', installs: () => [{ version: '8.9.19', minor: '8.9', dir: '/x', runnable: true }] }))).verdict).toBe('ready');
  });
});

describe('Camunda 7 Run', () => {
  const at = (version: string, runnable = true) => ({ version, minor: version.split('.').slice(0, 2).join('.'), dir: '/x', runnable });
  it.each(['camunda7', 'pega-camunda7'])('%s shows the Java rows and Camunda 7 Run, not Camunda 8 Run', async (engine) => {
    const got = await ids(deps(repo(), { engine, installs7: () => [] }));
    expect([...got].sort()).toEqual([...ALWAYS, 'java', 'maven', 'camunda-7-run'].sort());
    expect(got).not.toContain('camunda-8-run');
  });
  it('the Camunda 8 engines do not ask for Camunda 7 Run', async () => {
    expect(await ids(deps(repo(), { engine: 'camunda' }))).not.toContain('camunda-7-run');
  });
  it('warns when absent, with where to unpack it and the override name', async () => {
    const check = row(await runDoctor(deps(repo(), { engine: 'camunda7', installs7: () => [] })), 'camunda-7-run');
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('C7RUN_DIR');
    expect(check.detail).toContain('It runs the process live');
    expect(check.fix).toContain('C:\\camunda');
  });
  it('lists every installed version and accepts the project one exactly', async () => {
    const ok = row(await runDoctor(deps(repo(), { engine: 'camunda7', engineVersion: '7.24.0', installs7: () => [at('7.23.0'), at('7.24.0')] })), 'camunda-7-run');
    expect(ok.status).toBe('ok');
    expect(ok.detail).toBe('Camunda 7 Run 7.24.0 will run this project (found: 7.23.0, 7.24.0).');
  });
  it('says "installed 7.23.0, but this project needs 7.24.0" and does not accept another version', async () => {
    const wrong = row(await runDoctor(deps(repo(), { engine: 'camunda7', engineVersion: '7.24.0', installs7: () => [at('7.23.0')] })), 'camunda-7-run');
    expect(wrong.status).toBe('warn');
    expect(wrong.detail).toContain('Camunda 7 Run 7.23.0 is installed, but this project needs 7.24.0');
  });
  it('says so when the start program is missing', async () => {
    const check = row(await runDoctor(deps(repo(), { engine: 'camunda7', installs7: () => [at('7.24.0', false)] })), 'camunda-7-run');
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('start program is missing');
  });
  it('with no project version, any runnable install is found', async () => {
    expect(row(await runDoctor(deps(repo(), { engine: 'camunda7', installs7: () => [at('7.24.0')] })), 'camunda-7-run').detail).toBe('Found: 7.24.0.');
  });
});
