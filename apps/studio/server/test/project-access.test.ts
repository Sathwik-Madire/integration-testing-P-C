// Audits DEPL-01 and STUDIO-03: a project is for its creator, the members they add and administrators. Anyone else gets "no such project", on every route that has a
// project in its address, and does not see it in the list. A project made before the creator was recorded stays open until an administrator claims it.
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { asActor } from '../src/auth/actor.js';
import type { SessionUser } from '../src/auth/service.js';
import { Runner } from '../src/runner.js';
import { canAccessProject } from '../src/projects.js';
import { checkNothing, claudeSettings, ev, fakeAuth, fakeSpawn, makeEnv, TEST_ADMIN, TEST_HOST, TEST_ORIGIN, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const person = (username: string): SessionUser => ({ subject: `sub-${username}`, username, email: null, name: null, roles: ['developer'], expiresAt: Number.MAX_SAFE_INTEGER });
const ALICE = person('alice');
const BOB = person('bob');
const CAROL = person('carol');

/** One store and folder, one server per person: the same projects seen by different people. */
function world() {
  env = makeEnv();
  const serverFor = (user: SessionUser) => {
    const spawned = fakeSpawn([{ lines: [ev.result()] }]);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => s, env: {}, auth: fakeAuth(user), detectInstalls: () => [], checkDocuments: checkNothing });
    return (method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string) => {
      const r = request(app)[method](url).set('Host', TEST_HOST);
      if (method !== 'get') r.set('Origin', TEST_ORIGIN);
      return r;
    };
  };
  // Created while alice is the signed-in person, as a request of hers would.
  asActor(ALICE.username, () => env.store.create('shop', 'Shop', { engine: 'camunda7', engineVersion: '7.24.0' }));
  return { as: { alice: serverFor(ALICE), bob: serverFor(BOB), carol: serverFor(CAROL), admin: serverFor(TEST_ADMIN) } };
}

describe('canAccessProject', () => {
  it('lets in an administrator, the creator, a member (any letter case), and everyone for a project with no creator', () => {
    const meta = { createdBy: 'Alice', members: ['Bob'] };
    expect(canAccessProject(meta, 'alice', false)).toBe(true);
    expect(canAccessProject(meta, 'BOB', false)).toBe(true);
    expect(canAccessProject(meta, 'carol', false)).toBe(false);
    expect(canAccessProject(meta, 'carol', true)).toBe(true);
    expect(canAccessProject({}, 'carol', false)).toBe(true);
    expect(canAccessProject({ createdBy: null, members: [] }, 'carol', false)).toBe(true);
  });
});

