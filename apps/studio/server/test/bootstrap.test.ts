import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgenticChoice } from '../../shared/types.js';
import { attestationValid, ensureApprovalKey } from '../src/approval-key.js';
import { bootstrapApplies, checkManifest, runBootstrap, type BootstrapInput, type CommandOutcome, type CommandRunner } from '../src/bootstrap.js';
import { preflightStatement } from '../src/preflight.js';
import type { PythonLookup } from '../src/python.js';

const made: string[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-bootstrap-'));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ok = (output = ''): CommandOutcome => ({ code: 0, output, timedOut: false, error: null });
const python = (): PythonLookup => ({ found: { file: 'py-test', args: ['-3'], version: '3.13', label: 'test' } });

/** A throwaway repository holding a manifest whose camunda block names one skill and one standard. */
function repo(manifestPatch: (m: any) => void = () => undefined): string {
  const root = temp();
  fs.mkdirSync(path.join(root, '.claude', 'skills', 'camunda-bpmn'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'skills', 'camunda-bpmn', 'SKILL.md'), '# skill');
  fs.mkdirSync(path.join(root, '.claude', 'standards'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'standards', 'bpmn.md'), '# standard');
  const stages: Record<string, unknown> = { preflight: { resolutionSource: 'none', required: [], conditional: [], standards: [] } };
  for (let i = 1; i <= 9; i += 1) stages[`stage-${i}`] = { resolutionSource: 'none', required: ['camunda-bpmn'], conditional: [{ skill: 'camunda-bpmn', capability: 'x' }], standards: ['bpmn'] };
  stages.security = { resolutionSource: 'generated-project', required: [], conditional: [], standards: [] };
  const manifest = { engines: { camunda: { stages } } };
  manifestPatch(manifest);
  fs.writeFileSync(path.join(root, '.claude', 'skill-manifest.json'), JSON.stringify(manifest));
  return root;
}

function input(root: string, over: Partial<BootstrapInput> = {}): BootstrapInput {
  return { slug: 'loan', name: 'Loan Approval', engine: 'camunda', engineVersion: '8.9', agentic: null, repoRoot: root, projectDir: path.join(root, 'projects', 'loan'), ...over };
}

function recorder(handler: (file: string, args: string[]) => CommandOutcome = () => ok()) {
  const calls: { file: string; args: string[]; cwd: string }[] = [];
  const run: CommandRunner = async (file, args, options) => {
    calls.push({ file, args, cwd: options.cwd });
    return handler(file, args);
  };
  return { run, calls };
}

describe('runBootstrap: the deterministic start of a new project, in code', () => {
  it('makes the folder, runs init with the project record (no shell, argument array), then the preflight checks', async () => {
    const root = repo();
    const { run, calls } = recorder();
    const result = await runBootstrap(input(root), run, {}, python);
    expect(fs.existsSync(path.join(root, 'projects', 'loan'))).toBe(true);
    expect(result?.steps.folder.status).toBe('passed');
    expect(result?.steps.init.status).toBe('passed');
    expect(result?.steps.manifest.status).toBe('passed');
    expect(result?.steps.tools.status).toBe('passed');
    expect(result?.steps.status.status).toBe('passed');
    const engineJs = path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
    expect(calls[0]).toMatchObject({ file: process.execPath, cwd: root });
    expect(calls[0].args).toEqual([engineJs, 'init', '--project', path.join(root, 'projects', 'loan'), '--engine', 'camunda', '--name', 'Loan Approval', '--engine-version', '8.9']);
    expect(calls[1].file).toBe('py-test');
    expect(calls[1].args.slice(0, 3)).toEqual(['-3', '-m', 'py_compile']);
    expect(calls[1].args.filter((a) => a.endsWith('.py')).map((a) => path.basename(a))).toEqual(['doc_to_graph.py', 'graph_query.py', 'graph_check.py', 'bpmn_quality_gate.py']);
    expect(calls[2].args).toEqual([engineJs, 'status', '--project', path.join(root, 'projects', 'loan')]);
  });

  it('attests the new project right after init, so its approvals need Studio\'s signature (only when Studio\'s own folder is given)', async () => {
    const root = repo();
    const studio = path.join(root, 'studio');
    ensureApprovalKey(studio);
    const projectDir = path.join(root, 'projects', 'loan');
    const init = (_f: string, args: string[]) => {
      if (args.includes('init')) {
        fs.mkdirSync(path.join(projectDir, '.agents'), { recursive: true });
        fs.writeFileSync(path.join(projectDir, '.agents', 'generation-state.json'), JSON.stringify({ schemaVersion: 1, engine: 'camunda', stages: {} }));
      }
      return ok();
    };
    await runBootstrap(input(root), recorder(init).run, {}, python);
    expect(fs.existsSync(path.join(projectDir, '.agents', 'studio-attestation.json'))).toBe(false);
    fs.rmSync(path.join(projectDir, '.agents'), { recursive: true });
    await runBootstrap(input(root, { studioDir: studio }), recorder(init).run, {}, python);
    expect(attestationValid(studio, projectDir)).toBe(true);
  });

  it('initialises a Camunda 7 project with its version, no agentic option, and checks the shared graph tools', async () => {
    const root = repo();
    const { run, calls } = recorder();
    const result = await runBootstrap(input(root, { engine: 'camunda7', engineVersion: '7.24.0' }), run, {}, python);
    expect(result?.steps.init.status).toBe('passed');
    const engineJs = path.join(root, '.claude', 'skills', 'orkest-core', 'scripts', 'generation-state', 'engine.js');
    expect(calls[0].args).toEqual([engineJs, 'init', '--project', path.join(root, 'projects', 'loan'), '--engine', 'camunda7', '--name', 'Loan Approval', '--engine-version', '7.24.0']);
    expect(calls[1].args.filter((a) => a.endsWith('.py')).map((a) => path.basename(a))).toEqual(['doc_to_graph.py', 'graph_query.py']);
  });

  it('passes the agentic choice exactly as the skill does, with names only and never a key', async () => {
    const root = repo();
    const agentic: AgenticChoice = {
      enabled: true, provider: 'openai', model: 'gpt-5', secretName: 'OPENAI_API_KEY', baseUrl: 'https://llm.example.com/v1',
      providers: [{ provider: 'openai', model: 'gpt-5', secretName: 'OPENAI_API_KEY', baseUrl: 'https://llm.example.com/v1' }, { provider: 'anthropic', model: 'claude-x', secretName: 'ANTHROPIC_API_KEY' }],
    };
    const { run, calls } = recorder();
    await runBootstrap(input(root, { agentic }), run, { OPENAI_API_KEY: 'sk-should-never-appear-0123456789' }, python);
    const tail = calls[0].args.slice(calls[0].args.indexOf('--engine-version') + 2);
    expect(tail).toEqual([
      '--agentic', 'yes', '--agentic-provider', 'openai', '--agentic-model', 'gpt-5', '--agentic-secret-name', 'OPENAI_API_KEY',
      '--agentic-base-url', 'https://llm.example.com/v1', '--agentic-fallback', 'anthropic:claude-x:ANTHROPIC_API_KEY',
    ]);
    expect(JSON.stringify(calls)).not.toContain('sk-should-never');
    const no = recorder();
    await runBootstrap(input(repo(), { agentic: { enabled: false } }), no.run, {}, python);
    expect(no.calls[0].args.slice(-2)).toEqual(['--agentic', 'no']);
  });

  it('uses the project title verbatim, even with spaces and quotes, as one argument', async () => {
    const { run, calls } = recorder();
    await runBootstrap(input(repo(), { name: 'Trade "Finance" & Co' }), run, {}, python);
    expect(calls[0].args[calls[0].args.indexOf('--name') + 1]).toBe('Trade "Finance" & Co');
  });

  it('does nothing when the generation state already exists (a resumed project)', async () => {
    const root = repo();
    const dir = path.join(root, 'projects', 'loan', '.agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'generation-state.json'), JSON.stringify({ stages: {} }));
    const { run, calls } = recorder();
    expect(await runBootstrap(input(root), run, {}, python)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('does nothing when the Camunda version is not known, or the engine is not chosen, or it is a migration or Pega project', async () => {
    for (const over of [{ engineVersion: null }, { engineVersion: '7.1' }, { engine: null }, { engine: 'kogito' }, { migration: { target: '8.9' } }, { pega: { x: 1 } }, { name: '  ' }] as Partial<BootstrapInput>[]) {
      const root = repo();
      const { run, calls } = recorder();
      expect(await runBootstrap(input(root, over), run, {}, python)).toBeNull();
      expect(calls).toHaveLength(0);
      expect(fs.existsSync(path.join(root, 'projects'))).toBe(false);
    }
  });

  it('bootstraps Temporal with no version', async () => {
    const root = repo();
    const { run, calls } = recorder();
    const result = await runBootstrap(input(root, { engine: 'temporal', engineVersion: null }), run, {}, python);
    expect(calls[0].args).not.toContain('--engine-version');
    expect(calls[0].args).toContain('temporal');
    expect(result?.steps.manifest.status).toBe('not-run');
    expect(calls[1].args.some((a) => a.endsWith('temporal_quality_gate.py'))).toBe(true);
  });

  it('reports a failed init with its exact text and runs nothing after it', async () => {
    const { run, calls } = recorder((_f, args) => (args.includes('init') ? { code: 1, output: "Error: '--name' is a generic folder name", timedOut: false, error: null } : ok()));
    const result = await runBootstrap(input(repo()), run, {}, python);
    expect(result?.steps.init).toMatchObject({ status: 'failed' });
    expect(result?.steps.init.detail).toContain("generic folder name");
    expect(result?.steps.manifest.status).toBe('not-run');
    expect(calls).toHaveLength(1);
  });

  it('never throws: a runner that throws, a program that cannot start and a timeout are all reported', async () => {
    const boom: CommandRunner = async () => { throw new Error('boom'); };
    await expect(runBootstrap(input(repo()), boom, {}, python)).resolves.toBeNull();
    const missing = recorder(() => ({ code: null, output: '', timedOut: false, error: 'spawn ENOENT' }));
    expect((await runBootstrap(input(repo()), missing.run, {}, python))?.steps.init.detail).toContain('spawn ENOENT');
    const slow = recorder(() => ({ code: null, output: '', timedOut: true, error: null }));
    expect((await runBootstrap(input(repo()), slow.run, {}, python))?.steps.init.detail).toContain('did not finish');
  });

  it('reports a failed compile and a failed status with their text, and a missing Python as a failure', async () => {
    const root = repo();
    const bad = recorder((file, args) => (file === 'py-test' ? { code: 1, output: 'SyntaxError: line 3 of graph_query.py', timedOut: false, error: null } : args.includes('status') ? { code: 2, output: 'no state', timedOut: false, error: null } : ok()));
    const result = await runBootstrap(input(root), bad.run, {}, python);
    expect(result?.steps.tools).toMatchObject({ status: 'failed' });
    expect(result?.steps.tools.detail).toContain('SyntaxError');
    expect(result?.steps.status.detail).toContain('code 2');
    const none = await runBootstrap(input(repo(), { projectDir: path.join(temp(), 'projects', 'loan') }), recorder().run, {}, () => ({ found: null, tried: [] }));
    expect(none?.steps.tools.status).toBe('failed');
    expect(none?.steps.tools.detail).toContain('Python was not found');
  });
});

describe('checkManifest', () => {
  it('passes for a consistent block and names every problem of an inconsistent one', () => {
    expect(checkManifest(repo(), 'camunda').status).toBe('passed');
    const broken = repo((m) => {
      delete m.engines.camunda.stages['stage-9'];
      m.engines.camunda.stages['stage-1'].required = ['no-such-skill'];
      m.engines.camunda.stages['stage-2'].standards = ['no-such-standard'];
      m.engines.camunda.stages['stage-3'].resolutionSource = 'invented';
    });
    const step = checkManifest(broken, 'camunda');
    expect(step.status).toBe('failed');
    for (const text of ["stage 'stage-9' is missing", "skill 'no-such-skill'", "standard 'no-such-standard'", "resolution source 'invented'"]) expect(step.detail).toContain(text);
  });

  it('is not run for an engine the manifest does not describe, and fails for an unreadable manifest', () => {
    expect(checkManifest(repo(), 'temporal').status).toBe('not-run');
    expect(checkManifest(temp(), 'camunda').status).toBe('failed');
  });

  it('passes on this repository for Camunda', () => {
    const real = path.resolve(import.meta.dirname, '..', '..', '..', '..');
    expect(checkManifest(real, 'camunda')).toMatchObject({ status: 'passed' });
  });
});

describe('bootstrapApplies', () => {
  it('is true only for a new, known-engine project without state', () => {
    const root = repo();
    expect(bootstrapApplies(input(root))).toBe(true);
    expect(bootstrapApplies(input(root, { slug: '../x' }))).toBe(false);
  });

  it('applies to Camunda 7 with its own version, and not without one or with a Camunda 8 version', () => {
    const root = repo();
    expect(bootstrapApplies(input(root, { engine: 'camunda7', engineVersion: '7.24.0' }))).toBe(true);
    expect(bootstrapApplies(input(root, { engine: 'camunda7', engineVersion: null }))).toBe(false);
    expect(bootstrapApplies(input(root, { engine: 'camunda7', engineVersion: '8.9' }))).toBe(false);
  });
});

describe('preflightStatement with Studio\'s bootstrap result', () => {
  const statement = async (handler?: (file: string, args: string[]) => CommandOutcome, over: Partial<BootstrapInput> = {}) => {
    const root = repo();
    const result = await runBootstrap(input(root, over), recorder(handler).run, {}, python);
    return preflightStatement('loan', path.join(root, 'projects', 'loan'), null, result);
  };

  it('says only what passed, and tells the agent not to repeat it', async () => {
    const text = await statement();
    expect(text).toContain('Studio created the folder projects/loan/ and initialised the generation state (engine camunda, version 8.9). Bootstrap steps 1 to 6 are done: do not repeat them');
    expect(text).toContain('Studio ran these preflight checks and they passed: the skill manifest is consistent; the engine tool scripts compile; `engine.js status` runs.');
    expect(text).not.toContain('FAILED');
  });

  it('gives the exact text of a failed init and sends the agent back to the Bootstrap', async () => {
    const text = await statement((_f, args) => (args.includes('init') ? { code: 1, output: 'Project directory does not match slug', timedOut: false, error: null } : ok()));
    expect(text).toContain('FAILED: `engine.js init` exited with code 1: Project directory does not match slug');
    expect(text).toContain('Do the Bootstrap yourself');
    expect(text).not.toContain('Bootstrap steps 1 to 6 are done');
    expect(text).not.toContain('preflight checks and they passed');
  });

  it('gives the exact text of a failed preflight check and never lists it as passed', async () => {
    const text = await statement((file) => (file === 'py-test' ? { code: 1, output: 'SyntaxError in graph_check.py', timedOut: false, error: null } : ok()));
    expect(text).toContain('Preflight check FAILED (the engine tool scripts compile)');
    expect(text).toContain('SyntaxError in graph_check.py');
    expect(text).toContain('passed: the skill manifest is consistent; `engine.js status` runs.');
  });

  it('says which check Studio did not run', async () => {
    const text = await statement(undefined, { engine: 'temporal', engineVersion: null });
    expect(text).toContain('Studio did not run the preflight check "the skill manifest is consistent"');
  });
});

describe('the real skill manifest passes the preflight check for every build engine', () => {
  it('checks each engine block of .claude/skill-manifest.json, so a stage naming a resolution source Studio does not accept is caught here and not when a person starts a build', async () => {
    const { REPO_ROOT } = await import('./helpers.js');
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'skill-manifest.json'), 'utf-8')) as { engines: Record<string, { stages: Record<string, { resolutionSource?: unknown }> }> };
    const { RESOLUTION_SOURCES } = await import('../src/bootstrap.js');
    const { bootstrapsOn } = await import('../src/engines.js');
    for (const [engine, block] of Object.entries(manifest.engines)) {
      if (!bootstrapsOn(engine)) continue; // only the engines Studio bootstraps are checked this way (the migration has its own stage names)
      for (const [stage, def] of Object.entries(block.stages)) {
        if (typeof def.resolutionSource === 'string') expect(RESOLUTION_SOURCES.has(def.resolutionSource), `${engine}.${stage}: '${def.resolutionSource}'`).toBe(true);
      }
      if (block.stages['stage-1'] && block.stages['preflight']) {
        const step = checkManifest(REPO_ROOT, engine);
        expect(step.status, `${engine}: ${JSON.stringify(step)}`).not.toBe('failed');
      }
    }
  });
});
