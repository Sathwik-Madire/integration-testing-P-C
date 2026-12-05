import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { DocumentReport } from '../../shared/types.js';
import type { AgentAdapter } from '../src/agents/types.js';
import { createApp } from '../src/app.js';
import { OrganizationStore } from '../src/org-library.js';
import { Runner, SCOPE_REMINDER, STUDIO_STYLE, studioStyle } from '../src/runner.js';
import { claudeSettings, fakeSpawn, makeEnv, settle, type FakeRun, type TestEnv, TEST_HOST, TEST_ORIGIN } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const HOST = TEST_HOST;
const ORIGIN = TEST_ORIGIN;

const libraryFor = (e: TestEnv) => new OrganizationStore(path.join(e.root, 'studio-home', 'organization'), { maxFiles: e.cfg.maxLibraryFiles, maxFileBytes: e.cfg.maxFileBytes });

/** Judges by file name: `macro` blocks, `poem` warns, the rest are fine. */
const judge = async (files: { name: string }[]): Promise<DocumentReport[]> =>
  files.map((f) => ({
    name: f.name, looksLikeBrd: null,
    verdict: f.name.startsWith('macro') ? 'block' : f.name.startsWith('poem') ? 'warn' : 'ok',
    findings: f.name.startsWith('macro')
      ? [{ id: 'office-macro-or-embedded', severity: 'block', message: 'This Word file contains a macro.' }]
      : f.name.startsWith('poem') ? [{ id: 'pii-email', severity: 'warn', message: 'Contains an email address.' }] : [],
  }));

