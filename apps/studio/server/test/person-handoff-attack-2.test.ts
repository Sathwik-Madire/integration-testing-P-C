import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { createApp as CreateApp } from '../src/app.js';
import type { PersonProof as Proof } from '../src/person.js';
import { HANDOFF_PREFIX, HANDOFF_VALUE, HANDOFF_VARIABLE, handoffShow } from '../src/person-handoff.js';
import { Runner } from '../src/runner.js';
import { agentHeadersFor, TEST_AGENT_TOKENS } from './agent-test-secret.js';
import { checkNothing, claudeSettings, fakeAuth, fakeSpawn, makeEnv, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

/**
 * Attack set 2 on the hand-over of the one-time link, through the REAL routes and the REAL rule (a fresh copy of the server, as person.test.ts does): what a
 * program or a web page on this computer can do with /person/link and /person/open while Studio hands its code to the desktop app instead of a terminal.
 * Set 1 (person-handoff-attack-1.test.ts) attacked what may be written; this one attacks who may ask for it and how often.
 */
let createApp: typeof CreateApp;
let person: typeof import('../src/person.js');
beforeAll(async () => {
  vi.resetModules();
  ({ createApp } = await import('../src/app.js'));
  person = await import('../src/person.js');
});

let env: TestEnv;
afterEach(() => env?.cleanup());

function build() {
  env = makeEnv();
  const pipe: string[] = [];
  let at = 0;
  const show = handoffShow({ env: { [HANDOFF_VARIABLE]: HANDOFF_VALUE }, isPipe: () => true, write: (line) => void pipe.push(line) });
  const proof: Proof = new person.PersonProof(TEST_ORIGIN, show, () => at);
  const spawned = fakeSpawn([{ lines: [], hold: true }]);
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
  const app = createApp({
    cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => s, checkDocuments: checkNothing, detectInstalls: () => [], keyWriter: { save: async () => {}, remove: async () => {} },
    env: {}, person: proof, auth: fakeAuth(), agentTokens: TEST_AGENT_TOKENS,
  });
  const send = (method: 'get' | 'post', url: string, headers: Record<string, string | undefined> = {}) => {
    let r = request(app)[method](url).set('Host', TEST_HOST).set(agentHeadersFor(url));
    for (const [name, value] of Object.entries(headers)) if (value !== undefined) r = r.set(name, value);
    return r;
  };
  const code = () => /^\S+ (\S+)$/.exec(pipe.at(-1)?.trim() ?? '')?.[1] ?? '';
  return { app, proof, send, pipe, code, tick: (ms: number) => void (at += ms) };
}

describe('attack 2: who may ask Studio to hand a link to the app', () => {
  // `localhost` and `127.0.0.1` are both Studio's own loopback names, so a page on either is Studio's page and is allowed; every other name or port is refused.
  it('refuses a web page or a program with a foreign, missing, null or look-alike Origin, and writes nothing to the pipe', async () => {
    const s = build();
    const origins: (string | undefined)[] = [
      'http://evil.example', 'https://evil.example', 'null', '', undefined, 'http://127.0.0.1:4101', 'http://127.0.0.1', 'https://127.0.0.1:4100',
      `${TEST_ORIGIN}.evil.example`, `${TEST_ORIGIN}/`, `${TEST_ORIGIN}@evil.example`, `http://evil.example#${TEST_ORIGIN}`, TEST_ORIGIN.toUpperCase(),
    ];
    for (const origin of origins) {
      for (const url of ['/api/person/link', '/api/person/open']) {
        const res = await s.send('post', url, { Origin: origin, 'Content-Type': 'application/json' }).send({ code: 'x' });
        expect(res.status, `${url} with Origin ${JSON.stringify(origin)}`).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
      }
    }
    expect(s.pipe).toEqual([]);
  });

  it('refuses a rebinding name in the Host header even with Studio’s own Origin', async () => {
    const s = build();
    for (const host of ['evil.example', 'evil.example:4100', `${TEST_HOST}.evil.example`, '127.0.0.1:4101', `127.0.0.1:4100,evil.example`, '']) {
      const res = await request(s.app).post('/api/person/link').set('Host', host).set('Origin', TEST_ORIGIN).send({});
      expect(res.status, JSON.stringify(host)).toBeGreaterThanOrEqual(400);
    }
    expect(s.pipe).toEqual([]);
  });

  it('answers the right caller with a yes or no only, never the code, and with no cache or cookie', async () => {
    const s = build();
    const res = await s.send('post', '/api/person/link', { Origin: TEST_ORIGIN }).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ shown: true });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(JSON.stringify(res.body) + JSON.stringify(res.headers)).not.toContain(s.code());
    expect(s.code().length).toBeGreaterThan(20);
  });
});

