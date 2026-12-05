import { describe, expect, it } from 'vitest';
import { leanEnv } from '../src/lean-env.js';

describe('the environment an agent starts with', () => {
  const env = {
    PATH: '/bin', HOME: '/home/x', PWD: '/work', JAVA_HOME: '/jdk', SSH_AUTH_SOCK: '/s',
    DB_PASSWORD: 'p', GMAIL_APP_PASSWORD: 'p', MONGO_PASS: 'p', HSBC_PAYMENTS_DB_PASSWORD: 'p', CIF_UPSTREAM_API_TOKEN: 't', ORKEST_PG_ADMIN_PASS: 'p',
    BAO_TOKEN: 't', ORKEST_APPROVAL_PRIVKEY: 'k', DATABASE_URL: 'postgres://user:secret@host/db', SECRET_GEMINI_API_KEY: 'k',
    ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', MAIL_HOST: 'smtp.example.com',
  };

  it('keeps what a program needs to run', () => {
    const out = leanEnv(env);
    for (const name of ['PATH', 'HOME', 'PWD', 'JAVA_HOME', 'SSH_AUTH_SOCK', 'MAIL_HOST']) expect(out[name], name).toBeDefined();
  });

  it('passes no provider key or sign-in from the Studio process environment: the agent signs in with its own login', () => {
    const out = leanEnv({ ...env, GEMINI_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', ORKEST_HUB_CLIENT_ID: 'id' });
    for (const name of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ORKEST_HUB_CLIENT_ID']) expect(out[name], name).toBeUndefined();
  });

  it('drops every other credential, including a URL that carries a login', () => {
    const out = leanEnv(env);
    for (const name of ['DB_PASSWORD', 'GMAIL_APP_PASSWORD', 'MONGO_PASS', 'HSBC_PAYMENTS_DB_PASSWORD', 'CIF_UPSTREAM_API_TOKEN', 'ORKEST_PG_ADMIN_PASS', 'BAO_TOKEN', 'ORKEST_APPROVAL_PRIVKEY', 'DATABASE_URL', 'SECRET_GEMINI_API_KEY']) expect(out[name], name).toBeUndefined();
  });

  it('leaves a name the project declared to the caller, which sets it by name', () => {
    expect(leanEnv(env, ['DB_PASSWORD']).DB_PASSWORD).toBe('p');
  });
});
