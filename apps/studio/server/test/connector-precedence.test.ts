import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pegaBuildMessage } from '../src/pega-build.js';
import { planRequest } from '../src/pega-chat.js';
import { REPO_ROOT } from './helpers.js';

describe("the person's Studio connector choice wins over what the Pega plan decided", () => {
  it.each(['pega-camunda8', 'pega-camunda7'])('%s: the build is told so, and to record the difference as a deviation', (engine) => {
    const text = pegaBuildMessage('Claims', engine);
    expect(text).toMatch(/choice the person made in Studio .*wins over what the plan decided/);
    expect(text).toMatch(/record the difference as a deviation/);
  });

  it.each([null, 'pega-camunda7'] as const)('the plan that is being written says its integration decisions are a preference (%s)', (target) => {
    expect(planRequest(path.join(REPO_ROOT, 'no-such-folder'), 'claims', target)).toMatch(/connector the person later chooses in Studio wins over the plan/);
  });

  it('and the pipeline skill says the same', () => {
    expect(fs.readFileSync(path.join(REPO_ROOT, '.claude', 'skills', 'pega-camunda8-e2e-pipeline', 'SKILL.md'), 'utf-8')).toMatch(/Studio choice wins over the Pega plan: record the difference as a `deviation`/);
  });
});