describe('attack 2: how often, and what a guesser gets', () => {
  it('writes one line for three hundred quick requests, and the same still-unused code again after the window', async () => {
    const s = build();
    const answers = await Promise.all(Array.from({ length: 300 }, () => s.send('post', '/api/person/link', { Origin: TEST_ORIGIN }).send({})));
    expect(answers.every((r) => r.status === 200 && r.body.shown === true)).toBe(true);
    expect(s.pipe).toHaveLength(1);
    s.tick(3_001);
    await s.send('post', '/api/person/link', { Origin: TEST_ORIGIN }).send({});
    expect(s.pipe).toHaveLength(2);
    expect(s.pipe[1]).toBe(s.pipe[0]);
    expect(s.pipe[0]).toMatch(new RegExp(`^\\n${HANDOFF_PREFIX} [\\w-]{20,128}\\n$`));
  });

  it('gives a guesser nothing: two hundred wrong or odd codes all fail, and the real code still works once afterwards', async () => {
    const s = build();
    await s.send('post', '/api/person/link', { Origin: TEST_ORIGIN }).send({});
    const real = s.code();
    const guesses: unknown[] = [
      '', ' ', real.toUpperCase(), real.toLowerCase() === real ? `${real}x` : real.toLowerCase(), real.slice(1), `${real} `, ` ${real}`, `${real}\n`, [real], { code: real }, 12, true, null,
      ...Array.from({ length: 190 }, (_, n) => `guess-${n}-${'a'.repeat(30)}`.slice(0, real.length)),
    ];
    for (const guess of guesses) {
      const res = await s.send('post', '/api/person/open', { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' }).send({ code: guess });
      expect(res.status, JSON.stringify(guess)).toBe(401);
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.body.error).toBe(person.USED_LINK);
    }
    const good = await s.send('post', '/api/person/open', { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' }).send({ code: real });
    expect(good.status).toBe(200);
    const replay = await s.send('post', '/api/person/open', { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' }).send({ code: real });
    expect(replay.status).toBe(401);
  });

  it('answers a broken, empty or oddly shaped body with a client error and never a crash', async () => {
    const s = build();
    await s.send('post', '/api/person/link', { Origin: TEST_ORIGIN }).send({});
    for (const body of ['not json', '{"code":', '[]', 'null', '"a"', '{"code":{"$ne":null}}', '{"__proto__":{"code":"x"}}', '', 'x'.repeat(500_000)]) {
      const res = await s.send('post', '/api/person/open', { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' }).send(body);
      expect(res.status, body.slice(0, 30)).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    }
    // And the code is still there for the real page.
    const good = await s.send('post', '/api/person/open', { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' }).send({ code: s.code() });
    expect(good.status).toBe(200);
  });
});

describe('attack 2: what a signed-in page keeps', () => {
  async function opened() {
    const s = build();
    await s.send('post', '/api/person/link', { Origin: TEST_ORIGIN }).send({});
    const res = await s.send('post', '/api/person/open', { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' }).send({ code: s.code() });
    const cookieLine = String(res.headers['set-cookie']?.[0] ?? '');
    return { s, res, cookieLine, cookie: cookieLine.split(';')[0], header: res.body.header as string };
  }

  it('sets a cookie no script can read, that no other site sends, and keeps the second secret out of it', async () => {
    const { cookieLine, cookie, header } = await opened();
    expect(cookieLine).toMatch(/HttpOnly/);
    expect(cookieLine).toMatch(/SameSite=Strict/);
    expect(cookieLine).toMatch(/Path=\/api/);
    expect(cookie).not.toContain(header);
    expect(header.length).toBeGreaterThan(30);
  });

  it('counts a person as proven only with the cookie AND its header together', async () => {
    const { s, cookie, header } = await opened();
    const proven = async (headers: Record<string, string | undefined>) => (await s.send('get', '/api/person', { Origin: TEST_ORIGIN, ...headers })).body.proven;
    expect(await proven({ Cookie: cookie, 'X-Orkest-Person': header })).toBe(true);
    expect(await proven({ Cookie: cookie })).toBe(false);
    expect(await proven({ 'X-Orkest-Person': header })).toBe(false);
    expect(await proven({ Cookie: `${cookie}x`, 'X-Orkest-Person': header })).toBe(false);
    expect(await proven({ Cookie: cookie, 'X-Orkest-Person': `${header}x` })).toBe(false);
    expect(await proven({ Cookie: cookie, 'X-Orkest-Person': header.toUpperCase() })).toBe(false);
    // A look-alike cookie name, and a planted cookie of the same name before the real one.
    expect(await proven({ Cookie: cookie.replace('orkest_person_', 'orkest_person_x'), 'X-Orkest-Person': header })).toBe(false);
    const name = cookie.split('=')[0];
    expect(await proven({ Cookie: `${name}=planted; ${cookie}`, 'X-Orkest-Person': header })).toBe(true);
    expect(await proven({ Cookie: `${name}=planted`, 'X-Orkest-Person': header })).toBe(false);
  });

  it('keeps a page that traded one link signed in when another link is asked for and traded: they are separate, and the first one is never replayed', async () => {
    const { s, cookie, header, res } = await opened();
    expect(res.status).toBe(200);
    s.tick(5_000);
    // After the first code was used, asking again makes a different one; the first browser keeps its own pair.
    await s.send('post', '/api/person/link', { Origin: TEST_ORIGIN }).send({});
    expect(s.pipe).toHaveLength(2);
    expect(s.pipe[1]).not.toBe(s.pipe[0]);
    const again = await s.send('post', '/api/person/open', { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' }).send({ code: s.code() });
    expect(again.status).toBe(200);
    expect(again.body.header).not.toBe(header);
    const first = await s.send('get', '/api/person', { Origin: TEST_ORIGIN, Cookie: cookie, 'X-Orkest-Person': header });
    expect(first.body.proven).toBe(true);
  });
});
