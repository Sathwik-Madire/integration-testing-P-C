import crypto from 'node:crypto';
import { createServer, get as httpGet } from 'node:http';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_FRAGMENT_KEY, SESSION_HEADER } from '../../shared/types.js';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { FakeIdp, testOidcAuth } from './auth-fakes.js';
import { checkNothing, claudeSettings, fakeSpawn, makeEnv, TEST_HOST, TEST_ORIGIN, TEST_PORTS, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

function build(overrides: Parameters<typeof testOidcAuth>[1] = {}, extra: Parameters<typeof testOidcAuth>[3] = {}) {
  env = makeEnv();
  const idp = new FakeIdp();
  const { auth, cfg, clock } = testOidcAuth(idp, overrides, undefined, extra);
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => s, env: {}, auth, detectInstalls: () => [], checkDocuments: checkNothing });
  /** A request as the page sends it: `session` goes in the session header; `cookie` is whatever cookies the browser adds by itself. */
  const call = (method: 'get' | 'post' | 'head', url: string, opts: { session?: string; cookie?: string | string[]; headers?: Record<string, string> } = {}) => {
    const r = request(app)[method](url).set('Host', TEST_HOST);
    if (method === 'post') r.set('Origin', TEST_ORIGIN);
    if (opts.session) r.set(SESSION_HEADER, opts.session);
    if (opts.cookie) r.set('Cookie', Array.isArray(opts.cookie) ? opts.cookie.join('; ') : opts.cookie);
    if (opts.headers) r.set(opts.headers);
    return r;
  };
  const loginName = `${cfg.loginCookiePrefix}_${TEST_PORTS.studio}`;
  const cookieOf = (res: request.Response, name: string): string | undefined => {
    // A sign-in cookie is named from its attempt (the prefix, the port, a hash of the state): found here by the prefix.
    const line = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`) || c.startsWith(`${name}_`));
    return line?.split(';')[0];
  };
  /** The browser opens the sign-in address and is sent to the identity provider. */
  const start = async () => {
    const res = await call('get', '/api/auth/login');
    return { res, location: res.headers.location as string, binding: cookieOf(res, loginName) };
  };
  const claimOf = (res: request.Response): string | null => new RegExp(`#${CLAIM_FRAGMENT_KEY}=([\\w-]+)$`).exec(String(res.headers.location ?? ''))?.[1] ?? null;
  /** The page trades the claim for the session secret. */
  const claim = (code: string | null) => call('post', '/api/auth/session').send({ code });
  /** A full sign-in as one browser. `extra` becomes claims of the access token. Returns the session secret the page would keep. */
  const signIn = async (extra: Record<string, unknown> = {}, idTokenClaims: Record<string, unknown> | null = {}) => {
    const { location, binding } = await start();
    const back = idp.authorize(location, extra, idTokenClaims);
    const res = await call('get', back, { cookie: binding });
    const code = claimOf(res);
    const claimed = code ? await claim(code) : null;
    return { res, code, session: claimed?.body.session as string | undefined, back, binding };
  };
  const me = (session?: string, cookie?: string | string[]) => call('get', '/api/auth/me', { session, cookie });
  return { app, idp, auth, cfg, clock, call, signIn, start, cookieOf, loginName, claim, claimOf, me };
}

const TOKEN_SHAPE = /eyJ[\w-]{5,}\.[\w-]{5,}\./;

