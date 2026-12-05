import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { launchFor } from '../src/agents/launch.js';
import { EMPTY_SETTINGS, loadSettings, normalizeSettings, saveSettings, settingsFile } from '../src/settings.js';

let dir: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-settings-'));
  env = { STUDIO_SETTINGS_FILE: path.join(dir, 'nested', 'settings.json') };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('settings file', () => {
  it('lives in the home folder unless the environment says otherwise', () => {
    expect(settingsFile({})).toBe(path.join(os.homedir(), '.orkest-studio', 'settings.json'));
    expect(settingsFile(env)).toBe(env.STUDIO_SETTINGS_FILE);
  });

  it('means nothing is chosen when there is no file or it cannot be read', () => {
    expect(loadSettings(env)).toEqual(EMPTY_SETTINGS);
    fs.mkdirSync(path.dirname(env.STUDIO_SETTINGS_FILE!), { recursive: true });
    fs.writeFileSync(env.STUDIO_SETTINGS_FILE!, '{ not json');
    expect(loadSettings(env)).toEqual(EMPTY_SETTINGS);
  });

  it('creates its folder when first saved and reads back what it wrote', () => {
    const saved = saveSettings({ agentId: 'opencode', executablePath: '/usr/bin/opencode', wsl: { distro: 'Ubuntu' }, camundaVersion: '8.7' }, env);
    expect(loadSettings(env)).toEqual(saved);
    expect(saved).toEqual({ agentId: 'opencode', executablePath: '/usr/bin/opencode', wsl: { distro: 'Ubuntu' }, camundaVersion: '8.7' });
  });

  it('writes through a temporary file and leaves nothing behind', () => {
    saveSettings({ ...EMPTY_SETTINGS, agentId: 'claude' }, env);
    saveSettings({ ...EMPTY_SETTINGS, agentId: 'opencode' }, env);
    expect(fs.readdirSync(path.dirname(env.STUDIO_SETTINGS_FILE!))).toEqual(['settings.json']);
    expect(loadSettings(env).agentId).toBe('opencode');
  });

  it.skipIf(process.platform === 'win32')('is readable by its owner only', () => {
    saveSettings({ ...EMPTY_SETTINGS, agentId: 'claude' }, env);
    expect(fs.statSync(env.STUDIO_SETTINGS_FILE!).mode & 0o777).toBe(0o600);
  });

  it('holds no secret: only the known fields are ever written', () => {
    saveSettings({ ...EMPTY_SETTINGS, apiKey: 'sk-secret', agentId: 'claude' } as never, env);
    const written = fs.readFileSync(env.STUDIO_SETTINGS_FILE!, 'utf-8');
    expect(written).not.toContain('sk-secret');
    expect(Object.keys(JSON.parse(written)).sort()).toEqual(['agentId', 'camundaVersion', 'executablePath', 'schemaVersion', 'wsl']);
  });
});

describe('validation on load', () => {
  it('keeps a Camunda version the table lists and drops any other', () => {
    expect(normalizeSettings({ camundaVersion: '8.10' }).camundaVersion).toBe('8.10');
    expect(normalizeSettings({ camundaVersion: '7.0' }).camundaVersion).toBeNull();
    expect(normalizeSettings({ camundaVersion: 8.9 }).camundaVersion).toBeNull();
  });

  it('loads an old file that still has c8runPath without error and drops the path', () => {
    fs.mkdirSync(path.dirname(env.STUDIO_SETTINGS_FILE!), { recursive: true });
    fs.writeFileSync(env.STUDIO_SETTINGS_FILE!, JSON.stringify({ agentId: 'claude', executablePath: '/x', wsl: null, c8runPath: 'C:/Camunda/c8run/c8run.exe' }));
    expect(loadSettings(env)).toEqual({ ...EMPTY_SETTINGS, agentId: 'claude', executablePath: '/x' });
    saveSettings(loadSettings(env), env);
    expect(fs.readFileSync(env.STUDIO_SETTINGS_FILE!, 'utf-8')).not.toContain('c8run');
  });

  it('treats an unknown agent as unset but keeps the rest', () => {
    expect(normalizeSettings({ agentId: 'nope', executablePath: '/x' })).toEqual({ ...EMPTY_SETTINGS, executablePath: '/x' });
  });

  it('drops paths that are not strings, and a WSL entry without a distro', () => {
    expect(normalizeSettings({ agentId: 'claude', executablePath: 42, camundaVersion: ['x'], wsl: { distro: '' } })).toEqual({ ...EMPTY_SETTINGS, agentId: 'claude' });
    expect(normalizeSettings({ wsl: { distro: 7 } }).wsl).toBeNull();
    expect(normalizeSettings(null)).toEqual(EMPTY_SETTINGS);
    expect(normalizeSettings('text')).toEqual(EMPTY_SETTINGS);
  });
});

describe('launching the chosen agent', () => {
  it('needs an executable that is an existing file', () => {
    expect(launchFor(EMPTY_SETTINGS, dir)).toBeNull();
    expect(launchFor({ ...EMPTY_SETTINGS, executablePath: path.join(dir, 'missing') }, dir)).toBeNull();
    expect(launchFor({ ...EMPTY_SETTINGS, executablePath: dir }, dir)).toBeNull();
    expect(launchFor({ ...EMPTY_SETTINGS, executablePath: process.execPath }, dir)).toEqual({ file: process.execPath, prefixArgs: [] });
  });

  it('starts an agent inside WSL through wsl.exe, in the working folder', () => {
    expect(launchFor({ ...EMPTY_SETTINGS, executablePath: '/home/me/bin/opencode', wsl: { distro: 'Ubuntu' } }, 'C:\\repo')).toEqual({
      file: 'wsl.exe', prefixArgs: ['-d', 'Ubuntu', '--cd', '/mnt/c/repo', '-e', '/home/me/bin/opencode'],
    });
  });
});
