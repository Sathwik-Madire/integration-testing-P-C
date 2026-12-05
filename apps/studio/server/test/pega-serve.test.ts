import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { buildServiceEnv } = require('../../scripts/pega-serve.cjs') as {
  buildServiceEnv: (env: NodeJS.ProcessEnv) => Record<string, string>;
};

describe('pega service environment', () => {
  const env = {
    PATH: '/usr/bin', Path: 'C:\\x', HOME: '/home/a', USERPROFILE: 'C:\\Users\\a', TEMP: '/tmp', SystemRoot: 'C:\\Windows', LANG: 'en_US.UTF-8', LC_ALL: 'C',
    VIRTUAL_ENV: '/v', PYTHONUTF8: '1', PEGA_SERVICE_PORT: '8099', PEGA_DATA_DIR: '/d', ORKEST_FOO: '1',
    SERVICE_API_KEY: 'from-env-copy', OPENAI_API_KEY: 'x', DB_PASSWORD: 'x', BAO_TOKEN: 'x', ORKEST_BAO_MOUNT: 'm', GITHUB_TOKEN: 'x',
    SOMETHING_ELSE: 'y', PEGA_PROXY: 'http://u:p@proxy:8080',
  };

  it('drops credential-named variables, including any key from the environment or .env', () => {
    const out = buildServiceEnv(env);
    for (const name of ['SERVICE_API_KEY', 'OPENAI_API_KEY', 'DB_PASSWORD', 'BAO_TOKEN', 'ORKEST_BAO_MOUNT', 'GITHUB_TOKEN']) expect(out).not.toHaveProperty(name);
  });

  it('drops what is not on the allow-list and values that carry a login', () => {
    const out = buildServiceEnv(env);
    expect(out).not.toHaveProperty('SOMETHING_ELSE');
    expect(out).not.toHaveProperty('PEGA_PROXY');
  });

  it('passes the allow-listed names', () => {
    const out = buildServiceEnv(env);
    for (const name of ['PATH', 'Path', 'HOME', 'USERPROFILE', 'TEMP', 'SystemRoot', 'LANG', 'LC_ALL', 'VIRTUAL_ENV', 'PYTHONUTF8', 'PEGA_SERVICE_PORT', 'PEGA_DATA_DIR', 'ORKEST_FOO']) {
      expect(out[name]).toBe((env as Record<string, string>)[name]);
    }
  });

  it('gives the service no key and no key setting of any kind', () => {
    const out = buildServiceEnv({ ...env, PEGA_KEY_SETTING: 'x' });
    expect(Object.keys(out).filter((name) => /KEY/i.test(name))).toEqual([]);
  });
});
