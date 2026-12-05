import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PEGA_ROWS } from '../../shared/pega-rows.js';
import { engineLabel, importsPegaPlan } from './engines.js';
import type { PegaInterview, StageStatus, StageView } from '../../shared/types.js';

const root = (projectDir: string): string => path.join(projectDir, 'pega-to-camunda');
const planFile = (projectDir: string): string => path.join(root(projectDir), 'docs', 'implementation-plan.md');
const approvalFile = (projectDir: string): string => path.join(root(projectDir), 'approval.json');
const sha = (file: string): string | null => { try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; } };

/** Where the plan stands: not written, written and waiting for the person, or approved as it is now (a changed plan needs approving again). */
export function planState(projectDir: string): 'none' | 'review' | 'approved' {
  const hash = sha(planFile(projectDir));
  if (hash === null) return 'none';
  try {
    const rec = JSON.parse(fs.readFileSync(approvalFile(projectDir), 'utf-8')) as { sha256?: unknown };
    return rec.sha256 === hash ? 'approved' : 'review';
  } catch {
    return 'review';
  }
}

/** True when the plan was asked for with the interview rule: such a plan can be approved only after the interview is complete. A plan asked for before the rule existed is not held by it. */
export function interviewRequired(projectDir: string): boolean {
  try { return (JSON.parse(fs.readFileSync(requestedFile(projectDir), 'utf-8')) as { interview?: unknown }).interview === true; } catch { return false; }
}

/** True when the plan was asked for with the candidate-question rule: every open point of the conversion report must then be named by a question of the interview. */
export function candidatesRequired(projectDir: string): boolean {
  try { return (JSON.parse(fs.readFileSync(requestedFile(projectDir), 'utf-8')) as { candidates?: unknown }).candidates === true; } catch { return false; }
}

/**
 * Records the person's approval of the plan as it is now. Only Studio writes this file. Refused (and nothing written) when there is no plan, or when the
 * plan was asked for with the interview rule and the interview is not complete, however it was written.
 */
export function approvePlan(projectDir: string, interview?: PegaInterview): 'ok' | 'no-plan' | 'interview-open' {
  const hash = sha(planFile(projectDir));
  if (hash === null) return 'no-plan';
  if (interviewRequired(projectDir) && interview?.state !== 'complete') return 'interview-open';
  fs.writeFileSync(approvalFile(projectDir), JSON.stringify({ sha256: hash, approvedAt: new Date().toISOString() }) + '\n');
  return 'ok';
}

const requestedFile = (projectDir: string): string => path.join(root(projectDir), 'plan-requested.json');
/** Remembers when the agent was asked to write the plan (so the work of writing it can be told apart from the rest) and that the interview rule applies to it. */
export function markPlanRequested(projectDir: string): void {
  fs.mkdirSync(root(projectDir), { recursive: true });
  fs.writeFileSync(requestedFile(projectDir), JSON.stringify({ at: new Date().toISOString(), interview: true, candidates: true }) + '\n');
}

/** Where the agent's work is counted for a Pega project: by the stage it was done for. The graph is built by Studio's service without AI, so its row shows none. */
export function pegaCostWindows(projectDir: string): { windows: { id: string; label: string; from: number; to: number }[]; other: { id: string; label: string } } {
  const mtime = (file: string): number | null => { try { return fs.statSync(file).mtimeMs; } catch { return null; } };
  let requested: number | null = null;
  try { requested = Date.parse((JSON.parse(fs.readFileSync(requestedFile(projectDir), 'utf-8')) as { at?: string }).at ?? ''); } catch { /* not asked yet */ }
  const written = mtime(planFile(projectDir));
  const windows: { id: string; label: string; from: number; to: number }[] = [{ id: PEGA_ROWS.graph.id, label: `${PEGA_ROWS.graph.label} stage`, from: 0, to: -1 }];
  // From a few seconds before the request (clock differences) to a minute after the plan file was last written (the agent's closing message).
  if (requested !== null && !Number.isNaN(requested)) windows.push({ id: PEGA_ROWS.plan.id, label: `${PEGA_ROWS.plan.label} stage`, from: requested - 5_000, to: (written ?? Date.now()) + 60_000 });
  return { windows, other: { id: 'chat', label: 'Questions in the chat' } };
}

