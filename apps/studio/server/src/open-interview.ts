import fs from 'node:fs';
import path from 'node:path';
import type { OpenInterview } from '../../shared/types.js';
import { LAYOUT } from './config.js';

/**
 * How many questions of a planning interview still wait for the person, so Studio can offer "Use my recommendation" as a button.
 * Reads the ledgers the pipelines keep (`.agents/plan-interview-<stage>.json`, written by .claude/skills/orkest-core/scripts/plan_interview.py; a Pega project keeps
 * `pega-to-camunda/docs/plan-interview.json`). Nothing here answers anything: a button only sends the person's own message.
 */
const pendingOf = (file: string): { open: number; total: number } | null => {
  try {
    const ledger = JSON.parse(fs.readFileSync(file, 'utf-8')) as { questions?: { status?: unknown }[] };
    const questions = Array.isArray(ledger.questions) ? ledger.questions : [];
    const open = questions.filter((q) => q.status !== 'answered' && q.status !== 'deferred').length;
    return open > 0 ? { open, total: questions.length } : null;
  } catch {
    return null;
  }
};

export function openInterview(projectDir: string): OpenInterview | null {
  const files = [path.join(projectDir, 'pega-to-camunda', 'docs', 'plan-interview.json')];
  try {
    for (const name of fs.readdirSync(path.join(projectDir, LAYOUT.state))) if (/^plan-interview-[a-z0-9-]+\.json$/.test(name)) files.push(path.join(projectDir, LAYOUT.state, name));
  } catch {
    // no state folder yet
  }
  for (const file of files) {
    const found = pendingOf(file);
    if (found) return found;
  }
  return null;
}