describe('signing in', () => {
  it('sends the browser to the identity provider with PKCE (S256), a state, a nonce and the configured return address', async () => {
    const s = build();
    const { res, location } = await s.start();
    expect(res.status).toBe(302);
    const url = new URL(location);
    expect(url.origin + url.pathname).toBe(`${s.idp.issuer}/auth`);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe(s.cfg.clientId);
    expect(url.searchParams.get('redirect_uri')).toBe(`http://127.0.0.1:${TEST_PORTS.studio}${s.cfg.callbackPath}`);
    expect(url.searchParams.get('scope')).toBe(s.cfg.scopes);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/);
    expect(url.searchParams.get('state')).toMatch(/^[\w-]{43}$/);
    expect(url.searchParams.get('nonce')).toMatch(/^[\w-]{43}$/);
    // The pending login lives on the server, keyed by state: no cookie is set (the sign-in may finish in another browser).
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('signs in without any cookie at all: the callback sets none, and the page gets the session from a one-time claim', async () => {
    const s = build();
    const { res, code, session } = await s.signIn();
    expect(res.status).toBe(302);
    // The address fragment carries a one-time code; no server and no other port ever sees a fragment.
    expect(res.headers.location).toMatch(new RegExp(`^${TEST_ORIGIN}/#${CLAIM_FRAGMENT_KEY}=[\\w-]{43}$`));
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(JSON.stringify(res.headers)).not.toContain(session as string);
    expect(session).toMatch(/^[\w-]{43}$/);
    expect(session).not.toBe(code);
    const who = await s.me(session);
    expect(who.status).toBe(200);
    expect(who.body).toEqual({ subject: 'sub-alice', username: 'alice', email: 'alice@example.test', name: 'Alice Test', roles: ['developer'], expiresAt: expect.any(Number) });
    expect(JSON.stringify(who.body)).not.toMatch(TOKEN_SHAPE);
    expect(JSON.stringify(who.headers)).not.toContain(session as string);
    const call = s.idp.tokenCalls[0];
    expect(call.grant_type).toBe('authorization_code');
    expect(call.code_verifier).toMatch(/^[\w-]{43}$/);
    expect(call).not.toHaveProperty('client_secret');
  });

  it('gives the claim once, only for a short time, and only to a code that exists', async () => {
    const s = build();
    const first = await s.signIn();
    expect((await s.claim(first.code)).status).toBe(400);
    for (const bad of [null, '', 'nope', 7, [first.code], { code: first.code }]) {
      const res = await s.call('post', '/api/auth/session').send({ code: bad });
      expect([bad, res.status]).toEqual([bad, 400]);
    }
    expect((await s.call('post', '/api/auth/session').send({})).status).toBe(400);
    const { location, binding } = await s.start();
    const res = await s.call('get', s.idp.authorize(location), { cookie: binding });
    const code = s.claimOf(res) as string;
    s.clock.now += (s.cfg.claimSeconds + 1) * 1000;
    expect((await s.claim(code)).status).toBe(400);
  });

  it('does not accept a session in a cookie, in the address, or under any other name', async () => {
    const s = build();
    const { session } = await s.signIn();
    const value = session as string;
    expect((await s.me(value)).status).toBe(200);
    for (const cookie of [`${SESSION_HEADER}=${value}`, `orkest_session_${TEST_PORTS.studio}=${value}`, `session=${value}`, `${s.loginName}=${value}`]) {
      expect([cookie, (await s.me(undefined, cookie)).status]).toEqual([cookie, 401]);
    }
    for (const url of [`/api/auth/me?session=${value}`, `/api/auth/me?${SESSION_HEADER}=${value}`, `/api/auth/me?ticket=${value}`, `/api/auth/me?token=${value}`]) {
      expect([url, (await s.call('get', url)).status]).toEqual([url, 401]);
    }
    expect((await s.call('get', '/api/auth/me', { headers: { Authorization: `Bearer ${value}`, 'X-Session': value } })).status).toBe(401);
    // A session id with a character changed is no session.
    expect((await s.me(`${value.slice(0, -1)}${value.endsWith('A') ? 'B' : 'A'}`)).status).toBe(401);
  });

  it('refuses an address that nobody signed in with (401 with the code the page reacts to)', async () => {
    const s = build();
    const me = await s.me();
    expect([me.status, me.body.code]).toEqual([401, 'LOGIN_REQUIRED']);
    const data = await s.call('get', '/api/projects');
    expect([data.status, data.body.code]).toEqual([401, 'LOGIN_REQUIRED']);
  });

  it('refuses a wrong state and a replayed state, in plain words and without a session', async () => {
    const s = build();
    const wrong = await s.call('get', `${s.cfg.callbackPath}?code=x&state=nope`);
    expect(wrong.status).toBe(400);
    expect(wrong.text).toContain('Start the sign-in again');
    expect(s.claimOf(wrong)).toBeNull();

    const one = await s.start();
    const back = s.idp.authorize(one.location);
    expect((await s.call('get', back, { cookie: one.binding })).status).toBe(302);
    const replay = await s.call('get', back, { cookie: one.binding });
    expect(replay.status).toBe(400);
    expect(s.claimOf(replay)).toBeNull();

  });

  it('finishes in another browser than the one that started it (desktop window starts, system browser returns), once, and only with the right state', async () => {
    const s = build();
    // Started by one client (no cookie is kept); completed by a different client that has never seen the start.
    const { location } = await s.start();
    const back = s.idp.authorize(location);
    const done = await request(s.app).get(back).set('Host', TEST_HOST);
    expect(done.status).toBe(302);
    const code = s.claimOf(done);
    expect(code).not.toBeNull();
    expect((await s.claim(code)).body.session).toMatch(/^[\w-]{43}$/);
    // Used once: the same address again is refused.
    expect((await request(s.app).get(back).set('Host', TEST_HOST)).status).toBe(400);
    // A state of a different pending login, an invented one and an altered one finish nothing.
    const a = await s.start();
    const b = await s.start();
    const codeOfA = new URL(s.idp.authorize(a.location), 'http://x').searchParams.get('code') as string;
    const stateOfB = new URL(b.location).searchParams.get('state');
    const mixed = await s.call('get', `${s.cfg.callbackPath}?code=${codeOfA}&state=${stateOfB}`);
    expect(mixed.status).toBe(400);
    expect(s.claimOf(mixed)).toBeNull();
    expect((await s.call('get', `${s.cfg.callbackPath}?code=${codeOfA}&state=${stateOfB}x`)).status).toBe(400);
    expect((await s.call('get', `${s.cfg.callbackPath}?code=${codeOfA}`)).status).toBe(400);
  });

  it('refuses an error answer and an expired sign-in', async () => {
    const s = build();
    const { location, binding } = await s.start();
    const state = new URL(location).searchParams.get('state');
    const denied = await s.call('get', `${s.cfg.callbackPath}?error=access_denied&state=${state}`, { cookie: binding });
    expect(denied.status).toBe(400);
    expect(denied.text).not.toContain('access_denied');
    const later = await s.start();
    s.clock.now += (s.cfg.pendingLoginSeconds + 1) * 1000;
    expect((await s.call('get', s.idp.authorize(later.location), { cookie: later.binding })).status).toBe(400);
  });

  const forgeries: [string, (idp: FakeIdp) => void][] = [
    ['an expired token', (i) => (i.tamper = (c) => ({ ...c, exp: Math.floor(i.clock() / 1000) - 3600 }))],
    ['a token for another client (azp)', (i) => (i.tamper = (c) => ({ ...c, azp: 'someone-else' }))],
    ['a token without the audience', (i) => (i.tamper = (c) => ({ ...c, aud: ['somewhere-else'] }))],
    ['a token from another issuer', (i) => (i.tamper = (c) => ({ ...c, iss: `${i.issuer}-other` }))],
    ['a token that is not valid yet', (i) => (i.tamper = (c) => ({ ...c, nbf: Math.floor(i.clock() / 1000) + 3600 }))],
    ['a token with alg none', (i) => (i.accessSigner = (c) => i.sign(c, { alg: 'none' }))],
    ['a token signed with HS256 using the public key as the secret', (i) => (i.accessSigner = (c) => i.sign(c, { alg: 'HS256', secret: i.publicPem() }))],
    ['a token signed by another key under the same kid', (i) => (i.accessSigner = (c) => i.sign(c, { key: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }))],
    ['a token with a kid the provider does not list', (i) => (i.accessSigner = (c) => i.sign(c, { kid: 'unlisted' }))],
    ['a token with no role claim', (i) => (i.tamper = (c) => { const { [i.roleClaim]: _drop, ...rest } = c; return rest; })],
    ['a role claim that is a string', (i) => (i.tamper = (c) => ({ ...c, [i.roleClaim]: i.developerRole }))],
    ['a role claim that holds a number', (i) => (i.tamper = (c) => ({ ...c, [i.roleClaim]: [i.developerRole, 7] }))],
    ['a token with no user name', (i) => (i.tamper = (c) => ({ ...c, preferred_username: '' }))],
    ['an id token with another nonce', (i) => (i.idTokenOverride = () => i.sign({ iss: i.issuer, aud: i.clientId, exp: Math.floor(i.clock() / 1000) + 300, nonce: 'not-mine' }))],
    ['an id token signed by another key', (i) => (i.idTokenOverride = (n) => i.sign({ iss: i.issuer, aud: i.clientId, exp: Math.floor(i.clock() / 1000) + 300, nonce: n }, { key: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }))],
  ];
  it.each([
    ['an answer with no id token and no nonce anywhere', { nonce: undefined }, null],
    ['an answer with no id token, even when the access token carries the nonce', {}, null],
  ] as const)('refuses %s', async (_label, extra, idToken) => {
    const s = build();
    const { res, session } = await s.signIn(extra as Record<string, unknown>, idToken);
    expect(res.status).toBe(400);
    expect(session).toBeUndefined();
  });

  it('refuses an id token that carries no nonce', async () => {
    const s = build();
    s.idp.idTokenOverride = () => s.idp.sign({ iss: s.idp.issuer, aud: s.idp.clientId, exp: Math.floor(s.idp.clock() / 1000) + 300 });
    const { res, session } = await s.signIn({ nonce: undefined });
    expect(res.status).toBe(400);
    expect(session).toBeUndefined();
  });

  for (const [name, bend] of forgeries) {
    it(`does not sign anyone in with ${name}`, async () => {
      const s = build();
      bend(s.idp);
      const { res, code, session } = await s.signIn();
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(code).toBeNull();
      expect(session).toBeUndefined();
      expect(res.text).not.toMatch(TOKEN_SHAPE);
      expect(res.text).toContain('Sign-in');
    });
  }

  it('refuses a user with neither role and says so; it assumes no default role', async () => {
    const s = build();
    const { res, session } = await s.signIn({ [s.idp.roleClaim]: ['something-else'] });
    expect(res.status).toBe(403);
    expect(res.text).toContain('not been given access');
    expect(session).toBeUndefined();
  });

  it('keeps only the two roles Studio knows, and names them by their logical names', async () => {
    const s = build();
    const { session } = await s.signIn({ [s.idp.roleClaim]: [s.idp.adminRole, s.idp.developerRole, 'noise'] });
    expect((await s.me(session)).body.roles).toEqual(['admin', 'developer']);
  });
});

describe('when the identity provider refuses the return address', () => {
  const address = () => `http://127.0.0.1:${TEST_PORTS.studio}`;
  const SENTENCE = 'Register this address as a valid redirect URI for the Studio client:';

  it('shows the exact address and the one sentence when the provider sends the browser back with that error', async () => {
    const s = build();
    for (const query of ['error=invalid_redirect_uri', 'error=invalid_request&error_description=Invalid+parameter%3A+redirect_uri', 'error=invalid_request&error_description=Invalid%20redirect_uri']) {
      const { location, binding } = await s.start();
      const state = new URL(location).searchParams.get('state');
      const res = await s.call('get', `${s.cfg.callbackPath}?${query}&state=${state}`, { cookie: binding });
      expect([query, res.status]).toEqual([query, 400]);
      expect(res.text).toContain(`${SENTENCE} ${address()}${s.cfg.callbackPath}`);
      expect(res.text).not.toMatch(TOKEN_SHAPE);
    }
  });

  it('shows it when the token endpoint refuses the address', async () => {
    const s = build();
    s.idp.tokenRefusal = { error: 'invalid_grant', description: 'Incorrect redirect_uri' };
    const { res, session } = await s.signIn();
    expect(res.status).toBe(400);
    expect(session).toBeUndefined();
    expect(res.text).toContain(`${SENTENCE} ${address()}${s.cfg.callbackPath}`);
  });

  it('puts the address on every failed sign-in page, and says nothing of it for other refusals in the message itself', async () => {
    const s = build();
    s.idp.tokenStatus = 400;
    const failed = await s.signIn();
    expect(failed.res.text).toContain(`${address()}${s.cfg.callbackPath}`);
    expect(failed.res.text).not.toContain('did not accept Studio');
  });

  it('serves the address, the client id and the issuer host name for an installer, and nothing secret', async () => {
    const s = build();
    const res = await s.call('get', '/api/auth/setup-info');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ redirectUri: `${address()}${s.cfg.callbackPath}`, clientId: s.cfg.clientId, issuerHost: new URL(s.idp.issuer).hostname });
    expect(Object.keys(res.body).sort()).toEqual(['clientId', 'issuerHost', 'redirectUri']);
  });
});