describe('a project of one person', () => {
  it('records its creator when it is created in a signed-in request', () => {
    const w = world();
    void w;
    expect(env.store.get('shop').createdBy).toBe('alice');
    expect(env.store.get('shop').members).toEqual([]);
  });

  it('is opened by its creator and an administrator, and looks like no project to anyone else', async () => {
    const w = world();
    expect((await w.as.alice('get', '/api/projects/shop')).status).toBe(200);
    expect((await w.as.admin('get', '/api/projects/shop')).status).toBe(200);
    const res = await w.as.carol('get', '/api/projects/shop');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Unknown project.');
    // exactly like a project that does not exist
    const missing = await w.as.carol('get', '/api/projects/not-there');
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe(res.body.error);
  });

  it('is not listed for anyone else', async () => {
    const w = world();
    asActor('bob', () => env.store.create('bobs', 'Bobs', { engine: 'camunda7', engineVersion: '7.24.0' }));
    const slugs = async (who: keyof typeof w.as) => ((await w.as[who]('get', '/api/projects')).body as { slug: string }[]).map((p) => p.slug).sort();
    expect(await slugs('alice')).toEqual(['shop']);
    expect(await slugs('bob')).toEqual(['bobs']);
    expect(await slugs('carol')).toEqual([]);
    expect(await slugs('admin')).toEqual(['bobs', 'shop']);
  });

  it('is closed on every route with a project in its address, in any spelling', async () => {
    const w = world();
    const routes: ['get' | 'post' | 'put' | 'patch' | 'delete', string][] = [
      ['get', '/api/projects/shop/required-env'], ['get', '/api/projects/shop/tree'], ['get', '/api/projects/shop/file?path=x'], ['get', '/api/projects/shop/cost'],
      ['post', '/api/projects/shop/messages'], ['post', '/api/projects/shop/cancel'], ['get', '/api/projects/shop/members'],
      ['put', '/api/projects/shop/members'], ['get', '/api/projects/shop/permissions'], ['get', '/api/projects/shop/code.zip'],
    ];
    for (const [method, url] of routes) {
      for (const spelled of [url, url.replace('/shop', '/%73hop')]) {
        const res = await w.as.carol(method, spelled);
        expect([method, spelled, res.status, res.body?.error]).toEqual([method, spelled, 404, 'Unknown project.']);
      }
    }
  });

  it('is opened by a member the creator adds, and closed again when the member is removed', async () => {
    const w = world();
    const added = await w.as.alice('put', '/api/projects/shop/members').send({ members: ['bob'] });
    expect(added.status).toBe(200);
    expect(added.body).toEqual({ createdBy: 'alice', members: ['bob'], open: false });
    expect((await w.as.bob('get', '/api/projects/shop')).status).toBe(200);
    expect(((await w.as.bob('get', '/api/projects')).body as unknown[]).length).toBe(1);
    expect((await w.as.carol('get', '/api/projects/shop')).status).toBe(404);
    await w.as.alice('put', '/api/projects/shop/members').send({ members: [] });
    expect((await w.as.bob('get', '/api/projects/shop')).status).toBe(404);
  });

  it('can be changed only by its creator or an administrator, never by a member', async () => {
    const w = world();
    await w.as.alice('put', '/api/projects/shop/members').send({ members: ['bob'] });
    const byMember = await w.as.bob('put', '/api/projects/shop/members').send({ members: ['bob', 'carol'] });
    expect(byMember.status).toBe(403);
    expect(env.store.get('shop').members).toEqual(['bob']);
    expect((await w.as.admin('put', '/api/projects/shop/members').send({ members: ['bob', 'carol'] })).status).toBe(200);
    expect(env.store.get('shop').members).toEqual(['bob', 'carol']);
    expect(env.store.get('shop').createdBy).toBe('alice');
  });

  it('keeps the member list clean: no creator in it, no repeats, no odd names, a limit', async () => {
    const w = world();
    const ok = await w.as.alice('put', '/api/projects/shop/members').send({ members: ['Bob', 'bob', ' alice ', 'dave@example.org'] });
    expect(ok.body.members).toEqual(['Bob', 'dave@example.org']);
    for (const members of ['bob', [1], ['a b'], ['../x'], ['x;y'], Array.from({ length: 51 }, (_, i) => `u${i}`), [''], ['-start']]) {
      expect((await w.as.alice('put', '/api/projects/shop/members').send({ members })).status, JSON.stringify(members)).toBe(400);
    }
  });
});

describe('a project with no creator (made before this was recorded)', () => {
  it('stays open to every signed-in person, cannot be changed by a developer, and is claimed by an administrator', async () => {
    const w = world();
    env.store.create('old', 'Old', { engine: 'camunda7', engineVersion: '7.24.0' });
    expect(env.store.get('old').createdBy).toBeNull();
    expect((await w.as.carol('get', '/api/projects/old')).status).toBe(200);
    expect((await w.as.carol('get', '/api/projects/old/members')).body).toEqual({ createdBy: null, members: [], open: true });
    expect((await w.as.carol('put', '/api/projects/old/members').send({ members: ['carol'] })).status).toBe(403);
    const claimed = await w.as.admin('put', '/api/projects/old/members').send({ members: ['bob'] });
    expect(claimed.body).toEqual({ createdBy: 'test-admin', members: ['bob'], open: false });
    expect((await w.as.carol('get', '/api/projects/old')).status).toBe(404);
    expect((await w.as.bob('get', '/api/projects/old')).status).toBe(200);
  });

  it('is what an older project record without the new fields looks like', async () => {
    const w = world();
    env.store.update('shop', { createdBy: undefined, members: undefined });
    expect((await w.as.carol('get', '/api/projects/shop')).status).toBe(200);
  });
});

describe('a project made through the API', () => {
  it('records the signed-in person as its creator', async () => {
    const w = world();
    const res = await w.as.carol('post', '/api/projects').field('name', 'Carols App').attach('files', Buffer.from('# BRD\n'), 'brd.md');
    expect(res.status).toBeLessThan(300);
    const made = env.store.list().find((p) => p.name === 'Carols App')!;
    expect(made.createdBy).toBe('carol');
    expect((await w.as.bob('get', `/api/projects/${made.slug}`)).status).toBe(404);
  });
});
