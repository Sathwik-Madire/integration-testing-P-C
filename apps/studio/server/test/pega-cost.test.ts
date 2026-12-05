import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCost } from '../src/cost.js';
import { markPlanRequested, pegaCostWindows } from '../src/pega-stages.js';

const tokens = (n: number) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0 });

describe('Pega cost by stage', () => {
  it('names every stage, counts the plan-writing work in its own row and the rest as chat questions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pega-cost-'));
    markPlanRequested(dir);
    fs.mkdirSync(path.join(dir, 'pega-to-camunda', 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pega-to-camunda', 'docs', 'implementation-plan.md'), '# Plan');
    const now = Date.now();
    const { windows, other } = pegaCostWindows(dir);
    const report = await buildCost({
      cwd: dir, sessions: [{ id: 's', agent: 'a' }], stageWindows: windows, otherStage: other,
      prices: { sourceUrl: 'x', readAt: '2026-01-01', rows: [{ name: 'M', idPrefix: 'm', input: 1, output: 1 }] },
      adapters: [{ id: 'a', name: 'Agent', read: () => ({ found: 1, records: [
        { model: 'm', at: now + 1_000, tokens: tokens(100), write5m: 0, write1h: 0 },
        { model: 'm', at: now - 3_600_000, tokens: tokens(40), write5m: 0, write1h: 0 },
      ] }) }],
    });
    const by = Object.fromEntries(report.byStage.map((s) => [s.label, s.tokens.input]));
    expect(by).toEqual({ 'Graph stage': 0, 'Implementation plan stage': 100, 'Questions in the chat': 40 });
    expect(report.byStage.map((s) => s.label)).toEqual(['Graph stage', 'Implementation plan stage', 'Questions in the chat']);
  });
});
