import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { preflightStatement } from '../src/preflight.js';

const made: string[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-preflight-'));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('preflightStatement: what Studio tells the agent so it spends no turn finding it out', () => {
  it('says a project with no folder, no state and no graph does not exist yet, and must be initialised', () => {
    const text = preflightStatement('loan', path.join(temp(), 'projects', 'loan'), null);
    expect(text).toContain('Studio has already checked this');
    expect(text).toContain('The folder projects/loan/ does not exist yet.');
    expect(text).toContain('generation state does not exist yet, so the project still has to be initialised');
    expect(text).toContain('The requirements graph does not exist yet.');
  });

  it('says what exists, with the stage list, once the project has state and a graph', () => {
    const dir = path.join(temp(), 'loan');
    fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'requirements'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'generation-state.json'), JSON.stringify({ stages: { plan: { status: 'approved' } } }));
    fs.writeFileSync(path.join(dir, 'requirements', 'loan-req-graph.json'), '{}');
    const text = preflightStatement('loan', dir, 'Plan: approved; Process design: pending');
    expect(text).toContain('The folder projects/loan/ exists.');
    expect(text).toContain('generation state exists (Plan: approved; Process design: pending)');
    expect(text).toContain('The requirements graph exists.');
  });

  it('treats a damaged state file as no state, never as a crash', () => {
    const dir = path.join(temp(), 'loan');
    fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'generation-state.json'), '{ not json');
    expect(preflightStatement('loan', dir, null)).toContain('generation state does not exist yet');
  });
});
