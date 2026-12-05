import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpError } from '../src/errors.js';
import { registerSecretRoutes } from '../src/openbao/routes.js';

const VALUE = 'hunter2-Sup3rS3cret';
const scratch: string[] = [];
afterEach(() => {
  while (scratch.length) fs.rmSync(scratch.pop()!, { recursive: true, force: true });
});

/** A repo folder with one project holding a secrets plan, and a separate folder for files kept outside it. */
function setup(env: NodeJS.ProcessEnv = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-'));
  scratch.push(base);
  const repo = path.join(base, 'repo');
  const projects = path.join(repo, 'projects');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(projects, 'loan', 'migration'), { recursive: true });
  fs.mkdirSync(outside);
  const secrets = [
    { name: 'C7_DB_PASSWORD', kind: 'secret', purpose: 'password of the Camunda 7 database', usedBy: ['data migration'], required: true },
    { name: 'C7_JDBC_URL', kind: 'setting', purpose: 'address of the Camunda 7 database', usedBy: ['data migration'], required: true },
    { name: 'PAY_CREDENTIAL', kind: 'secret', purpose: 'proposed', usedBy: ['a connector'], required: false },
  ];
  fs.writeFileSync(path.join(projects, 'loan', 'migration', 'loan-secrets-plan.json'), JSON.stringify({ secrets }));
  const app = express();
  app.use(express.json());
  const api = express.Router();
  registerSecretRoutes(api, { projectsDir: projects, repoRoot: repo, exists: (slug) => slug === 'loan', env });
  app.use('/api', api);
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err instanceof HttpError ? err.status : 500).json({ error: err instanceof Error ? err.message : 'error' });
  });
  return { app, repo, outside, project: path.join(projects, 'loan') };
}

describe('the secrets routes', () => {
  it('lists the planned names and says which still need an answer', async () => {
    const { app } = setup();
    const res = await request(app).get('/api/projects/loan/secrets');
    expect(res.status).toBe(200);
    expect(res.body.secrets.map((s: { name: string }) => s.name)).toEqual(['C7_DB_PASSWORD', 'C7_JDBC_URL', 'PAY_CREDENTIAL']);
    expect(res.body.waiting).toBe(2);
    expect(res.body.secrets[0].presence).toBe('unreferenced');
  });

  it('records an environment variable NAME and reports whether it is set, without returning a value', async () => {
    const { app } = setup({ MY_DB_PASS: VALUE });
    const ok = await request(app).put('/api/projects/loan/secrets/C7_DB_PASSWORD').send({ source: 'env', ref: 'MY_DB_PASS' });
    expect(ok.status).toBe(200);
    const row = ok.body.secrets.find((s: { name: string }) => s.name === 'C7_DB_PASSWORD');
    expect(row.presence).toBe('set');
    expect(JSON.stringify(ok.body)).not.toContain(VALUE);
    const missing = await request(app).put('/api/projects/loan/secrets/C7_JDBC_URL').send({ source: 'env', ref: 'NOT_SET_ANYWHERE' });
    expect(missing.body.secrets.find((s: { name: string }) => s.name === 'C7_JDBC_URL').presence).toBe('missing');
    expect(missing.body.waiting).toBe(0);
  });

  it('refuses anything that looks like a value instead of a name', async () => {
    const { app, project } = setup();
    const res = await request(app).put('/api/projects/loan/secrets/C7_DB_PASSWORD').send({ source: 'env', ref: VALUE });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('never stores a value');
    expect(fs.existsSync(path.join(project, 'migration', 'loan-secrets-references.json'))).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(VALUE);
  });

  it('refuses unknown names, a relative file, and a file inside the project or the repository', async () => {
    const { app, project, repo } = setup();
    expect((await request(app).put('/api/projects/loan/secrets/NOT_PLANNED').send({ source: 'later' })).status).toBe(400);
    expect((await request(app).put('/api/projects/loan/secrets/C7_DB_PASSWORD').send({ source: 'file', ref: 'relative.env' })).status).toBe(400);
    const inside = await request(app).put('/api/projects/loan/secrets/C7_DB_PASSWORD').send({ source: 'file', ref: path.join(project, '.secrets', 'x.env') });
    expect(inside.status).toBe(400);
    expect(inside.body.error).toContain('outside the project');
    expect((await request(app).put('/api/projects/loan/secrets/C7_DB_PASSWORD').send({ source: 'file', ref: path.join(repo, 'x.env') })).status).toBe(400);
  });

  it('points every name a file holds a key for at that file, reading only key names', async () => {
    const { app, outside } = setup();
    const file = path.join(outside, 'camunda.env');
    fs.writeFileSync(file, `C7_DB_PASSWORD=${VALUE}\nC7_JDBC_URL=jdbc:h2:mem:x\n# NOTHING_ELSE=1\n`);
    const res = await request(app).post('/api/projects/loan/secrets/use-file').send({ path: file });
    expect(res.status).toBe(200);
    const by = Object.fromEntries(res.body.secrets.map((s: { name: string; presence: string; reference: unknown }) => [s.name, s]));
    expect(by.C7_DB_PASSWORD.presence).toBe('set');
    expect(by.C7_JDBC_URL.reference).toEqual({ source: 'file', ref: file });
    expect(by.PAY_CREDENTIAL.presence).toBe('unreferenced');
    expect(JSON.stringify(res.body)).not.toContain(VALUE);
  });

  it('says plainly when the file is missing or a value-less key is found', async () => {
    const { app, outside } = setup();
    expect((await request(app).post('/api/projects/loan/secrets/use-file').send({ path: path.join(outside, 'nope.env') })).status).toBe(400);
    const file = path.join(outside, 'empty.env');
    fs.writeFileSync(file, 'C7_DB_PASSWORD=\n');
    const res = await request(app).post('/api/projects/loan/secrets/use-file').send({ path: file });
    expect(res.body.secrets.find((s: { name: string }) => s.name === 'C7_DB_PASSWORD').presence).toBe('unreferenced');
  });

  it('clears an answer and keeps "later" as an answer', async () => {
    const { app } = setup();
    await request(app).put('/api/projects/loan/secrets/C7_DB_PASSWORD').send({ source: 'later' });
    const later = await request(app).get('/api/projects/loan/secrets');
    expect(later.body.secrets[0].presence).toBe('later');
    expect(later.body.waiting).toBe(1);
    const cleared = await request(app).delete('/api/projects/loan/secrets/C7_DB_PASSWORD');
    expect(cleared.body.secrets[0].presence).toBe('unreferenced');
  });

  it('404s for a project that does not exist', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/projects/other/secrets')).status).toBe(404);
  });
});
