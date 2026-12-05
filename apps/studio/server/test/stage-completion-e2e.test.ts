import { execFile, execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_SECRET_ENV } from '../../shared/types.js';
import { AgentTokens } from '../src/agent-secret.js';
import { createApp } from '../src/app.js';
import { Runner } from '../src/runner.js';
import { checkNothing, claudeSettings, fakeAuth, fakeSpawn, makeEnv, REPO_ROOT, type TestEnv } from './helpers.js';

/**
 * The whole loop of gap 2 (design: docs/superpowers/specs/2026-11-29-approval-and-gate-trust-design.md): the coding agent runs `engine.js complete`; the engine, holding no key, hands the
 * request to .claude/skills/orkest-core/scripts/studio_agent.js, which calls a REAL Studio app over HTTP with the agent secret; Studio runs the engine with its key, the gate runs, Studio signs. Afterwards the
 * next stage's gate opens. The engine tree is a copy with a stand-in gate (the migration engine's first stage has a gate and no upstream document).
 */
const STAGE = 'inventory-graph';
const NEXT = 'assessment';

let env: TestEnv;
let tree: string;
let studioDir: string;
let project: string;
let server: Server;
let port: number;
let secret: string;
const saved: Record<string, string | undefined> = {};
const setVar = (name: string, value: string | undefined) => { if (!(name in saved)) saved[name] = process.env[name]; if (value === undefined) delete process.env[name]; else process.env[name] = value; };

const copy = (rel: string[], filter?: (src: string) => boolean) => fs.cpSync(path.join(REPO_ROOT, ...rel), path.join(tree, ...rel), { recursive: true, filter });

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

const engine = () => path.join(tree, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
const agentEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...process.env, ORKEST_STUDIO_HOME: studioDir, ORKEST_AGENT_SECRET: secret, STUDIO_PORT: String(port), OPENSSL_CONF: '' };
  delete e.ORKEST_APPROVAL_PRIVKEY;
  for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete e[k]; else e[k] = v; }
  return e;
};
const agentRun = (args: string[], extra: Record<string, string | undefined> = {}): Promise<{ code: number; out: string }> =>
  new Promise((resolve) => execFile(process.execPath, [engine(), ...args, '--project', project], { env: agentEnv(extra), encoding: 'utf-8', timeout: 120_000 }, (error, stdout, stderr) => {
    resolve({ code: error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as unknown as { code: number }).code : 1) : 0, out: `${stdout}${stderr}` });
  }));
const state = () => JSON.parse(fs.readFileSync(path.join(project, '.agents', 'generation-state.json'), 'utf-8'));

