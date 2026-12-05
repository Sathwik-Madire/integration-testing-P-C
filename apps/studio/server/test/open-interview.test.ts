import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openInterview } from '../src/open-interview.js';

const made: string[] = [];
const project = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-open-interview-'));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const ledger = (file: string, statuses: string[]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ questions: statuses.map((status, i) => ({ id: `Q${i + 1}`, status })) }));
};

describe('openInterview', () => {
  it('counts the questions of a pipeline interview that still wait', () => {
    const dir = project();
    ledger(path.join(dir, '.agents', 'plan-interview-implementation-plan.json'), ['answered', 'pending', 'pending']);
    expect(openInterview(dir)).toEqual({ open: 2, total: 3 });
  });
  it('reads a Pega project\'s own ledger', () => {
    const dir = project();
    ledger(path.join(dir, 'pega-to-camunda', 'docs', 'plan-interview.json'), ['pending']);
    expect(openInterview(dir)).toEqual({ open: 1, total: 1 });
  });
  it('is null when everything is answered or put off, when nothing exists, or when a file is damaged', () => {
    const dir = project();
    expect(openInterview(dir)).toBeNull();
    ledger(path.join(dir, '.agents', 'plan-interview-backend-plan.json'), ['answered', 'deferred']);
    expect(openInterview(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, '.agents', 'plan-interview-db-design.json'), '{ nope');
    expect(openInterview(dir)).toBeNull();
  });
});
