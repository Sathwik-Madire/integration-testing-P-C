import fs from 'node:fs';
import path from 'node:path';
import type { CostTokens } from '../../shared/types.js';
import type { RecordedUsage, RunSetting } from './cost.js';

/** Studio's own record of the usage numbers an agent printed while it ran, one JSON line per closing event, next to the project's chat. Numbers only. */
const FILE = '.studio-usage.jsonl';

export function recordUsage(brdDir: string, row: { agent: string; sessionId: string | null; model: string | null; effort?: string | null; tokens: CostTokens }): void {
  try {
    fs.appendFileSync(path.join(brdDir, FILE), `${JSON.stringify({ at: Date.now(), ...row })}\n`);
  } catch {
    // A usage record that cannot be written must never stop a run.
  }
}

export function readRecordedUsage(brdDir: string): RecordedUsage[] {
  let text: string;
  try { text = fs.readFileSync(path.join(brdDir, FILE), 'utf-8'); } catch { return []; }
  const out: RecordedUsage[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<RecordedUsage>;
      if (typeof r.agent === 'string' && r.tokens && typeof r.at === 'number') out.push({ agent: r.agent, sessionId: r.sessionId ?? null, model: r.model ?? null, at: r.at, tokens: r.tokens, ...(typeof r.effort === 'string' ? { effort: r.effort } : {}) });
    } catch {
      // A line that is not a record is skipped.
    }
  }
  return out;
}

/** The model and effort each run starts with, kept so the cost report can say at which effort the work was done. */
const RUNS_FILE = '.studio-runs.jsonl';

export function recordRun(brdDir: string, row: { agent: string; model: string | null; effort: string | null }): void {
  try {
    fs.appendFileSync(path.join(brdDir, RUNS_FILE), `${JSON.stringify({ at: Date.now(), ...row })}\n`);
  } catch {
    // Never stops a run.
  }
}

export function readRuns(brdDir: string): RunSetting[] {
  let text: string;
  try { text = fs.readFileSync(path.join(brdDir, RUNS_FILE), 'utf-8'); } catch { return []; }
  const out: RunSetting[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<RunSetting>;
      if (typeof r.agent === 'string' && typeof r.at === 'number') out.push({ at: r.at, agent: r.agent, model: r.model ?? null, effort: r.effort ?? null });
    } catch {
      // Skipped.
    }
  }
  return out;
}