describe('the Organization Artifacts library over the API', () => {
  function build() {
    env = makeEnv();
    const library = libraryFor(env);
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings, undefined, undefined, library);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: judge, library });
    return {
      library,
      get: (url: string) => request(app).get(url).set('Host', HOST),
      post: (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN),
      del: (url: string) => request(app).delete(url).set('Host', HOST).set('Origin', ORIGIN),
      put: (url: string) => request(app).put(url).set('Host', HOST).set('Origin', ORIGIN),
    };
  }
  const upload = (post: ReturnType<typeof build>['post'], group: string, files: [string, string][], paths?: string[], acknowledged: string[] = []) => {
    const req = post(`/api/organization/${group}`);
    files.forEach(([name, body], i) => {
      req.attach('files', Buffer.from(body), name);
      if (paths) req.field('paths', paths[i]);
    });
    acknowledged.forEach((a) => req.field('acknowledged', a));
    return req;
  };
  const names = (body: { groups: { id: string; files: { name: string }[] }[] }, group: string) => body.groups.find((g) => g.id === group)!.files.map((f) => f.name);

  it('lists the three groups, empty at first', async () => {
    const { get } = build();
    const res = await get('/api/organization');
    expect(res.status).toBe(200);
    expect(res.body.groups.map((g: { id: string }) => g.id)).toEqual(['backend-skills', 'frontend', 'rules']);
  });

  it('stores a file in each group and lists them again on the next request', async () => {
    const { post, get } = build();
    for (const [group, file] of [['backend-skills', 'style.md'], ['frontend', 'brand.css'], ['rules', 'naming.md']] as const) {
      expect((await upload(post, group, [[file, 'x']])).status).toBe(201);
    }
    const res = await get('/api/organization');
    expect(names(res.body, 'backend-skills')).toEqual(['style.md']);
    expect(names(res.body, 'frontend')).toEqual(['brand.css']);
    expect(names(res.body, 'rules')).toEqual(['naming.md']);
    expect(res.body.groups[2].files[0]).toMatchObject({ kind: 'file', size: 1, check: { verdict: 'ok', findingIds: [] } });
  });

  it('stores a skill folder from the paths sent beside the files', async () => {
    const { post } = build();
    const res = await upload(post, 'backend-skills', [['SKILL.md', 'a'], ['api.md', 'b']], ['spring-style/SKILL.md', 'spring-style/references/api.md']);
    expect(res.status).toBe(201);
    expect(res.body.groups[0].files).toEqual([expect.objectContaining({ name: 'spring-style', kind: 'folder', fileCount: 2 })]);
  });

  it('refuses a blocked file with 422 and stores nothing', async () => {
    const { post, library } = build();
    const res = await upload(post, 'rules', [['ok.md', 'x'], ['macro.docx', 'x']], undefined, ['macro.docx']);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('Cannot upload "macro.docx". This Word file contains a macro.');
    expect(library.list().groups.every((g) => g.files.length === 0)).toBe(true);
  });

  it('needs an OK on a warned file, then stores it and keeps the finding ids', async () => {
    const { post, get } = build();
    const first = await upload(post, 'rules', [['poem.md', 'x']]);
    expect(first.status).toBe(409);
    expect(first.body.error).toBe('Some files need your OK first.');
    expect((await get('/api/organization')).body.groups[2].files).toEqual([]);
    expect((await upload(post, 'rules', [['poem.md', 'x']], undefined, ['poem.md'])).status).toBe(201);
    expect((await get('/api/organization')).body.groups[2].files[0].check).toEqual({ verdict: 'warn', findingIds: ['pii-email'] });
  });

  it('refuses a script, and a skill folder holding one, with a reason and no change', async () => {
    const { post, library } = build();
    const single = await upload(post, 'rules', [['run.py', 'print(1)']]);
    expect(single.status).toBe(400);
    expect(single.body.error).toMatch(/script/i);
    const folder = await upload(post, 'backend-skills', [['SKILL.md', 'a'], ['build.sh', 'b']], ['s/SKILL.md', 's/build.sh']);
    expect(folder.status).toBe(400);
    expect(library.list().groups.every((g) => g.files.length === 0)).toBe(true);
  });

  it('refuses an unknown group and a request that did not come from Studio', async () => {
    const { post } = build();
    expect((await upload(post, 'secrets', [['a.md', 'x']])).status).toBe(400);
    const res = await request(createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner: new Runner(env.cfg, env.store, env.hub), readSettings: claudeSettings, checkDocuments: judge, library: libraryFor(env) }))
      .post('/api/organization/rules').set('Host', HOST).attach('files', Buffer.from('x'), 'a.md');
    expect(res.status).toBe(403);
  });

  it('replaces a file of the same name and removes one on request', async () => {
    const { post, get, del } = build();
    await upload(post, 'rules', [['a.md', 'one'], ['b.md', 'x']]);
    await upload(post, 'rules', [['a.md', 'second']]);
    expect((await get('/api/organization')).body.groups[2].files.find((f: { name: string }) => f.name === 'a.md').size).toBe(6);
    const removed = await del('/api/organization/rules/a.md');
    expect(removed.status).toBe(200);
    expect(names(removed.body, 'rules')).toEqual(['b.md']);
    expect((await del('/api/organization/rules/a.md')).status).toBe(404);
    expect((await del('/api/organization/rules/..%2F..%2Fx')).status).toBe(404);
  });

  describe('which projects an item is added to', () => {
    type Body = { groups: { id: string; files: { name: string; projects: { slug: string; name: string }[] }[] }[] };
    const project = (slug: string, name: string, items: string[] = []) => env.store.create(slug, name, { organizationItems: items });
    const itemOf = (body: Body, group: string, name: string) => body.groups.find((g) => g.id === group)!.files.find((f) => f.name === name)!;

    it('names the projects an item is added to, and says so when there are none', async () => {
      const { post, get } = build();
      await upload(post, 'rules', [['naming.md', 'x'], ['unused.md', 'x']]);
      project('shop', 'Shop', ['rules/naming.md']);
      project('claims', 'Claims', ['rules/naming.md']);
      project('empty', 'Empty');
      const body = (await get('/api/organization')).body;
      expect(itemOf(body, 'rules', 'naming.md').projects.map((p) => p.name).sort()).toEqual(['Claims', 'Shop']);
      expect(itemOf(body, 'rules', 'unused.md').projects).toEqual([]);
      expect(body.projects.map((p: { slug: string }) => p.slug).sort()).toEqual(['claims', 'empty', 'shop']);
    });

    it('sets exactly which projects an item is added to, and leaves the other items alone', async () => {
      const { post, put } = build();
      await upload(post, 'rules', [['a.md', 'x'], ['b.md', 'x']]);
      project('shop', 'Shop', ['rules/b.md']);
      project('claims', 'Claims', ['rules/a.md']);
      const res = await put('/api/organization/rules/a.md/projects').send({ slugs: ['shop'] });
      expect(res.status).toBe(200);
      expect(itemOf(res.body, 'rules', 'a.md').projects.map((p) => p.slug)).toEqual(['shop']);
      expect(env.store.get('shop').organizationItems).toEqual(['rules/b.md', 'rules/a.md']);
      expect(env.store.get('claims').organizationItems).toEqual([]);
      expect((await put('/api/organization/rules/a.md/projects').send({ slugs: [] })).status).toBe(200);
      expect(env.store.get('shop').organizationItems).toEqual(['rules/b.md']);
    });

    it('refuses an item that is not stored, a project that does not exist, a path and a body that is not a list', async () => {
      const { post, put } = build();
      await upload(post, 'rules', [['a.md', 'x']]);
      project('shop', 'Shop');
      expect((await put('/api/organization/rules/zzz.md/projects').send({ slugs: [] })).status).toBe(404);
      expect((await put('/api/organization/rules/..%2F..%2Fx/projects').send({ slugs: ['shop'] })).status).toBe(404);
      expect((await put('/api/organization/secrets/a.md/projects').send({ slugs: [] })).status).toBe(404);
      expect((await put('/api/organization/rules/a.md/projects').send({ slugs: ['nope'] })).status).toBe(400);
      expect((await put('/api/organization/rules/a.md/projects').send({ slugs: '../x' })).status).toBe(400);
      expect((await put('/api/organization/rules/a.md/projects').send({ slugs: [1] })).status).toBe(400);
      expect(env.store.get('shop').organizationItems).toEqual([]);
    });

    it('takes a deleted item out of every project that had it', async () => {
      const { post, del } = build();
      await upload(post, 'rules', [['a.md', 'x'], ['b.md', 'x']]);
      project('shop', 'Shop', ['rules/a.md', 'rules/b.md']);
      project('claims', 'Claims', ['rules/b.md']);
      await del('/api/organization/rules/a.md');
      expect(env.store.get('shop').organizationItems).toEqual(['rules/b.md']);
      expect(env.store.get('claims').organizationItems).toEqual(['rules/b.md']);
    });

    it('keeps an item added to a project when the same name is uploaded again', async () => {
      const { post } = build();
      await upload(post, 'rules', [['a.md', 'one']]);
      project('shop', 'Shop', ['rules/a.md']);
      await upload(post, 'rules', [['a.md', 'two']]);
      expect(env.store.get('shop').organizationItems).toEqual(['rules/a.md']);
    });

    it('records the items ticked on the New project page, and refuses a list it cannot trust', async () => {
      const { post, get } = build();
      await upload(post, 'rules', [['a.md', 'x'], ['b.md', 'x']]);
      const create = (name: string, organization?: unknown) => {
        const req = post('/api/projects').field('name', name).attach('files', Buffer.from('# A requirements document'), 'brd.md');
        return organization === undefined ? req : req.field('organization', typeof organization === 'string' ? organization : JSON.stringify(organization));
      };
      const made = await create('Shop', ['rules/b.md']);
      expect(made.status).toBe(201);
      expect(env.store.get('shop').organizationItems).toEqual(['rules/b.md']);
      expect((await create('Claims')).status).toBe(201);
      expect(env.store.get('claims').organizationItems).toEqual([]);
      expect((await create('Bad one', ['rules/../x'])).status).toBe(400);
      expect((await create('Bad two', 'not json')).status).toBe(400);
      expect((await create('Bad three', ['rules/missing.md'])).status).toBe(400);
      expect(env.store.exists('bad-one')).toBe(false);
      expect(itemOf((await get('/api/organization')).body, 'rules', 'b.md').projects.map((p) => p.slug)).toEqual(['shop']);
    });
  });

  it('caps how many files one upload may hold', async () => {
    const { post } = build();
    const many = Array.from({ length: env.cfg.maxLibraryFiles + 1 }, (_, i): [string, string] => [`r${i}.md`, 'x']);
    const res = await upload(post, 'rules', many);
    expect(res.status).toBe(400);
  });

  it('never serves a stored file back, and keeps the library out of project requirements', async () => {
    const { post, get } = build();
    await upload(post, 'rules', [['mark.svg', '<svg onload="alert(1)"/>']]);
    expect((await get('/api/projects/none/file?path=organization/rules/mark.svg')).status).toBe(404);
    expect((await post('/api/projects').field('name', 'Loan').attach('files', Buffer.from('# x'), 'brd.md')).body.files).toEqual([{ name: 'brd.md', size: 3 }]);
  });

  it('publishes the library cap and the type list in the limits', async () => {
    const { get } = build();
    const { body } = await get('/api/limits');
    expect(body.maxLibraryFiles).toBe(env.cfg.maxLibraryFiles);
    expect(Object.keys(body.organizationExtensions).sort()).toEqual(['backend-skills', 'frontend', 'rules']);
    expect(body.organizationExtensions.rules).toEqual(expect.arrayContaining(['.md', '.yaml', '.xml', '.html']));
    expect(body.organizationExtensions['backend-skills']).toEqual(expect.arrayContaining(['.sql', '.java', '.kt', '.groovy', '.gradle', '.properties', '.py']));
    expect(body.organizationExtensions.frontend).toEqual(expect.arrayContaining(['.tsx', '.scss', '.vue', '.woff2', '.css', '.svg']));
    // Each card shows its own list: working material of one group is not offered by another.
    expect(body.organizationExtensions.rules).not.toContain('.java');
    expect(body.organizationExtensions.rules).not.toContain('.tsx');
    expect(body.organizationExtensions.frontend).not.toContain('.sql');
    expect(body.organizationExtensions['backend-skills']).not.toContain('.tsx');
    for (const list of Object.values(body.organizationExtensions) as string[][]) for (const never of ['.sh', '.bat', '.ps1', '.exe', '.docm']) expect(list).not.toContain(never);
    // A zip is the one archive taken: it is unpacked and every file inside is held to the group's own types.
    for (const list of Object.values(body.organizationExtensions) as string[][]) expect(list).toContain('.zip');
  });

  it("checks each group's files the way that group takes them, and leaves dependency folders out of a folder upload", async () => {
    const seen: [string[], string][] = [];
    env = makeEnv();
    const library = libraryFor(env);
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings, undefined, undefined, library);
    const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, checkDocuments: async (files, kind) => (seen.push([files.map((f) => f.name), kind]), judge(files)), library });
    const post = (url: string) => request(app).post(url).set('Host', HOST).set('Origin', ORIGIN);
    // The check before adding: the same file is a type of one group and not of another.
    const check = async (group: string | null, name: string): Promise<DocumentReport> => {
      const req = post('/api/projects/check').attach('organizationFiles', Buffer.from('x'), name);
      return (await (group ? req.field('organizationGroup', group) : req)).body.organization[0];
    };
    expect((await check('frontend', 'App.tsx')).findings.map((f) => f.id)).not.toContain('unsupported-type');
    expect((await check('rules', 'App.tsx')).findings.map((f) => f.id)).toContain('unsupported-type');
    expect((await check(null, 'App.tsx')).findings.map((f) => f.id)).toContain('unsupported-type');
    expect((await check('backend-skills', 'Service.java')).verdict).toBe('ok');
    expect((await check('frontend', 'Service.java')).findings.map((f) => f.id)).toContain('unsupported-type');
    expect((await check('rules', 'run.sh')).verdict).toBe('block');
    expect((await check('backend-skills', 'run.sh')).verdict).toBe('block');
    expect(seen.map(([, kind]) => kind)).toEqual(['template', 'reference']);
    // Adding: the kind follows the group, and a folder arrives without node_modules, dist and .git.
    seen.length = 0;
    const folder: [string, string][] = [['App.tsx', 'a'], ['index.js', 'b'], ['config', 'c'], ['x.js', 'd']];
    const req = post('/api/organization/frontend');
    folder.forEach(([name, body]) => req.attach('files', Buffer.from(body), name));
    ['acme/src/App.tsx', 'acme/node_modules/react/index.js', 'acme/.git/config', 'acme/dist/x.js'].forEach((p) => req.field('paths', p));
    const added = await req;
    expect(added.status).toBe(201);
    expect(added.body.leftOut).toEqual({ count: 3, folders: expect.arrayContaining(['node_modules', '.git', 'dist']) });
    expect(seen).toEqual([[['App.tsx'], 'template']]);
    const stored = path.join(env.root, 'studio-home', 'organization', 'frontend', 'acme');
    expect(fs.readdirSync(path.join(stored, 'src'))).toEqual(['App.tsx']);
    expect(fs.existsSync(path.join(stored, 'node_modules'))).toBe(false);
    await post('/api/organization/backend-skills').attach('files', Buffer.from('create table a (id int);'), 'V1.sql');
    await post('/api/organization/rules').attach('files', Buffer.from('<html/>'), 'policy.html');
    expect(seen.slice(1).map(([, kind]) => kind)).toEqual(['reference', 'organization']);
    // A folder that is only dependencies and build output is not a template.
    const refusedAll = await post('/api/organization/frontend').attach('files', Buffer.from('x'), 'index.js').field('paths', 'acme/node_modules/react/index.js');
    expect(refusedAll.status).toBe(400);
    expect(JSON.stringify(refusedAll.body)).toMatch(/dependency or build folder/);
  });

  it('no longer accepts organization files for a project', async () => {
    const { post } = build();
    const created = await post('/api/projects').field('name', 'Loan').attach('files', Buffer.from('# x'), 'brd.md').attach('organizationFiles', Buffer.from('x'), 'logo.png');
    expect(created.status).toBe(400);
    await post('/api/projects').field('name', 'Loan').attach('files', Buffer.from('# x'), 'brd.md');
    const added = await post('/api/projects/loan/files').field('kind', 'organization').attach('files', Buffer.from('x'), 'logo.png');
    expect(added.body.organization).toBeUndefined();
    expect(fs.existsSync(path.join(env.cfg.brdDir, 'loan', 'organization'))).toBe(false);
  });
});

