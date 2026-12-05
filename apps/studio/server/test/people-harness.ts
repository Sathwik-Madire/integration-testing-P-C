import crypto from 'node:crypto';
import path from 'node:path';
import request from 'supertest';
import { vi } from 'vitest';
import { CLAIM_FRAGMENT_KEY, SESSION_HEADER } from '../../shared/types.js';
import { createApp } from '../src/app.js';
import { PEOPLE_AUDIT_FILE } from '../src/auth/people-routes.js';
import { Runner } from '../src/runner.js';
import { FakeIdp, testOidcAuth } from './auth-fakes.js';
import { FakeKeycloak } from './fake-keycloak.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

let env: TestEnv;
export const currentEnv = (): TestEnv => env;
export const cleanupHarness = (): void => { env?.cleanup(); vi.restoreAllMocks(); };

export const ADMIN_ID = crypto.randomUUID();
export const DEV_ID = crypto.randomUUID();
export const auditFile = () => path.join(path.dirname(process.env.STUDIO_SETTINGS_FILE as string), PEOPLE_AUDIT_FILE);

export function build(extra: { loginProtectionFile?: string } = {}) {
  env = makeEnv();
  const idp = new FakeIdp();
  const kc = new FakeKeycloak(idp, idp.adminRole, idp.developerRole);
  idp.transport = kc.transport;
  const { auth, cfg, clock } = testOidcAuth(idp);
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => s, env: {}, auth, detectInstalls: () => [], checkDocuments: checkNothing, ...(extra.loginProtectionFile ? { loginProtectionFile: extra.loginProtectionFile } : {}) });
  const call = (method: 'get' | 'post' | 'patch' | 'put' | 'delete' | 'head' | 'options', url: string, opts: { session?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const r = request(app)[method](url).set('Host', TEST_HOST);
    if (method !== 'get') r.set('Origin', TEST_ORIGIN);
    if (opts.session) r.set(SESSION_HEADER, opts.session);
    if (opts.headers) r.set(opts.headers);
    return opts.body === undefined ? r : r.send(opts.body as object);
  };
  /** A full sign-in as one person; returns the session secret and the access token the identity provider issued. */
  const signIn = async (extra: Record<string, unknown>) => {
    const start = await call('get', '/api/auth/login');
    const back = idp.authorize(start.headers.location as string, extra);
    const done = await call('get', back);
    const code = new RegExp(`#${CLAIM_FRAGMENT_KEY}=([\\w-]+)$`).exec(String(done.headers.location))?.[1] as string;
    const session = (await call('post', '/api/auth/session', { body: { code } })).body.session as string;
    return { session, token: (await auth.accessTokenFor(session)) as string };
  };
  return { idp, kc, auth, cfg, clock, call, signIn };
}

/** A realm with this administrator, one developer, one person with no role. */
export async function realm(extra: { loginProtectionFile?: string } = {}) {
  const s = build(extra);
  const { idp, kc } = s;
  kc.add({ id: ADMIN_ID, email: 'alice@example.test', firstName: 'Alice', lastName: 'Admin', roles: [idp.adminRole] });
  kc.add({ id: DEV_ID, email: 'dave@example.test', firstName: 'Dave', roles: [idp.developerRole] });
  kc.add({ email: 'nora@example.test', roles: [] });
  const admin = await s.signIn({ sub: ADMIN_ID, preferred_username: 'alice', [idp.roleClaim]: [idp.adminRole] });
  return { ...s, admin };
}

export const ROUTES: [method: 'get' | 'post' | 'patch', url: string, body?: unknown][] = [
  ['get', '/api/people'],
  ['post', '/api/people/invite', { email: 'new@example.test', role: 'developer' }],
  ['patch', `/api/people/${DEV_ID}/role`, { role: 'admin' }],
  ['post', `/api/people/${DEV_ID}/disable`, {}],
  ['post', `/api/people/${DEV_ID}/enable`, {}],
  ['post', `/api/people/${DEV_ID}/resend-invite`, {}],
  ['post', `/api/people/${DEV_ID}/send-verification`, {}],
];

