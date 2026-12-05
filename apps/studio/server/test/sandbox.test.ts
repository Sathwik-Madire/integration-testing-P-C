import { describe, expect, it } from 'vitest';
import { EMPTY_SETTINGS } from '../src/settings.js';
import { SANDBOX_STATEMENT, sandboxEnv, sandboxKey, withSandboxDefaults } from '../src/sandbox.js';

describe('the agent\'s protected environment', () => {
  it('fills in the agent\'s Linux path when the person chose the environment and left the path empty', () => {
    const out = withSandboxDefaults({ ...EMPTY_SETTINGS, agentId: 'codex', wsl: { distro: 'orkest-agent' } });
    expect(out.executablePath).toBe('/usr/local/bin/orkest-codex');
  });

  it('never replaces a path the person gave, and does nothing without WSL or for an unknown agent', () => {
    expect(withSandboxDefaults({ ...EMPTY_SETTINGS, agentId: 'codex', executablePath: '/x/codex', wsl: { distro: 'd' } }).executablePath).toBe('/x/codex');
    expect(withSandboxDefaults({ ...EMPTY_SETTINGS, agentId: 'codex' }).executablePath).toBeNull();
    expect(withSandboxDefaults({ ...EMPTY_SETTINGS, agentId: 'other', wsl: { distro: 'd' } }).executablePath).toBeNull();
  });

  it('is prepared once per distro, engine, version and agent', () => {
    const r = { distro: 'd', share: '/s', engine: 'camunda', version: '8.9', agent: 'codex', repoRoot: '/r' };
    expect(sandboxKey(r)).toBe(sandboxKey({ ...r }));
    expect(sandboxKey(r)).not.toBe(sandboxKey({ ...r, version: '8.10' }));
  });

  it('points the tools at the Linux Python, keeps cache files out of the read-only folders, and tells the agent to use uv only', () => {
    expect(sandboxEnv()).toMatchObject({ ORKEST_PYTHON: '/home/agent/venv/bin/python', VIRTUAL_ENV: '/home/agent/venv', PYTHONDONTWRITEBYTECODE: '1' });
    expect(SANDBOX_STATEMENT).toMatch(/uv only/);
    expect(SANDBOX_STATEMENT).toMatch(/never pip/);
  });
});
