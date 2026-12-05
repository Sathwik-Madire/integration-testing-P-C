import { describe, expect, it } from 'vitest';
import { withoutWslLauncher } from '../src/agents/path-env.js';

const STUB = 'C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WindowsApps';
const GIT = 'C:\\Program Files\\Git\\usr\\bin';
const launcherThere = (file: string) => file.toLowerCase().startsWith(STUB.toLowerCase()) && file.endsWith('bash.exe');

describe('keeping the WSL launcher stub away from agents', () => {
  it('drops the WindowsApps folder from the PATH when it holds a bash.exe, and keeps Git Bash', () => {
    const env = { Path: [STUB, GIT, 'C:\\Windows'].join(';'), OTHER: 'x' };
    expect(withoutWslLauncher(env, 'win32', launcherThere)).toEqual({ Path: [GIT, 'C:\\Windows'].join(';'), OTHER: 'x' });
  });

  it('leaves the PATH alone when that folder has no bash.exe, and on other systems', () => {
    const env = { PATH: [STUB, GIT].join(';') };
    expect(withoutWslLauncher(env, 'win32', () => false)).toBe(env);
    expect(withoutWslLauncher({ PATH: '/usr/bin:/bin' }, 'linux', () => true)).toEqual({ PATH: '/usr/bin:/bin' });
  });
});