describe('tickets for requests the browser makes by itself', () => {
  it('give one GET of exactly one address, once, for a short time', async () => {
    const s = build();
    const { session } = await s.signIn();
    const ask = (path: string, who = session) => s.call('post', '/api/auth/ticket', { session: who }).send({ path });
    const made = await ask('/projects/shop/events');
    expect(made.status).toBe(200);
    expect(made.body.seconds).toBe(s.cfg.ticketSeconds);
    const ticket = made.body.ticket as string;
    expect(ticket).toMatch(/^[\w-]{43}$/);
    // Another address, another method and no ticket do not work; the failed tries used the ticket up only when it was presented.
    expect((await s.call('get', `/api/projects?ticket=${ticket}`)).status).toBe(401);
    expect((await s.call('get', `/api/projects/shop/events?ticket=${ticket}`)).status).toBe(401);
    const second = (await ask('/projects')).body.ticket as string;
    expect((await s.call('get', `/api/projects?ticket=${second}`)).status).toBe(200);
    expect((await s.call('get', `/api/projects?ticket=${second}`)).status).toBe(401);
    // A ticket carries no weight for a request that changes something.
    const third = (await ask('/projects/x/cancel')).status;
    expect(third).toBe(400);
    const fourth = (await ask('/projects')).body.ticket as string;
    expect((await s.call('post', `/api/projects/x/cancel?ticket=${fourth}`).send({})).status).toBe(401);
    // Expired.
    const fifth = (await ask('/projects')).body.ticket as string;
    s.clock.now += (s.cfg.ticketSeconds + 1) * 1000;
    expect((await s.call('get', `/api/projects?ticket=${fifth}`)).status).toBe(401);
  });

  it('are given only to a signed-in person, and only for addresses that show information', async () => {
    const s = build();
    const { session } = await s.signIn();
    const none = await s.call('post', '/api/auth/ticket').send({ path: '/projects' });
    expect([none.status, none.body.code]).toEqual([401, 'LOGIN_REQUIRED']);
    for (const path of ['/health', '/auth/me', '/agent/hub/catalog', '/not-a-route', '/projects?ticket=x', '/projects?a=1&ticket=x', '/projects#x', 'projects', '', 5, null, '/projects '.repeat(200)]) {
      const res = await s.call('post', '/api/auth/ticket', { session }).send({ path });
      expect([path, res.status]).toEqual([path, 400]);
    }
    expect(s.auth.counts.tickets).toBe(0);
  });

  it('stop working with the session that asked for them', async () => {
    const s = build();
    const { session } = await s.signIn();
    const ticket = (await s.call('post', '/api/auth/ticket', { session }).send({ path: '/projects' })).body.ticket as string;
    await s.call('post', '/api/auth/logout', { session }).send({});
    expect((await s.call('get', `/api/projects?ticket=${ticket}`)).status).toBe(401);
  });

  it('are held in limited number, the oldest dropped first', async () => {
    const s = build();
    const { session } = await s.signIn();
    const made: string[] = [];
    for (let i = 0; i < s.cfg.maxTickets + 2; i++) made.push((await s.call('post', '/api/auth/ticket', { session }).send({ path: '/projects' })).body.ticket);
    expect(s.auth.counts.tickets).toBe(s.cfg.maxTickets);
    expect((await s.call('get', `/api/projects?ticket=${made[0]}`)).status).toBe(401);
    expect((await s.call('get', `/api/projects?ticket=${made.at(-1)}`)).status).toBe(200);
  });
});