/** When each finished row was made, read from its file's time: the cost is split by these (the work before each one belongs to it). */
export function pegaStageEnds(projectDir: string): { id: string; label: string; at: number }[] {
  const at = (file: string): number | null => { try { return fs.statSync(file).mtimeMs; } catch { return null; } };
  const rows: [string, string, number | null][] = [
    [PEGA_ROWS.graph.id, PEGA_ROWS.graph.label, at(path.join(root(projectDir), 'output', 'graph', 'graph_results.json'))],
    [PEGA_ROWS.plan.id, PEGA_ROWS.plan.label, at(planFile(projectDir))],
  ];
  return rows.flatMap(([id, label, t]) => (t === null ? [] : [{ id, label, at: t }]));
}

/** While the planning interview is open, the plan row says how far it is. Counts only; the check against the person's messages is made where it matters (approval). */
function interviewNote(projectDir: string): string | null {
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(root(projectDir), 'docs', 'plan-interview.json'), 'utf-8')) as { status?: unknown; questions?: { status?: unknown }[] };
    const qs = Array.isArray(ledger.questions) ? ledger.questions : [];
    const open = qs.filter((q) => q.status !== 'answered' && q.status !== 'deferred').length;
    return ledger.status === 'complete' && open === 0 ? null : `Interview: ${qs.length - open} of ${qs.length} questions answered`;
  } catch {
    return null;
  }
}

/**
 * The rows of a Pega to Camunda project before the hand-over: the graph, the plan, and the hand-over itself, which is only pending or ready.
 * After the hand-over the project is a Camunda build and shows `pegaHistoryRows` followed by the Camunda stages.
 */
export function pegaStages(projectDir: string, target: string | null = null): StageView[] {
  const hasGraph = fs.existsSync(path.join(root(projectDir), 'output', 'graph', 'graph_results.json'));
  const plan = planState(projectDir);
  const rows: { id: string; label: string; status: StageStatus; note: string | null }[] = [
    { id: PEGA_ROWS.graph.id, label: PEGA_ROWS.graph.label, status: hasGraph ? 'done' : 'pending', note: null },
    { id: PEGA_ROWS.plan.id, label: PEGA_ROWS.plan.label, status: plan === 'approved' ? 'done' : plan === 'review' ? 'waiting' : 'pending', note: interviewNote(projectDir) ?? (plan === 'review' ? 'Waiting for your approval' : plan === 'none' ? (hasGraph ? 'Ready: waiting for you to start it' : 'Starts after the graph is built') : null) },
    { id: PEGA_ROWS.build.id, label: target === null ? 'Build' : `Build on ${engineLabel(target)}`, status: 'pending', note: plan === 'approved' ? 'Ready: press the build button' : 'Starts after the plan is approved' },
  ];
  // The first row not done is the one in progress.
  const open = rows.findIndex((r) => r.status !== 'done');
  return rows.map((r, i) => ({ id: r.id, label: r.label, status: i === open && r.status === 'pending' ? 'active' : r.status, version: null, note: r.note }));
}

/**
 * The two Pega steps as history in front of the engine's own stages once the project was handed over. Their ids differ from every engine stage's own. For an
 * engine whose first stage is the Pega plan the plan is the requirement source of the stages; for the others it is source data of the first stage.
 */
export function pegaHistoryRows(engine: string | null = null): StageView[] {
  const planNote = engine !== null && !importsPegaPlan(engine) ? 'Approved before the hand-over; it is source data for the first stage' : 'Approved before the hand-over; it is the requirement source of the stages';
  return [
    { id: PEGA_ROWS.historyGraph.id, label: PEGA_ROWS.historyGraph.label, status: 'done', version: null, note: 'Built from the Pega export before the hand-over' },
    { id: PEGA_ROWS.historyPlan.id, label: PEGA_ROWS.historyPlan.label, status: 'done', version: null, note: planNote },
  ];
}
