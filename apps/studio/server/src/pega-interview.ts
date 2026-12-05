import fs from 'node:fs';
import path from 'node:path';
import type { PegaInterview } from '../../shared/types.js';
import { uncoveredCandidates } from './pega-plan-questions.js';

/**
 * The planning interview of a Pega project. The agent of a Pega project may read the project and write only inside its docs folder, so it cannot
 * run the ledger tool the other pipelines use; it keeps the same ledger (same fields as .claude/skills/orkest-core/scripts/plan_interview.py) in
 * `docs/plan-interview.json` instead, and Studio reads it here.
 *
 * Studio does not take the agent's word for an answer. Every answered or put-off question carries the person's own words (`quote`), and a quote counts only
 * when those words really appear in one of the person's chat messages. An answer the agent made up has no such message, so it is reported as unverified
 * and the interview is not complete.
 */

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Lower case, letters and digits only, one space between words: so a quote still matches after harmless differences of case, spacing and punctuation. */
const squash = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export const interviewFile = (projectDir: string): string => path.join(projectDir, 'pega-to-camunda', 'docs', 'plan-interview.json');

/** The messages the person typed in this project's chat, oldest first. Read from the chat log Studio keeps; nothing else in it is used. */
export function userMessagesOf(brdDir: string): string[] {
  let text: string;
  try { text = fs.readFileSync(path.join(brdDir, '.studio-chat.jsonl'), 'utf-8'); } catch { return []; }
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"user"')) continue;
    try {
      const e = (JSON.parse(line) as { event?: Json }).event;
      if (e && e.type === 'message' && e.role === 'user' && typeof e.text === 'string') out.push(e.text);
    } catch {
      // A line that is not a chat message is skipped.
    }
  }
  return out;
}

/** The checks on the export that need the person's decision, as the service last wrote them (output/export-checks.json): each one's id and plain title. */
export function checksNeedingDecision(projectDir: string): { id: string; title: string }[] {
  try {
    const checks = JSON.parse(fs.readFileSync(path.join(projectDir, 'pega-to-camunda', 'output', 'export-checks.json'), 'utf-8')) as Json;
    const ids = Array.isArray(checks.needsDecision) ? checks.needsDecision.filter((x): x is string => typeof x === 'string') : [];
    return ids.map((id) => ({ id, title: isObj(checks[id]) ? str((checks[id] as Json).title) || id : id }));
  } catch {
    return [];
  }
}

export function readPegaInterview(projectDir: string, userMessages: string[], candidates: { id: string; question: string }[] = []): PegaInterview {
  let ledger: Json;
  try {
    const parsed = JSON.parse(fs.readFileSync(interviewFile(projectDir), 'utf-8'));
    if (!isObj(parsed)) throw new Error('not an object');
    ledger = parsed;
  } catch {
    return { state: 'none', total: 0, answered: 0, open: [], unverified: [], missingChecks: [], missingCandidates: [] };
  }
  const questions = (Array.isArray(ledger.questions) ? ledger.questions : []).filter(isObj);
  const said = userMessages.map(squash);
  const open: PegaInterview['open'] = [];
  const unverified: string[] = [];
  let answered = 0;
  for (const q of questions) {
    const id = str(q.id) || '?';
    if (q.status === 'answered' || q.status === 'deferred') {
      const quote = squash(str(q.quote));
      if (quote === '' || !said.some((m) => m.includes(quote))) unverified.push(id);
      else answered++;
    } else {
      open.push({ id, question: str(q.question) });
    }
  }
  // Every warning of the checks on the export needs a question of its own (its `check` names the check), so the agent cannot pass over one.
  const asked = new Set(questions.map((q) => str(q.check)));
  const missingChecks = checksNeedingDecision(projectDir).filter((c) => !asked.has(c.id)).map((c) => c.title);
  // Every open point the conversion report raises (see pega-plan-questions.ts) needs a question that names it, so a partly converted rule cannot be passed over.
  const missingCandidates = uncoveredCandidates(candidates, questions).map((c) => ({ id: c.id, question: c.question }));
  const finished = ledger.status === 'complete' && open.length === 0 && unverified.length === 0 && missingChecks.length === 0 && missingCandidates.length === 0 && (questions.length > 0 || str(ledger.noQuestionsReason).trim() !== '');
  return { state: finished ? 'complete' : 'open', total: questions.length, answered, open, unverified, missingChecks, missingCandidates };
}