describe('keys', () => {
  it('fetches the key list again for an unknown key id (a rotation), but not more often than the configured time', async () => {
    const s = build();
    expect((await s.signIn()).session).toBeDefined();
    const fetches = s.idp.keyListFetches;
    s.idp.rotate();
    // Too soon: the rotated key is not fetched, the sign-in is refused, and nothing is hammered.
    const soon = await s.signIn();
    expect(soon.session).toBeUndefined();
    expect(s.idp.keyListFetches).toBe(fetches);
    s.clock.now += (s.cfg.keysRefetchMinSeconds + 1) * 1000;
    const later = await s.signIn();
    expect(later.session).toBeDefined();
    expect(s.idp.keyListFetches).toBe(fetches + 1);
  });

  it('refuses a token signed with a key the provider no longer lists', async () => {
    const s = build();
    expect((await s.signIn()).session).toBeDefined();
    s.idp.rotate();
    s.clock.now += (s.cfg.keysCacheSeconds + 1) * 1000;
    const old = s.idp.sign(s.idp.claims(), { kid: 'key-1' });
    s.idp.accessSigner = () => old;
    expect((await s.signIn()).session).toBeUndefined();
  });
});

describe('when the identity provider cannot be reached', () => {
  it('answers 503 in plain words for everything except health, and starts no session', async () => {
    const s = build();
    s.idp.reachable = false;
    for (const url of ['/api/projects', '/api/auth/me', '/api/settings']) {
      const res = await s.call('get', url);
      expect([url, res.status, res.body.error]).toEqual([url, 503, 'Orkest-AI cannot reach the sign-in service.']);
    }
    expect((await s.call('get', '/api/auth/login')).status).toBe(503);
    expect((await s.call('get', '/api/health')).status).toBe(200);
  });

  it('lets a session work until its token runs out, never longer, and never from a cached identity afterwards', async () => {
    const s = build();
    const { session } = await s.signIn();
    s.idp.reachable = false;
    expect((await s.call('get', '/api/projects', { session })).status).toBe(200);
    s.clock.now += 250_000;
    expect((await s.call('get', '/api/projects', { session })).status).toBe(200);
    s.clock.now += 60_000;
    const down = await s.call('get', '/api/projects', { session });
    expect([down.status, down.body.error]).toEqual([503, 'Orkest-AI cannot reach the sign-in service.']);
    s.idp.reachable = true;
    s.clock.now += s.cfg.reachabilityCacheSeconds * 1000 + 1;
    expect((await s.call('get', '/api/projects', { session })).status).toBe(200);
  });
});

describe('the session', () => {
  it('renews the token before it runs out, and takes a role away when the provider no longer lists it', async () => {
    const s = build();
    const { session } = await s.signIn({ [s.idp.roleClaim]: [s.idp.adminRole] });
    expect((await s.me(session)).body.roles).toEqual(['admin']);
    s.idp.refreshClaims = { [s.idp.roleClaim]: [s.idp.developerRole] };
    s.clock.now += 250_000;
    expect((await s.me(session)).body.roles).toEqual(['developer']);
    expect(s.idp.tokenCalls.at(-1)?.grant_type).toBe('refresh_token');
  });

  it('ends the session at once when the renewal is refused, even before the token ran out', async () => {
    const s = build();
    const { session } = await s.signIn();
    s.idp.tokenStatus = 400;
    s.clock.now += 250_000;
    const res = await s.call('get', '/api/projects', { session });
    expect([res.status, res.body.code]).toEqual([401, 'LOGIN_REQUIRED']);
    s.idp.tokenStatus = 200;
    expect((await s.call('get', '/api/projects', { session })).status).toBe(401);
  });

  it('ends after being idle too long, and after its absolute age however busy', async () => {
    const s = build();
    const idle = (await s.signIn()).session;
    s.clock.now += (s.cfg.sessionIdleSeconds + 1) * 1000;
    expect((await s.me(idle)).status).toBe(401);

    const busy = (await s.signIn()).session;
    for (let waited = 0; waited < s.cfg.sessionAbsoluteSeconds; waited += 200) {
      s.clock.now += 200_000;
      const res = await s.me(busy);
      if (res.status !== 200) break;
    }
    expect((await s.me(busy)).status).toBe(401);
  });

  it('ends on logout: the old secret no longer works and the identity provider is told', async () => {
    const s = build();
    const { session } = await s.signIn();
    const out = await s.call('post', '/api/auth/logout', { session }).send({});
    expect(out.status).toBe(200);
    expect((await s.me(session)).status).toBe(401);
    expect((await s.call('get', '/api/projects', { session })).status).toBe(401);
  });

  it('never adopts a session secret the browser held or chose before the sign-in (no fixation)', async () => {
    const s = build();
    const planted = 'planted-by-an-attacker';
    const { location, binding } = await s.start();
    const res = await s.call('get', s.idp.authorize(location), { cookie: [binding as string, `orkest_session_${TEST_PORTS.studio}=${planted}`], session: planted });
    const claimed = await s.claim(s.claimOf(res));
    expect(claimed.body.session).not.toBe(planted);
    expect((await s.me(planted)).status).toBe(401);
    expect((await s.me(claimed.body.session)).status).toBe(200);
  });

  it('keeps two people apart', async () => {
    const s = build();
    const alice = (await s.signIn()).session;
    const bob = (await s.signIn({ preferred_username: 'bob', [s.idp.roleClaim]: [s.idp.adminRole] })).session;
    expect((await s.me(alice)).body).toMatchObject({ username: 'alice', roles: ['developer'] });
    expect((await s.me(bob)).body).toMatchObject({ username: 'bob', roles: ['admin'] });
  });

  it('caps sessions per person: a person over the cap loses their own oldest, never another person', async () => {
    const s = build();
    s.clock.now += 1000;
    const bob = (await s.signIn({ sub: 'sub-bob', preferred_username: 'bob' })).session;
    const alices: (string | undefined)[] = [];
    for (let i = 0; i < s.cfg.maxSessions + 2; i++) {
      s.clock.now += 1000;
      alices.push((await s.signIn({ sub: 'sub-alice' })).session);
    }
    expect(s.auth.counts.sessions).toBe(s.cfg.maxSessions + 1);
    expect((await s.me(alices[0])).status).toBe(401);
    expect((await s.me(alices[1])).status).toBe(401);
    expect((await s.me(alices.at(-1))).status).toBe(200);
    expect((await s.me(bob)).status).toBe(200);

    // Unfinished sign-ins: at the cap a new start is refused (429), and nobody already under way is pushed out.
    const starts = [];
    for (let i = 0; i < s.cfg.maxPendingLogins; i++) starts.push(await s.start());
    const over = await s.start();
    expect([over.res.status, over.res.body.error]).toEqual([429, 'Too many sign-in attempts at once. Try again in a minute.']);
    expect(s.auth.counts.pending).toBe(s.cfg.maxPendingLogins);
    expect((await s.call('get', s.idp.authorize(starts[0].location), { cookie: starts[0].binding })).status).toBe(302);
  });
});