// An agent whose lines are `session:<id>` and `text:<t>`; both shapes of agent are tried.
const fake = (over: Partial<AgentAdapter> = {}): AgentAdapter => ({
  id: 'fake', label: 'Fakecoder', verified: false, supportsResume: true, slashCommands: true, endsWithResultEvent: false, skillsDir: '.fake/skills', supportsWsl: true,
  binaries: ['fakecoder'], probeArgs: ['--version'], findHelp: { windows: [], macos: [], linux: [] },
  buildArgs: (ctx) => ['--prompt', ctx.prompt],
  parseLine: (line) => {
    const [kind, ...rest] = line.split(':');
    if (kind === 'session') return [{ kind: 'init', sessionId: rest.join(':') }];
    if (kind === 'text') return [{ kind: 'text', text: rest.join(':') }];
    return [];
  },
  ...over,
});

describe('the Organization Artifacts in a run', () => {
  function setup(runs: FakeRun[], agent = fake()) {
    env = makeEnv();
    env.store.create('loan', 'Loan Approval', { engineVersion: '8.9' });
    fs.writeFileSync(path.join(env.store.brdPath('loan'), 'brd one.md'), '# Loan\n');
    const library = libraryFor(env);
    const spawned = fakeSpawn(runs);
    const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, () => claudeSettings({ agentId: 'fake' }), () => agent, undefined, library);
    /** Stores an item in the library and, unless told not to, adds it to the project `loan`. */
    const put = (group: string, relative: string, body = 'x', addToLoan = true) => {
      const prepared = library.prepare(group, [{ relativePath: relative, buffer: Buffer.from(body) }]);
      const tops = library.add(group, prepared, prepared.map((p) => ({ name: p.relativePath, verdict: 'ok' as const, findings: [], looksLikeBrd: null })));
      if (addToLoan) {
        const now = env.store.get('loan').organizationItems;
        env.store.update('loan', { organizationItems: [...new Set([...now, ...tops.map((t) => `${group}/${t}`)])] });
      }
    };
    return { runner, library, put, calls: spawned.calls, prompts: () => spawned.calls.map((c) => c.args[c.args.indexOf('--prompt') + 1]) };
  }
  const send = async (runner: Runner, text: string) => {
    runner.send('loan', { text, engine: 'camunda' });
    await settle();
  };
  const copy = (...parts: string[]) => path.join(env.store.organizationPath('loan'), ...parts);

  it('says nothing about the library when it is empty', async () => {
    const { runner, prompts } = setup([{ lines: ['text:ok'] }]);
    await send(runner, 'Build it');
    expect(prompts()[0]).not.toMatch(/organization/i);
    expect(env.store.get('loan').organizationSeen).toEqual([]);
  });

  it('copies the library into the project before the run and names the three groups with their meaning', async () => {
    const { runner, put, prompts } = setup([{ lines: ['text:ok'] }]);
    put('rules', 'naming.md', 'kebab');
    put('backend-skills', 'spring/SKILL.md');
    put('frontend', 'brand.css');
    await send(runner, 'Build it');
    expect(fs.readFileSync(copy('rules', 'naming.md'), 'utf-8')).toBe('kebab');
    expect(fs.existsSync(copy('backend-skills', 'spring', 'SKILL.md'))).toBe(true);
    const [prompt] = prompts();
    expect(prompt).toContain('"BRD/loan/organization/rules/naming.md"');
    expect(prompt).toContain('"BRD/loan/organization/backend-skills/spring"');
    expect(prompt).toContain('"BRD/loan/organization/frontend/brand.css"');
    expect(prompt).toMatch(/Rules \(binding on every stage; a rule that clashes with the BRD becomes an open question/);
    expect(prompt).toMatch(/Backend skills \(read before stages 3, 4 and 6/);
    expect(prompt).toMatch(/Frontend \(read before stage 7/);
    expect(prompt).toMatch(/not requirements/i);
    expect(prompt).not.toContain('Organization Artifacts changed');
    expect(prompt.split('\n')[0]).toBe('/build-camunda-e2e "BRD/loan/brd one.md" --engine-version 8.9');
    expect(env.store.get('loan').organizationSeen).toHaveLength(3);
  });

  it('lists only the groups that have something', async () => {
    const { runner, put, prompts } = setup([{ lines: ['text:ok'] }]);
    put('rules', 'naming.md');
    await send(runner, 'Build it');
    expect(prompts()[0]).toContain('- Rules (');
    expect(prompts()[0]).not.toContain('- Frontend (');
  });

  it('gives an agent without slash commands the same paragraph', async () => {
    const { runner, put, prompts } = setup([{ lines: ['text:ok'] }], fake({ slashCommands: false }));
    put('rules', 'naming.md');
    await send(runner, 'Build it');
    expect(prompts()[0].startsWith('/')).toBe(false);
    expect(prompts()[0]).toContain('"BRD/loan/organization/rules/naming.md"');
  });

  it('reads an old record whose seen list held file names as everything having changed', async () => {
    const { runner, put, prompts } = setup([{ lines: ['session:abc', 'text:a'] }, { lines: ['text:b'] }]);
    await send(runner, 'Build it');
    env.store.update('loan', { organizationSeen: ['brand.md'] });
    put('rules', 'naming.md');
    await send(runner, 'carry on');
    expect(prompts()[1]).toContain('Organization Artifacts changed: added rules/naming.md, removed brand.md, changed nothing.');
  });

  it('tells a resumed run what was added, removed and changed, once, and brings the copy in line', async () => {
    const { runner, library, put, prompts } = setup([{ lines: ['session:abc', 'text:a'] }, { lines: ['text:b'] }, { lines: ['text:c'] }]);
    put('rules', 'old.md');
    put('rules', 'kept.md', 'one');
    await send(runner, 'Build it');
    put('frontend', 'new.svg');
    put('rules', 'kept.md', 'two');
    library.remove('rules', 'old.md');
    await send(runner, 'add a footer');
    await send(runner, 'and again');
    const second = prompts()[1];
    expect(second).toContain('Organization Artifacts changed: added frontend/new.svg, removed rules/old.md, changed rules/kept.md.');
    expect(second).toMatch(/Re-read them and bring the project in line/);
    expect(second.endsWith('add a footer')).toBe(true);
    expect(prompts()[2]).not.toContain('Organization Artifacts changed');
    expect(fs.existsSync(copy('rules', 'old.md'))).toBe(false);
    expect(fs.readFileSync(copy('rules', 'kept.md'), 'utf-8')).toBe('two');
  });

  it('carries the notice for an agent that cannot resume, with the fresh paragraph too', async () => {
    const { runner, put, prompts } = setup([{ lines: ['session:abc', 'text:a'] }, { lines: ['text:b'] }], fake({ supportsResume: false }));
    put('rules', 'a.md');
    await send(runner, 'Build it');
    put('rules', 'b.md');
    await send(runner, 'carry on');
    const second = prompts()[1];
    expect(second).toContain('Organization Artifacts changed: added rules/b.md, removed nothing, changed nothing.');
    expect(second).toContain('"BRD/loan/organization/rules/b.md"');
  });

  describe('in the chat, not only in a staged run', () => {
    const withStyle = () => fake({ buildArgs: (ctx) => ['--prompt', ctx.prompt, '--style', ctx.style] });
    const styles = (calls: { args: string[] }[]) => calls.map((c) => c.args[c.args.indexOf('--style') + 1]);

    it('points a resumed message at the library, so a chat answer follows the rules, the backend patterns and the UI template', async () => {
      const { runner, put, prompts } = setup([{ lines: ['session:abc', 'text:a'] }, { lines: ['text:b'] }], withStyle());
      put('rules', 'naming.md');
      put('backend-skills', 'spring/SKILL.md');
      put('frontend', 'acme/index.html');
      await send(runner, 'Build it');
      await send(runner, 'add a status column to the loan screen');
      const second = prompts()[1];
      expect(second).toContain(SCOPE_REMINDER);
      expect(second).toContain('the organization\'s library applies to this message too');
      expect(second).toContain('Rules "BRD/loan/organization/rules"');
      expect(second).toContain('Backend skills "BRD/loan/organization/backend-skills"');
      expect(second).toContain('Frontend "BRD/loan/organization/frontend"');
      expect(second).toMatch(/UI template/);
      expect(second.endsWith('add a status column to the loan screen')).toBe(true);
      expect(second).not.toContain('Organization Artifacts changed');
    });

    it('names only the groups that have something, and says nothing at all with an empty library', async () => {
      const { runner, put, prompts } = setup([{ lines: ['session:abc', 'text:a'] }, { lines: ['text:b'] }, { lines: ['text:c'] }], withStyle());
      await send(runner, 'Build it');
      await send(runner, 'how are we doing?');
      expect(prompts()[1]).not.toMatch(/organization/i);
      put('rules', 'naming.md');
      await send(runner, 'and now?');
      expect(prompts()[2]).toContain('Rules "BRD/loan/organization/rules"');
      expect(prompts()[2]).not.toContain('Frontend "');
    });

    it('tells every run, first or resumed, in its instructions where the library is and that it is only read', async () => {
      const { runner, put, calls } = setup([{ lines: ['session:abc', 'text:a'] }, { lines: ['text:b'] }], withStyle());
      put('frontend', 'acme/index.html');
      await send(runner, 'Build it');
      await send(runner, 'change the header');
      expect(calls).toHaveLength(2);
      for (const style of styles(calls)) {
        expect(style).toContain(STUDIO_STYLE);
        expect(style).toContain('"BRD/loan/organization/"');
        expect(style).toMatch(/follow its rules, use its backend patterns and conventions and build screens on its UI template/);
        expect(style).toMatch(/never run, import, install or build anything from them/);
      }
    });

    it('gives the first prompt the same sentence about the chat', async () => {
      const { runner, put, prompts } = setup([{ lines: ['text:ok'] }]);
      put('backend-skills', 'spring/SKILL.md');
      put('frontend', 'acme/index.html');
      await send(runner, 'Build it');
      expect(prompts()[0]).toMatch(/apply to every question or instruction in the chat, not only to the pipeline stages/);
      expect(prompts()[0]).toMatch(/never run, import, install or build anything from them/);
      expect(prompts()[0]).toMatch(/reusable code patterns, configuration conventions and SQL and database standards/);
      expect(prompts()[0]).toMatch(/UI template \(source files, components, styles\) is the base the screens are built on/);
    });

    it('adds nothing to the instructions of a run when the library is empty', async () => {
      const { runner, calls } = setup([{ lines: ['text:ok'] }], withStyle());
      await send(runner, 'Build it');
      expect(styles(calls)).toHaveLength(1);
      expect(styles(calls)[0]).toContain(STUDIO_STYLE);
      expect(styles(calls)[0]).not.toMatch(/organization/i);
      expect(studioStyle(null)).toBe(STUDIO_STYLE);
    });
  });

  describe('each project follows only the items added to it', () => {
    it('gives a project with nothing added no organization paragraph, no copy and no instruction line, though the library holds files', async () => {
      const { runner, put, prompts } = setup([{ lines: ['text:ok'] }]);
      put('rules', 'naming.md', 'kebab', false);
      put('frontend', 'brand.css', 'x', false);
      await send(runner, 'Build it');
      expect(prompts()[0]).not.toMatch(/organization/i);
      expect(fs.existsSync(copy('rules'))).toBe(false);
      expect(fs.existsSync(copy('frontend'))).toBe(false);
      expect(env.store.get('loan').organizationSeen).toEqual([]);
    });

    it('copies and names exactly the items added, not the rest of the library', async () => {
      const { runner, put, prompts } = setup([{ lines: ['text:ok'] }]);
      put('rules', 'naming.md', 'kebab');
      put('rules', 'security.md', 'secret', false);
      put('frontend', 'brand.css', 'x', false);
      await send(runner, 'Build it');
      expect(fs.readdirSync(copy('rules'))).toEqual(['naming.md']);
      expect(fs.existsSync(copy('frontend'))).toBe(false);
      expect(prompts()[0]).toContain('"BRD/loan/organization/rules/naming.md"');
      expect(prompts()[0]).not.toContain('security.md');
      expect(prompts()[0]).not.toContain('- Frontend (');
    });

    it('tells a later run about an item added to or removed from this project, and takes a removed one out of the copy', async () => {
      const { runner, put, prompts } = setup([{ lines: ['session:abc', 'text:a'] }, { lines: ['text:b'] }]);
      put('rules', 'a.md');
      put('rules', 'b.md', 'x', false);
      await send(runner, 'Build it');
      env.store.update('loan', { organizationItems: ['rules/b.md'] });
      await send(runner, 'carry on');
      expect(prompts()[1]).toContain('Organization Artifacts changed: added rules/b.md, removed rules/a.md, changed nothing.');
      expect(fs.readdirSync(copy('rules'))).toEqual(['b.md']);
    });

    it('drops an item the library no longer holds from the project and its copy, without a note about a file that is gone', async () => {
      const { runner, library, put, prompts } = setup([{ lines: ['text:a'] }]);
      put('rules', 'gone.md');
      put('rules', 'kept.md');
      library.remove('rules', 'gone.md');
      await send(runner, 'Build it');
      expect(fs.readdirSync(copy('rules'))).toEqual(['kept.md']);
      expect(env.store.get('loan').organizationItems).toEqual(['rules/kept.md']);
      expect(prompts()[0]).not.toContain('gone.md');
    });

    it('keeps the whole name of an item that has an @ in it', async () => {
      const { runner, put, prompts } = setup([{ lines: ['session:abc', 'text:a'] }, { lines: ['text:b'] }]);
      put('frontend', 'logo@2x.png');
      await send(runner, 'Build it');
      expect(prompts()[0]).toContain('"BRD/loan/organization/frontend/logo@2x.png"');
      await send(runner, 'and now');
      expect(prompts()[1]).not.toContain('Organization Artifacts changed');
    });

    it('lets a reminder say that only what was added applies', async () => {
      const { runner, put, prompts } = setup([{ lines: ['session:abc', 'text:a'] }, { lines: ['text:b'] }]);
      put('rules', 'a.md');
      await send(runner, 'Build it');
      await send(runner, 'how?');
      expect(prompts()[1]).toContain('as far as it was added to this project');
    });
  });

  describe('a project made before projects chose their own', () => {
    const oldRecord = (slug: string, extra: Record<string, unknown> = {}) => {
      const dir = env.store.brdPath(slug);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.studio.json'), JSON.stringify({ slug, name: slug, engine: null, sessionId: null, createdAt: '2025-01-01T00:00:00.000Z', lastRunSucceeded: false, organizationSeen: [], ...extra }));
      return dir;
    };
    const holdFile = (dir: string, ...parts: string[]) => {
      fs.mkdirSync(path.join(dir, 'organization', ...parts.slice(0, -1)), { recursive: true });
      fs.writeFileSync(path.join(dir, 'organization', ...parts), 'x');
    };

    it('keeps exactly the items its own copy holds, and writes that down', () => {
      env = makeEnv();
      const dir = oldRecord('old');
      holdFile(dir, 'rules', 'naming.md');
      holdFile(dir, 'backend-skills', 'spring', 'SKILL.md');
      holdFile(dir, 'connectors', 'a.json');
      expect(env.store.get('old').organizationItems).toEqual(['backend-skills/spring', 'rules/naming.md']);
      expect(JSON.parse(fs.readFileSync(path.join(dir, '.studio.json'), 'utf-8')).organizationItems).toEqual(['backend-skills/spring', 'rules/naming.md']);
    });

    it('follows nothing when it never had a copy', () => {
      env = makeEnv();
      oldRecord('fresh');
      expect(env.store.get('fresh').organizationItems).toEqual([]);
    });

    it('does not lose its items when its copy later disappears, because the set is now stored', () => {
      env = makeEnv();
      const dir = oldRecord('old');
      holdFile(dir, 'rules', 'naming.md');
      env.store.get('old');
      fs.rmSync(path.join(dir, 'organization'), { recursive: true });
      expect(env.store.get('old').organizationItems).toEqual(['rules/naming.md']);
    });

    it('drops a stored name that is not a well-formed item instead of trusting it', () => {
      env = makeEnv();
      oldRecord('odd', { organizationItems: ['rules/ok.md', 'rules/../../x', 'secrets/a.md', 7] });
      expect(env.store.get('odd').organizationItems).toEqual(['rules/ok.md']);
    });
  });

  it('stops with a plain message when the library cannot be copied', async () => {
    const { runner, library, prompts } = setup([{ lines: ['text:ok'] }]);
    library.syncInto = () => {
      throw new Error('disk full');
    };
    await send(runner, 'Build it');
    expect(prompts()).toEqual([]);
    expect(runner.status('loan')).toBe('failed');
  });
});
