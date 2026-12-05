import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BootstrapInput, BootstrapResult } from '../src/bootstrap.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, ev, fakeSpawn, makeEnv, settle, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(() => env?.cleanup());

const step = (status: 'passed' | 'failed' | 'not-run', detail = '') => ({ status, detail });
const good: BootstrapResult = {
  engine: 'camunda', version: '8.9',
  steps: { folder: step('passed'), init: step('passed'), manifest: step('passed'), tools: step('passed'), status: step('passed') },
};

function setup(bootstrap: (input: BootstrapInput) => Promise<BootstrapResult | null>) {
  env = makeEnv();
  env.store.create('loan', 'Loan Approval', { engine: 'camunda', engineVersion: '8.9' });
  fs.writeFileSync(path.join(env.store.brdPath('loan'), 'brd one.md'), '# Loan\n');
  const spawned = fakeSpawn([{ lines: [ev.init('s1'), ev.result()] }]);
  const inputs: BootstrapInput[] = [];
  const runner = new Runner(env.cfg, env.store, env.hub, spawned.impl, () => undefined, claudeSettings, undefined, () => [], undefined, undefined, undefined, async (input) => {
    inputs.push(input);
    return bootstrap(input);
  });
  const prompt = () => spawned.calls[0]?.args.find((a) => a.includes('Project title:')) ?? '';
  return { runner, spawned, inputs, prompt };
}

const send = (runner: Runner) => runner.send('loan', { text: 'Start the build', engine: 'camunda' } as never);

describe('a new project is bootstrapped by Studio before the agent starts', () => {
  it('tells the agent what Studio did, and passes the project record to the bootstrap', async () => {
    const { runner, spawned, inputs, prompt } = setup(async () => good);
    send(runner);
    await settle();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ slug: 'loan', name: 'Loan Approval', engine: 'camunda', engineVersion: '8.9', agentic: null });
    expect(spawned.calls).toHaveLength(1);
    expect(prompt()).toContain('Studio created the folder projects/loan/ and initialised the generation state (engine camunda, version 8.9)');
    expect(prompt()).toContain('Studio ran these preflight checks and they passed');
    // The first run is not told it continues earlier work, although the state now exists.
    expect(prompt()).not.toContain('This conversation continues earlier work');
  });

  it('still starts the agent when the bootstrap fails, and gives it the exact failure', async () => {
    const failedResult: BootstrapResult = { ...good, steps: { ...good.steps, init: step('failed', '`engine.js init` exited with code 1: bad title'), manifest: step('not-run'), tools: step('not-run'), status: step('not-run') } };
    const { runner, spawned, prompt } = setup(async () => failedResult);
    send(runner);
    await settle();
    expect(spawned.calls).toHaveLength(1);
    expect(prompt()).toContain('FAILED: `engine.js init` exited with code 1: bad title');
    expect(prompt()).not.toContain('Bootstrap steps 1 to 6 are done');
  });

  it('still starts the agent, with no claim, when the bootstrap throws or does not apply', async () => {
    for (const bootstrap of [async () => { throw new Error('boom'); }, async () => null]) {
      const { runner, spawned, prompt } = setup(bootstrap as never);
      send(runner);
      await settle();
      expect(spawned.calls).toHaveLength(1);
      expect(prompt()).toContain('Studio has already checked this');
      expect(prompt()).not.toContain('Studio created the folder');
      env.cleanup();
    }
  });

  it('does not run the bootstrap again once the generation state exists', async () => {
    const { runner, inputs } = setup(async () => good);
    const dir = path.join(env.cfg.projectsDir, 'loan', '.agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'generation-state.json'), JSON.stringify({ engine: 'camunda', projectName: 'Loan Approval', stages: {} }));
    send(runner);
    await settle();
    expect(inputs).toHaveLength(0);
  });
});