describe('when sign-in is not set up', () => {
  it('starts, answers health, serves no data and no sign-in, and says which file to create and which address to register', async () => {
    env = makeEnv();
    // A fresh copy of the server: the test setup makes the shared stand-in act as an administrator, and this test judges the real one.
    vi.resetModules();
    const { createApp: create } = await import('../src/app.js');
    const { NotSetUpAuth, notSetUpMessage } = await import('../src/auth/service.js');
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const setup = { redirectUri: `http://127.0.0.1:${TEST_PORTS.studio}/some/callback`, clientId: 'a-client', issuerHost: 'identity.example.test' };
    const app = create({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, env: {}, auth: new NotSetUpAuth('The sign-in settings file (configuration/auth.json) was not found.', setup) });
    const get = (url: string) => request(app).get(url).set('Host', TEST_HOST);
    expect((await get('/api/health')).status).toBe(200);
    const message = notSetUpMessage(setup);
    expect(message).toContain('configuration/auth.local.json');
    expect(message).toContain('configuration/auth.example.json');
    expect(message).toContain(`Register this address as a valid redirect URI for the Studio client: ${setup.redirectUri}`);
    for (const url of ['/api/projects', '/api/settings', '/api/auth/me']) {
      const res = await get(url);
      expect([url, res.status, res.body.error]).toEqual([url, 503, message]);
    }
    expect((await get('/api/auth/login')).status).toBe(503);
    expect((await get('/api/auth/setup-info')).body).toEqual(setup);
  });
});

describe('a flood of sign-in starts', () => {
  it('cannot lock out someone who is already signing in: nobody young is dropped, a new start is refused with 429, and the rate is limited by a bucket', async () => {
    const s = build({ loginBucketCapacity: 100, maxPendingLogins: 5, minPendingAgeSeconds: 30 });
    const victim = await s.start();
    const back = s.idp.authorize(victim.location);
    const flood = [];
    for (let i = 0; i < 40; i++) flood.push((await s.call('get', '/api/auth/login')).status);
    // Only the free places were taken; the rest were refused, not given by pushing others out.
    expect(flood.filter((c) => c === 302)).toHaveLength(4);
    expect(flood.filter((c) => c === 429)).toHaveLength(36);
    expect(s.auth.counts.pending).toBe(5);
    const done = await s.call('get', back, { cookie: victim.binding });
    expect(done.status).toBe(302);
    expect(s.claimOf(done)).not.toBeNull();
  });

  it('keeps each pending sign-in by its own state, so a later start (anybody) never replaces an earlier one', async () => {
    const s = build({ maxPendingLogins: 10 });
    const first = await s.start();
    const second = await s.start();
    const a = await s.call('get', s.idp.authorize(first.location));
    const b = await s.call('get', s.idp.authorize(second.location));
    expect([a.status, b.status]).toEqual([302, 302]);
  });

  it('drops a pending sign-in only when it is older than the minimum age, and then only to make room', async () => {
    const s = build({ maxPendingLogins: 2, minPendingAgeSeconds: 30, loginBucketCapacity: 100 });
    const a = await s.start();
    await s.start();
    expect((await s.start()).res.status).toBe(429);
    s.clock.now += 31_000;
    const c = await s.start();
    expect(c.res.status).toBe(302);
    // The oldest made room; the one that was not old enough to drop is untouched.
    expect((await s.call('get', s.idp.authorize(a.location), { cookie: a.binding })).status).toBe(400);
    expect(s.auth.counts.pending).toBe(2);
  });

  it('is limited by a token bucket on the start route, refilling with time', async () => {
    const s = build({ loginBucketCapacity: 3, loginBucketRefillSeconds: 10, maxPendingLogins: 50 });
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await s.call('get', '/api/auth/login')).status);
    expect(codes).toEqual([302, 302, 302, 429, 429, 429]);
    s.clock.now += 10_000;
    expect((await s.call('get', '/api/auth/login')).status).toBe(302);
    expect((await s.call('get', '/api/auth/login')).status).toBe(429);
    s.clock.now += 100_000;
    // Never more than the capacity at once, however long it waited.
    const after = [];
    for (let i = 0; i < 5; i++) after.push((await s.call('get', '/api/auth/login')).status);
    expect(after).toEqual([302, 302, 302, 429, 429]);
  });
});