beforeAll(async () => {
  port = await freePort();
  env = makeEnv({ port });
  tree = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-e2e-tree-'));
  const skip = (src: string) => !/(__pycache__|node_modules|[\\/]tests?$|\.venv)/.test(src);
  copy(['.claude', 'skills', 'orkest-core', 'scripts'], skip);
  copy(['configuration'], skip);
  fs.mkdirSync(path.join(tree, '.claude', 'skills', 'camunda-e2e-pipeline', 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, '.claude', 'skills', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'), path.join(tree, '.claude', 'skills', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'));
  fs.mkdirSync(path.join(tree, 'apps', 'studio', 'shared'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'apps', 'studio', 'shared', 'types.ts'), path.join(tree, 'apps', 'studio', 'shared', 'types.ts'));
  fs.mkdirSync(path.join(tree, '.claude', 'skills', 'migrate-pipeline', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(tree, '.claude', 'skills', 'migrate-pipeline', 'scripts', 'graph_gate.py'), [
    'import os, sys', 'from pathlib import Path', 'project = Path(sys.argv[sys.argv.index("--project") + 1])',
    '# the key must never reach a gate', 'Path(project / ".gate-saw-key").write_text("yes" if os.environ.get("ORKEST_APPROVAL_PRIVKEY") else "no")',
    'try:', '    code = int((project / ".gate-exit").read_text().strip())', 'except (OSError, ValueError):', '    code = 1', 'print("e2e gate exits", code)', 'sys.exit(code)', '',
  ].join('\n'));
  fs.mkdirSync(path.join(tree, 'projects'), { recursive: true });

  studioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-e2e-studio-'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(studioDir, 'approval-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  fs.writeFileSync(path.join(studioDir, 'approval-key.pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));

  // Studio's store and config point at the copy, so the route runs the copy's engine on the project it holds.
  env.cfg.repoRoot = tree;
  env.cfg.projectsDir = path.join(tree, 'projects');
  env.store = new (env.store.constructor as new (cfg: unknown) => typeof env.store)(env.cfg);
  env.store.create('shop', 'Shop', { engine: 'migration', engineVersion: '8.9' });
  project = env.store.projectPath('shop');
  fs.mkdirSync(project, { recursive: true });
  setVar('ORKEST_STUDIO_HOME', studioDir);
  setVar('BRD_DIR', path.join(tree, 'BRD'));
  execFileSync(process.execPath, [engine(), 'init', '--project', project, '--engine', 'migration', '--name', 'Shop', '--engine-version', '8.9'], { env: { ...process.env, ORKEST_STUDIO_HOME: studioDir }, stdio: 'pipe' });
  const signedFrom = '2020-01-01T00:00:00.000Z';
  const sig = crypto.sign(null, Buffer.from(JSON.stringify(['orkest-attest-v3', 'shop', signedFrom, 'migration'])), privateKey).toString('base64');
  fs.writeFileSync(path.join(project, '.agents', 'studio-attestation.json'), JSON.stringify({ schema: 1, slug: 'shop', signedFrom, engine: 'migration', sig }));
  fs.mkdirSync(path.join(project, '.agents', 'skill-receipts'), { recursive: true });
  fs.writeFileSync(path.join(project, '.agents', 'skill-receipts', `${STAGE}.json`), JSON.stringify({ stage: STAGE, skills: [] }));
  fs.writeFileSync(path.join(project, '.gate-exit'), '0');

  const tokens = new AgentTokens();
  secret = AgentTokens.env(tokens.issue({ slug: 'shop', actor: 'alice', admin: false }))[AGENT_SECRET_ENV];
  const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
  const app = createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings, writeSettings: (s) => s, env: { STUDIO_SETTINGS_FILE: path.join(studioDir, 'settings.json') }, auth: fakeAuth(null), agentTokens: tokens, detectInstalls: () => [], checkDocuments: checkNothing });
  server = await new Promise<Server>((resolve) => { const s = app.listen(port, '127.0.0.1', () => resolve(s)); });
});

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  env?.cleanup();
  for (const d of [tree, studioDir]) if (d) fs.rmSync(d, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('the whole loop: the agent runs the engine, Studio records the completion', () => {
  it('the agent cannot complete the stage by itself, but the same command, handed to Studio, records it; the gate then opens and never saw the key', async () => {
    expect((await agentRun(['start', '--stage', STAGE])).code).toBe(0);
    // The agent's environment holds the secret and nothing else: the engine has no key, so it hands the work to Studio.
    const done = await agentRun(['complete', '--stage', STAGE, '--summary', 'graph built']);
    expect(done.code, done.out).toBe(0);
    expect(done.out).toMatch(/marked complete/);
    const completion = state().stages[STAGE].completion;
    expect(completion && typeof completion.sig === 'string' && completion.revision === 1 && completion.seq === 1).toBe(true);
    expect(fs.readFileSync(path.join(project, '.gate-saw-key'), 'utf-8')).toBe('no');
    const open = await agentRun(['check-gate', '--stage', NEXT]);
    expect(open.code, open.out).toBe(0);
    expect(open.out).toMatch(/GATE OPEN/);
  });

  it('a gate that fails is reported to the agent in Studio\'s answer, and nothing is recorded', async () => {
    fs.writeFileSync(path.join(project, '.gate-exit'), '1');
    const before = JSON.stringify(state().stages[STAGE].completion);
    const refused = await agentRun(['record-revision', '--stage', STAGE, '--summary', 'second pass']);
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/did not pass|e2e gate exits 1/);
    expect(JSON.stringify(state().stages[STAGE].completion)).toBe(before);
    fs.writeFileSync(path.join(project, '.gate-exit'), '0');
    const ok = await agentRun(['record-revision', '--stage', STAGE, '--summary', 'second pass']);
    expect(ok.code, ok.out).toBe(0);
    expect(state().stages[STAGE].completion.revision).toBe(2);
    expect(state().stages[STAGE].completion.seq).toBe(2);
  });

  it('without the agent secret, or with a wrong one, or with Studio stopped, the request fails in plain words and records nothing', async () => {
    const before = JSON.stringify(state().stages[STAGE]);
    const noSecret = await agentRun(['record-revision', '--stage', STAGE, '--summary', 'x'], { ORKEST_AGENT_SECRET: undefined });
    expect(noSecret.code).toBe(1);
    expect(noSecret.out).toMatch(/Studio records the completion/);
    const wrong = await agentRun(['record-revision', '--stage', STAGE, '--summary', 'x'], { ORKEST_AGENT_SECRET: 'x'.repeat(secret.length) });
    expect(wrong.code).toBe(1);
    expect(wrong.out).toMatch(/did not record/);
    const stopped = await agentRun(['record-revision', '--stage', STAGE, '--summary', 'x'], { STUDIO_PORT: String(await freePort()) });
    expect(stopped.code).toBe(1);
    expect(stopped.out).toMatch(/not reachable/);
    for (const r of [noSecret, wrong, stopped]) expect(r.out).not.toMatch(/TypeError|at .*\.js:\d+/);
    expect(JSON.stringify(state().stages[STAGE])).toBe(before);
  });
});

describe('the whole loop for a check run: the agent asks Studio to run a configured check, the gate accepts only that signed run', () => {
  const verify = (...outputs: string[]): { code: number; out: string } => {
    const r = spawnSync(process.execPath, [path.join(tree, '.claude', 'skills', 'orkest-core', 'scripts', 'trusted_results.js'), 'verify', '--project', project, '--kind', 'checks', '--label', 'good', ...outputs.flatMap((o) => ['--output', o])], { env: { ...process.env, ORKEST_STUDIO_HOME: studioDir, OPENSSL_CONF: '' }, encoding: 'utf-8' });
    return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
  };

  it('a result file the agent wrote is not accepted; after Studio runs the check it is, and an edit afterwards closes it again', async () => {
    fs.writeFileSync(path.join(tree, 'configuration', 'trusted-results.json'), JSON.stringify({ kinds: { checks: { roots: ['src'], excludeDirs: [], runs: {
      good: { cwdBase: 'repo', cwd: '.', argv: ['node', 'fixtures/check-fixture.js', '{projectPath}'], outputs: ['out/result.json'] } } } } }));
    fs.mkdirSync(path.join(tree, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'fixtures', 'check-fixture.js'), [
      "const fs = require('fs'); const path = require('path');",
      "const out = path.join(path.resolve(process.argv[2]), 'out'); fs.mkdirSync(out, { recursive: true });",
      "fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify({ tests: 3, failures: 0, sawKey: !!process.env.ORKEST_APPROVAL_PRIVKEY }));",
      "console.log('check fixture ran');",
      '',
    ].join('\n'));
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
    fs.writeFileSync(path.join(project, 'src', 'a.txt'), 'source');
    // The agent writes a perfect result itself: nothing vouches for it.
    fs.mkdirSync(path.join(project, 'out'), { recursive: true });
    fs.writeFileSync(path.join(project, 'out', 'result.json'), JSON.stringify({ tests: 99, failures: 0 }));
    const forged = verify('out/result.json');
    expect(forged.code, forged.out).toBe(1);
    expect(forged.out).toMatch(/Studio has not run/);
    // Studio runs it (the agent only asks; the command is the configured one).
    const asked = await new Promise<{ code: number; out: string }>((resolve) => execFile(process.execPath, [path.join(tree, '.claude', 'skills', 'orkest-core', 'scripts', 'studio_agent.js'), 'run', 'checks', 'good', '--project', project], { env: agentEnv(), encoding: 'utf-8', timeout: 120_000 }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, out: `${stdout}${stderr}` })));
    expect(asked.code, asked.out).toBe(0);
    expect(asked.out).toMatch(/Studio recorded the run 'checks\/good'/);
    const accepted = verify('out/result.json');
    expect(accepted.code, accepted.out).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(project, 'out', 'result.json'), 'utf-8')).sawKey).toBe(false);
    fs.writeFileSync(path.join(project, 'out', 'result.json'), JSON.stringify({ tests: 3, failures: 0, sawKey: false, edited: true }));
    expect(verify('out/result.json').code).toBe(1);
  });

  it('naming a check that is not configured is refused in plain words and records nothing', async () => {
    const runs = path.join(project, '.agents', 'studio-runs.jsonl');
    const before = fs.existsSync(runs) ? fs.readFileSync(runs, 'utf-8') : '';
    const asked = await new Promise<{ code: number; out: string }>((resolve) => execFile(process.execPath, [path.join(tree, '.claude', 'skills', 'orkest-core', 'scripts', 'studio_agent.js'), 'run', 'checks', 'nonexistent', '--project', project], { env: agentEnv(), encoding: 'utf-8', timeout: 120_000 }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, out: `${stdout}${stderr}` })));
    expect(asked.code).toBe(1);
    expect(asked.out).toMatch(/no run 'nonexistent'|not configured|did not record/);
    expect(asked.out).not.toMatch(/TypeError|at .*\.js:\d+/);
    expect(fs.existsSync(runs) ? fs.readFileSync(runs, 'utf-8') : '').toBe(before);
  });
});
