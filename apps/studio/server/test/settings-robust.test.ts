import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_SETTINGS, loadSettings, migrateSettings, normalizeSettings, readSettingsFile, saveSettings, SETTINGS_SCHEMA_VERSION, settingsProblem } from '../src/settings.js';

let dir: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-settings-robust-'));
  env = { STUDIO_SETTINGS_FILE: path.join(dir, 'nested', 'settings.json') };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const writeRaw = (text: string) => {
  fs.mkdirSync(path.dirname(env.STUDIO_SETTINGS_FILE!), { recursive: true });
  fs.writeFileSync(env.STUDIO_SETTINGS_FILE!, text);
};
const onDisk = () => JSON.parse(fs.readFileSync(env.STUDIO_SETTINGS_FILE!, 'utf-8')) as Record<string, unknown>;

describe('schema version and migration', () => {
  it('writes the current schemaVersion', () => {
    saveSettings({ ...EMPTY_SETTINGS, agentId: 'claude' }, env);
    expect(onDisk().schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
    expect(SETTINGS_SCHEMA_VERSION).toBeGreaterThanOrEqual(1);
  });

  it('treats a file without a version as the oldest one and upgrades it on the next save', () => {
    writeRaw(JSON.stringify({ agentId: 'claude', executablePath: '/x', c8runPath: 'C:/old' }));
    expect(readSettingsFile(env).status).toBe('ok');
    expect(loadSettings(env)).toMatchObject({ agentId: 'claude', executablePath: '/x' });
    saveSettings(loadSettings(env), env);
    expect(onDisk().schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
    expect(onDisk()).not.toHaveProperty('c8runPath');
  });

  it('runs each migration step in order, from the file version up to the current one', () => {
    const seen: number[] = [];
    const steps = [
      (r: Record<string, unknown>) => (seen.push(0), { ...r, a: 1 }),
      (r: Record<string, unknown>) => (seen.push(1), { ...r, b: 2 }),
      (r: Record<string, unknown>) => (seen.push(2), { ...r, c: 3 }),
    ];
    expect(migrateSettings({ x: 0 }, 1, steps)).toEqual({ x: 0, b: 2, c: 3 });
    expect(seen).toEqual([1, 2]);
    expect(migrateSettings({ x: 0 }, 3, steps)).toEqual({ x: 0 });
  });
});

describe('a file written by a newer Studio', () => {
  it('is read for the fields this version knows, and reported as newer', () => {
    writeRaw(JSON.stringify({ schemaVersion: 99, agentId: 'claude', executablePath: '/x', theme: 'dark', camundaVersion: '8.9' }));
    expect(loadSettings(env)).toMatchObject({ agentId: 'claude', executablePath: '/x', camundaVersion: '8.9' });
    expect(readSettingsFile(env).status).toBe('newer');
    expect(settingsProblem(env)).toEqual({ kind: 'newer', schemaVersion: 99 });
  });

  it('keeps its unknown keys and its version when this one saves', () => {
    writeRaw(JSON.stringify({ schemaVersion: 99, agentId: 'claude', executablePath: '/x', theme: 'dark', nested: { a: [1, 2] } }));
    saveSettings({ ...loadSettings(env), agentId: 'opencode' }, env);
    expect(onDisk()).toMatchObject({ schemaVersion: 99, agentId: 'opencode', theme: 'dark', nested: { a: [1, 2] } });
  });

  it('keeps unknown keys from a file of the same version too, but never anything that looks like a secret', () => {
    writeRaw(JSON.stringify({ schemaVersion: SETTINGS_SCHEMA_VERSION, agentId: 'claude', executablePath: '/x', future: true, apiKey: 'sk-leak', github_token: 'ghp-leak', password: 'p' }));
    saveSettings(loadSettings(env), env);
    const written = onDisk();
    expect(written.future).toBe(true);
    expect(JSON.stringify(written)).not.toMatch(/sk-leak|ghp-leak|"password"/);
  });

  it('never takes unknown keys from what the caller passes in', () => {
    saveSettings({ ...EMPTY_SETTINGS, extra: 'nope' } as never, env);
    expect(onDisk()).not.toHaveProperty('extra');
  });
});

describe('a file that cannot be read', () => {
  it('is reported as corrupt, with the bad text kept in a .bak next to it', () => {
    writeRaw('{ "agentId": "claude", ');
    expect(loadSettings(env)).toEqual(EMPTY_SETTINGS);
    const problem = settingsProblem(env);
    expect(problem).toMatchObject({ kind: 'corrupt' });
    const backup = (problem as { backup: string }).backup;
    expect(backup).toMatch(/\.bak$/);
    expect(fs.readFileSync(backup, 'utf-8')).toBe('{ "agentId": "claude", ');
  });

  it('keeps the bad file safe when the next save replaces it, and does not pile up copies for each read', () => {
    writeRaw('not json at all');
    loadSettings(env);
    loadSettings(env);
    settingsProblem(env);
    saveSettings({ ...EMPTY_SETTINGS, agentId: 'claude' }, env);
    const files = fs.readdirSync(path.dirname(env.STUDIO_SETTINGS_FILE!)).sort();
    expect(files).toEqual(['settings.json', 'settings.json.bak']);
    expect(fs.readFileSync(`${env.STUDIO_SETTINGS_FILE}.bak`, 'utf-8')).toBe('not json at all');
    expect(settingsProblem(env)).toBeNull();
  });

  it('treats JSON that is not an object as corrupt, and an empty file as corrupt too', () => {
    writeRaw('[1,2]');
    expect(settingsProblem(env)).toMatchObject({ kind: 'corrupt' });
    writeRaw('');
    expect(settingsProblem(env)).toMatchObject({ kind: 'corrupt' });
  });

  it('reports nothing when there is no file', () => {
    expect(settingsProblem(env)).toBeNull();
    expect(readSettingsFile(env).status).toBe('missing');
  });
});

describe('the detected program version', () => {
  it('is kept when it looks like a version and dropped otherwise', () => {
    expect(normalizeSettings({ cliVersion: '2.1.302' }).cliVersion).toBe('2.1.302');
    expect(normalizeSettings({ cliVersion: '1.0.0-beta.2' }).cliVersion).toBe('1.0.0-beta.2');
    expect(normalizeSettings({ cliVersion: 'rm -rf /' })).not.toHaveProperty('cliVersion');
    expect(normalizeSettings({ cliVersion: 5 })).not.toHaveProperty('cliVersion');
    expect(normalizeSettings({})).not.toHaveProperty('cliVersion');
  });

  it('round-trips through the file', () => {
    saveSettings({ ...EMPTY_SETTINGS, agentId: 'claude', executablePath: '/x', cliVersion: '2.1.302' }, env);
    expect(loadSettings(env).cliVersion).toBe('2.1.302');
  });
});