describe('tickets are for one exact request target', () => {
  it('the same path with another query, a missing query, an extra parameter, another order, a duplicate ticket, a trailing slash or another case is not accepted', async () => {
    const s = build();
    const { session } = await s.signIn();
    const ask = async (target: string) => (await s.call('post', '/api/auth/ticket', { session }).send({ path: target })).body.ticket as string;
    const target = '/projects/shop/file?path=docs%2Fa.md&x=1';
    const accepted = async (url: string) => (await s.call('get', url)).status !== 401;
    expect(await accepted(`/api${target}&ticket=${await ask(target)}`)).toBe(true);
    expect(await accepted(`/api/projects/shop/file?ticket=${await ask(target)}`)).toBe(false);
    expect(await accepted(`/api/projects/shop/file?path=..%2F..%2Fetc%2Fpasswd&x=1&ticket=${await ask(target)}`)).toBe(false);
    expect(await accepted(`/api/projects/shop/file?path=docs%2Fa.md&x=1&y=2&ticket=${await ask(target)}`)).toBe(false);
    expect(await accepted(`/api/projects/shop/file?x=1&path=docs%2Fa.md&ticket=${await ask(target)}`)).toBe(false);
    expect(await accepted(`/api/projects/shop/file/?path=docs%2Fa.md&x=1&ticket=${await ask(target)}`)).toBe(false);
    expect(await accepted(`/api/projects/shop/FILE?path=docs%2Fa.md&x=1&ticket=${await ask(target)}`)).toBe(false);
    const good = await ask(target);
    expect(await accepted(`/api${target}&ticket=garbage&ticket=${good}`)).toBe(false);
    // A request with two tickets is refused before any is looked at, so it spends none: the right address still works with it, once.
    expect(await accepted(`/api${target}&ticket=${good}`)).toBe(true);
    expect(await accepted(`/api${target}&ticket=${good}`)).toBe(false);
  });

  it('the ticket parameter may come anywhere in the query, and a ticket asked for with a ticket in its address is refused', async () => {
    const s = build();
    const { session } = await s.signIn();
    const ask = (target: string) => s.call('post', '/api/auth/ticket', { session }).send({ path: target });
    expect((await ask('/projects/shop/file?ticket=abc')).status).toBe(400);
    expect((await ask('/projects/shop/file?a=1&ticket=abc')).status).toBe(400);
    const t = (await ask('/projects/shop/file?a=1&b=2')).body.ticket as string;
    expect((await s.call('get', `/api/projects/shop/file?ticket=${t}&a=1&b=2`)).status).not.toBe(401);
    const u = (await ask('/projects/shop/file?a=1&b=2')).body.ticket as string;
    expect((await s.call('get', `/api/projects/shop/file?a=1&ticket=${u}&b=2`)).status).not.toBe(401);
  });
});

