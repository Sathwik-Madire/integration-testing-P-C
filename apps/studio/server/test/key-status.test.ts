import { afterEach, describe, expect, it } from 'vitest';
import { type SecretStore, useSecretStore } from '../src/openbao/store.js';
import { seededStore } from './bao-fake.js';
import { keyStates, registryKeyExists, REG_LOCATIONS } from '../src/openbao/keys.js';

// Made-up value, never a real key: the lookups below must never return or show it.
const VALUE = 'a-value-that-must-never-appear-0123456789';

describe('keyStates', () => {
  const stores: SecretStore[] = [];
  afterEach(() => { for (const s of stores.splice(0).reverse()) useSecretStore(s); });
  const saved = (shared: Record<string, string>) => stores.push(useSecretStore(seededStore({ shared })));

  it('says found when the secret store has the name or its SECRET_ form, and never returns a value', async () => {
    saved({ A_KEY: VALUE, SECRET_B_KEY: VALUE });
    const out = await keyStates(['A_KEY', 'B_KEY', 'C_KEY']);
    expect(out).toEqual({ A_KEY: 'found', B_KEY: 'found', C_KEY: 'missing' });
    expect(JSON.stringify(out)).not.toContain(VALUE);
  });

  it('ignores the environment and Windows settings: a name set only there is missing, and Windows is not even asked', async () => {
    saved({});
    const persistent = async () => { throw new Error('should not be asked'); };
    expect(await keyStates(['A_KEY', 'LATE_KEY'], { env: { A_KEY: VALUE, SECRET_LATE_KEY: VALUE }, persistent })).toEqual({ A_KEY: 'missing', LATE_KEY: 'missing' });
  });
});

describe('registryKeyExists', () => {
  it('asks reg for the user and the machine environment with fixed arguments, only for existence', async () => {
    const calls: { file: string; args: string[] }[] = [];
    const run = async (file: string, args: string[]) => (calls.push({ file, args }), args[1] === REG_LOCATIONS[1]);
    expect(await registryKeyExists('MY_KEY', run, 'win32')).toBe(true);
    expect(calls.map((c) => c.args)).toEqual([['query', REG_LOCATIONS[0], '/v', 'MY_KEY'], ['query', REG_LOCATIONS[1], '/v', 'MY_KEY']]);
    expect(calls.every((c) => c.file === 'reg')).toBe(true);
    expect(REG_LOCATIONS).toEqual(['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']);
  });

  it('is false off Windows and for a name that is not an environment variable name, without running anything', async () => {
    const run = async () => { throw new Error('should not run'); };
    expect(await registryKeyExists('MY_KEY', run, 'linux')).toBe(false);
    expect(await registryKeyExists('/v bad', run, 'win32')).toBe(false);
    expect(await registryKeyExists('-x', run, 'win32')).toBe(false);
  });
});