describe('live streams end with their session', () => {
  const events = (s: ReturnType<typeof build>, session: string) => async () => {
    const ticket = (await s.call('post', '/api/auth/ticket', { session }).send({ path: '/projects/shop/events' })).body.ticket as string;
    return ticket;
  };

  it('is told to end on logout, on expiry (idle or absolute), on eviction by the session cap, and when a renewal is refused', async () => {
    const s = build({ maxSessions: 2 });
    const watch = (session: string) => {
      const ended = vi.fn();
      const ref = (s.auth as unknown as { store: { keyOf(id: string): string } }).store.keyOf(session);
      s.auth.watch(ref, ended);
      return { ended, ref };
    };
    // logout
    const a = (await s.signIn()).session as string;
    const wa = watch(a);
    await s.call('post', '/api/auth/logout', { session: a }).send({});
    expect(wa.ended).toHaveBeenCalledTimes(1);
    expect(s.auth.isLive(wa.ref)).toBe(false);
    // idle expiry, noticed on the next look
    const b = (await s.signIn({ preferred_username: 'b' })).session as string;
    const wb = watch(b);
    s.clock.now += (s.cfg.sessionIdleSeconds + 1) * 1000;
    expect(s.auth.isLive(wb.ref)).toBe(false);
    expect(wb.ended).toHaveBeenCalledTimes(1);
    // eviction: three sessions with a cap of two
    const c = (await s.signIn({ sub: 'sub-c', preferred_username: 'c' })).session as string;
    const wc = watch(c);
    s.clock.now += 1000;
    await s.signIn({ sub: 'sub-c', preferred_username: 'c' });
    s.clock.now += 1000;
    await s.signIn({ sub: 'sub-c', preferred_username: 'c' });
    expect(wc.ended).toHaveBeenCalledTimes(1);
    // refused renewal
    const f = (await s.signIn({ preferred_username: 'f' })).session as string;
    const wf = watch(f);
    s.idp.tokenStatus = 400;
    s.clock.now += 250_000;
    await s.call('get', '/api/projects', { session: f });
    expect(wf.ended).toHaveBeenCalledTimes(1);
  });

  it('ends a real open stream on logout, and the person gets nothing sent after it', async () => {
    const s = build();
    env.store.create('shop', 'Shop', { engine: 'camunda7', engineVersion: '7.24.0' });
    const { session } = await s.signIn();
    const ticket = await events(s, session as string)();
    // The stream sends its headers with its first bytes: one event is already there, as it is for a real project.
    env.hub.append('shop', { type: 'message', id: 'early', role: 'assistant', text: 'HELLO', at: '2026-01-01T00:00:00Z' } as never);
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const srv = createServer(s.app);
      srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
    try {
      const port = (server.address() as { port: number }).port;
      const received: string[] = [];
      let ended = false;
      await new Promise<void>((resolve) => {
        const req = httpGet({ host: '127.0.0.1', port, path: `/api/projects/shop/events?ticket=${ticket}`, headers: { Host: TEST_HOST } }, (res) => {
          res.on('data', (c) => received.push(String(c)));
          res.on('end', () => { ended = true; });
          resolve();
        });
        req.on('error', () => undefined);
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(ended).toBe(false);
      await s.call('post', '/api/auth/logout', { session }).send({});
      await vi.waitFor(() => expect(ended).toBe(true));
      env.hub.append('shop', { type: 'message', id: 'late', role: 'assistant', text: 'SENT-AFTER-LOGOUT', at: '2026-01-01T00:00:00Z' } as never);
      await new Promise((r) => setTimeout(r, 100));
      expect(received.join('')).not.toContain('SENT-AFTER-LOGOUT');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('the identity provider is slow, silent or hostile', () => {
  it('lets no call wait past the deadline, even when the provider answers nothing; every waiting request shares one call', async () => {
    const s = build({ requestTimeoutSeconds: 1, reachabilityCacheSeconds: 5 });
    let calls = 0;
    // A provider that never answers, and a transport that does not honour the signal.
    const never = new Promise<never>(() => undefined);
    s.idp.transport = (() => {
      calls++;
      return never;
    }) as never;
    const reached = (s.auth as unknown as { keys: { transport: unknown } }).keys;
    reached.transport = s.idp.transport;
    const started = Date.now();
    const answers = await Promise.all(Array.from({ length: 20 }, () => s.call('get', '/api/projects')));
    expect(answers.every((a) => a.status === 503 && a.body.error === 'Orkest-AI cannot reach the sign-in service.')).toBe(true);
    expect(Date.now() - started).toBeLessThan(3500);
    // One call for all twenty requests, not twenty.
    expect(calls).toBe(1);
    // Then the answer is remembered: nobody waits at all.
    const before = Date.now();
    const quick = await s.call('get', '/api/projects');
    expect(quick.status).toBe(503);
    expect(Date.now() - before).toBeLessThan(500);
    expect(calls).toBe(1);
  });

  it('shares one discovery call and one key-list call among concurrent callers', async () => {
    const s = build();
    let discovery = 0;
    let keyList = 0;
    const inner = s.idp.transport;
    (s.auth as unknown as { keys: { transport: unknown } }).keys.transport = async (req: { url: string }) => {
      if (req.url.endsWith('openid-configuration')) discovery++;
      if (req.url.endsWith('/certs')) keyList++;
      await new Promise((r) => setTimeout(r, 30));
      return (inner as (r: unknown) => Promise<unknown>)(req);
    };
    await Promise.all(Array.from({ length: 15 }, () => s.call('get', '/api/auth/me')));
    expect(discovery).toBe(1);
    const jwks = (s.auth as unknown as { keys: { key(kid: string): Promise<unknown> } }).keys;
    await Promise.all(Array.from({ length: 15 }, () => jwks.key('key-1')));
    expect(keyList).toBe(1);
  });

  it('refuses discovery endpoints that carry a user name or password, or sit on another site, and keeps the normalised address', async () => {
    const s = build();
    const inner = s.idp.transport;
    const bend = (change: (doc: Record<string, unknown>) => void) => {
      (s.auth as unknown as { keys: { transport: unknown; discovered: unknown; failedAt: unknown } }).keys.discovered = null;
      (s.auth as unknown as { keys: { transport: unknown; discovered: unknown; failedAt: unknown } }).keys.failedAt = null;
      (s.auth as unknown as { keys: { transport: unknown } }).keys.transport = async (req: { url: string }) => {
        const res = (await (inner as (r: unknown) => Promise<{ status: number; body: string }>)(req));
        if (!req.url.endsWith('openid-configuration')) return res;
        const doc = JSON.parse(res.body) as Record<string, unknown>;
        change(doc);
        return { status: 200, body: JSON.stringify(doc) };
      };
    };
    const origin = new URL(s.idp.issuer).origin;
    bend((d) => { d.token_endpoint = origin.replace('://', '://user:pass@') + '/token'; });
    expect((await s.call('get', '/api/auth/login')).status).toBe(503);
    bend((d) => { d.jwks_uri = 'https://elsewhere.example.test/certs'; });
    expect((await s.call('get', '/api/auth/login')).status).toBe(503);
    bend((d) => { d.authorization_endpoint = `${origin}/auth/../auth`; });
    const ok = await s.call('get', '/api/auth/login');
    expect(ok.status).toBe(302);
    expect(String(ok.headers.location)).toContain(`${origin}/auth?`);
  });
});

describe('what a browser is told when sign-in is not set up', () => {
  it('is a plain message with no file or key names, and the reason stays in the Studio window', async () => {
    env = makeEnv();
    vi.resetModules();
    const { createApp: create } = await import('../src/app.js');
    const { NotSetUpAuth } = await import('../src/auth/service.js');
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    const reason = 'The sign-in setting "issuer" is wrong in configuration/auth.local.json: SECRET-KEY-NAME-HERE.';
    const app = create({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, env: {}, auth: new NotSetUpAuth(reason) });
    for (const url of ['/api/auth/me', '/api/auth/login', '/api/projects']) {
      const res = await request(app).get(url).set('Host', TEST_HOST);
      expect([url, res.status]).toEqual([url, 503]);
      expect(JSON.stringify(res.body)).not.toContain('SECRET-KEY-NAME-HERE');
      expect(JSON.stringify(res.body)).not.toContain('issuer');
      expect(res.body).not.toHaveProperty('detail');
    }
    expect((await request(app).get('/auth/callback').set('Host', TEST_HOST)).text).not.toContain('SECRET-KEY-NAME-HERE');
    expect((new NotSetUpAuth(reason)).problem).toBe(reason);
  });
});

describe('what the verifier refuses', () => {
  const refused = (name: string, bend: (idp: FakeIdp) => void, config: Parameters<typeof build>[0] = {}) =>
    it(`does not sign anyone in with ${name}`, async () => {
      const s = build(config);
      bend(s.idp);
      const { session, res } = await s.signIn();
      expect(session).toBeUndefined();
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.text).not.toMatch(TOKEN_SHAPE);
    });
  refused('a token that lives longer than the site allows', (i) => (i.tamper = (c) => ({ ...c, exp: Math.floor(i.clock() / 1000) + 100_000 })));
  refused('an expiry that is not a number', (i) => (i.tamper = (c) => ({ ...c, exp: '9999999999' })));
  refused('an expiry that is not finite', (i) => (i.accessSigner = (c) => i.sign({ ...c, exp: 1e999 })));
  refused('an expiry before the token began', (i) => (i.tamper = (c) => ({ ...c, iat: Math.floor(i.clock() / 1000), exp: Math.floor(i.clock() / 1000) - 5 })));
  refused('a not-before that is not a number', (i) => (i.tamper = (c) => ({ ...c, nbf: 'soon' })));
  refused('an issue time in the future', (i) => (i.tamper = (c) => ({ ...c, iat: Math.floor(i.clock() / 1000) + 5000 })));
  refused('a user name with a control character', (i) => (i.tamper = (c) => ({ ...c, preferred_username: 'ali\nce' })));
  refused('a user name that is too long', (i) => (i.tamper = (c) => ({ ...c, preferred_username: 'a'.repeat(41) })));
  refused('a user name with no letter or digit', (i) => (i.tamper = (c) => ({ ...c, preferred_username: '---' })));
  refused('a user name that is only spaces', (i) => (i.tamper = (c) => ({ ...c, preferred_username: '   ' })));
  refused('no subject', (i) => (i.tamper = (c) => { const { sub: _drop, ...rest } = c; return rest; }));
  refused('a subject that is not text', (i) => (i.tamper = (c) => ({ ...c, sub: 42 })));
  refused('a subject with a control character', (i) => (i.tamper = (c) => ({ ...c, sub: 'a\u0000b' })));

  it('keeps a session for the same person: a renewal for another subject ends it', async () => {
    const s = build();
    const { session } = await s.signIn();
    s.idp.refreshClaims = { sub: 'someone-else' };
    s.clock.now += 250_000;
    const res = await s.call('get', '/api/projects', { session });
    expect([res.status, res.body.code]).toEqual([401, 'LOGIN_REQUIRED']);
  });

  it('shows the subject next to the user name, which stays the name approvals are recorded under', async () => {
    const s = build();
    const { session } = await s.signIn({ preferred_username: 'carol', sub: 'stable-id-1' });
    expect((await s.me(session)).body).toMatchObject({ subject: 'stable-id-1', username: 'carol' });
  });
});

describe('the access token for Studio\'s own calls as the signed-in person', () => {
  it('is the verified, unexpired token of a live session, for a request or a session secret, and null for anything else', async () => {
    const s = build();
    const { session } = await s.signIn();
    const token = await s.auth.accessTokenFor(session as string);
    expect(token).toMatch(TOKEN_SHAPE);
    const fake = { headers: { [SESSION_HEADER]: session } } as never;
    expect(await s.auth.accessTokenFor(fake)).toBe(token);
    for (const nothing of ['', 'nope', undefined as never, { headers: {} } as never, { headers: { cookie: `x=${session}` } } as never]) {
      expect(await s.auth.accessTokenFor(nothing)).toBeNull();
    }
    // It is renewed when close to its end, and is never one that has run out.
    s.clock.now += 250_000;
    const renewed = await s.auth.accessTokenFor(session as string);
    expect(renewed).toMatch(TOKEN_SHAPE);
    expect(renewed).not.toBe(token);
    s.idp.reachable = false;
    s.clock.now += 400_000;
    expect(await s.auth.accessTokenFor(session as string)).toBeNull();
  });

  it('is null after logout, and is in no serialisation or printout of the service, a session or a response', async () => {
    const s = build();
    const { session } = await s.signIn();
    const token = (await s.auth.accessTokenFor(session as string)) as string;
    const store = (s.auth as unknown as { store: { sessions: Map<string, unknown> } }).store;
    const held = [...store.sessions.values()][0];
    expect(JSON.stringify(held)).not.toContain(token);
    expect(JSON.stringify(s.auth.counts)).not.toContain(token);
    expect(String(Object.values(held as object))).not.toContain(token);
    const me = await s.me(session);
    expect(JSON.stringify([me.body, me.headers])).not.toContain(token);
    await s.call('post', '/api/auth/logout', { session }).send({});
    expect(await s.auth.accessTokenFor(session as string)).toBeNull();
  });
});

describe('the real transport', () => {
  it('ends a provider that sends a byte now and then at the absolute deadline, with or without a signal of its own', async () => {
    const { realTransport, send } = await import('../src/auth/http.js');
    const server = createServer((_req, res) => {
      res.writeHead(200);
      const drip = setInterval(() => res.write('x'), 200);
      res.on('close', () => clearInterval(drip));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
      const transport = realTransport({ caFile: null, requestTimeoutSeconds: 1 });
      const started = Date.now();
      await expect(transport({ url, method: 'GET' })).rejects.toBeDefined();
      expect(Date.now() - started).toBeLessThan(2500);
      const second = Date.now();
      await expect(send(transport, { url, method: 'GET' }, 1)).rejects.toMatchObject({ code: 'UNREACHABLE' });
      expect(Date.now() - second).toBeLessThan(2500);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('when the desktop app started Studio (the browser only completes the sign-in)', () => {
  const claimsGiven = () => {
    const given: string[] = [];
    return { given, give: (code: string) => (given.push(code), true) };
  };

  it('gives the claim code to the app and shows the browser a plain page, never the code', async () => {
    const { given, give } = claimsGiven();
    const s = build({}, { desktopHandoff: give });
    const { location } = await s.start();
    const done = await request(s.app).get(s.idp.authorize(location)).set('Host', TEST_HOST);
    expect(done.status).toBe(200);
    expect(done.headers.location).toBeUndefined();
    expect(done.headers['set-cookie']).toBeUndefined();
    expect(done.text).toContain('You are signed in');
    expect(done.headers['content-security-policy']).toMatch(/default-src 'none'; style-src 'sha256-[\w+/=]+'/);
    expect(given).toHaveLength(1);
    expect(done.text).not.toContain(given[0]);
    expect(JSON.stringify(done.headers)).not.toContain(given[0]);
    // The app's window trades the code for the session, once.
    const session = (await s.claim(given[0])).body.session as string;
    expect(session).toMatch(/^[\w-]{43}$/);
    expect((await s.me(session)).status).toBe(200);
    expect((await s.claim(given[0])).status).toBe(400);
  });

  it('keeps nothing and asks the person to open the app when the app cannot be reached', async () => {
    const s = build({}, { desktopHandoff: () => false });
    const { location } = await s.start();
    const done = await request(s.app).get(s.idp.authorize(location)).set('Host', TEST_HOST);
    expect(done.status).toBe(503);
    expect(done.text).toContain('Open Orkest AI and press Sign in again');
    expect(s.auth.counts.sessions).toBe(0);
    expect(s.auth.counts.claims).toBe(0);
  });

  it('refuses a replayed or altered return address, and two quick sign-ins each get their own code', async () => {
    const { given, give } = claimsGiven();
    const s = build({}, { desktopHandoff: give });
    const first = await s.start();
    const second = await s.start();
    const backFirst = s.idp.authorize(first.location);
    const backSecond = s.idp.authorize(second.location);
    expect((await request(s.app).get(backFirst).set('Host', TEST_HOST)).status).toBe(200);
    expect((await request(s.app).get(backSecond).set('Host', TEST_HOST)).status).toBe(200);
    expect((await request(s.app).get(backFirst).set('Host', TEST_HOST)).status).toBe(400);
    expect(given).toHaveLength(2);
    expect(given[0]).not.toBe(given[1]);
    expect((await s.claim(given[0])).status).toBe(200);
    expect((await s.claim(given[1])).status).toBe(200);
  });

  it('keeps the normal redirect when there is no desktop hand-over', async () => {
    const s = build();
    const { res } = await s.signIn();
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(new RegExp(`#${CLAIM_FRAGMENT_KEY}=`));
  });
});
