import fs from 'node:fs';
import path from 'node:path';
import type { CommandRunner, Step } from './bootstrap.js';
import { candidatesRequired, planState } from './pega-stages.js';
import { buildPlanCandidates } from './pega-plan-questions.js';
import { resolvePegaTarget } from './pega-target.js';
import { LAYOUT } from './config.js';

/**
 * The hand-over of a Pega project to Camunda: the implementation plan the person approved in the Pega project already is the Camunda implementation plan
 * (decisions, target design, forms, decision tables, mapping, traceability, security decisions, migration order, test approach), so Studio registers it as
 * `implementation-plan` version 1 and approves it, in code, instead of the agent writing a second plan. Nothing here decides or answers anything: it
 * carries over the person's existing ledger and approval, and refuses to carry over anything that is not there.
 */

const STEP_TIMEOUT_MS = 30_000;
export const PEGA_APPROVAL_NOTE = 'Approved by the person in the Pega project before the hand-over to Camunda; imported by Studio unchanged (the Pega implementation plan is the Camunda implementation plan).';

interface Question { status?: unknown; [key: string]: unknown }
interface Ledger { schema?: unknown; status?: unknown; completedAt?: unknown; noQuestionsReason?: unknown; questions?: unknown }

const done = (detail: string): Step => ({ status: 'passed', detail });
const skipped = (detail: string): Step => ({ status: 'not-run', detail });
const failure = (detail: string): Step => ({ status: 'failed', detail });

/**
 * Writes the open points of the conversion report that the stage's planning interview must cover to `.agents/plan-candidates-<stage>.json`, where
 * `engine.js` (new-version, approve) and `plan_interview.py complete` check them. Only for a plan asked for with the candidate rule. Needs the generation
 * state (the selected engine and version are read from it). Returns how many candidates were written; nothing is written when the project has none.
 */
export function writeStageCandidates(projectDir: string, stage: string): number {
  if (!candidatesRequired(projectDir)) return 0;
  const candidates = buildPlanCandidates(projectDir, resolvePegaTarget(projectDir)).map((c) => ({ id: c.id, category: c.category, question: c.question }));
  if (candidates.length === 0) return 0;
  fs.mkdirSync(path.join(projectDir, LAYOUT.state), { recursive: true });
  fs.writeFileSync(path.join(projectDir, LAYOUT.state, `plan-candidates-${stage}.json`), JSON.stringify({ schema: 1, stage, candidates }, null, 2) + '\n', 'utf-8');
  return candidates.length;
}

/** The Pega project's ledger in the shape engine.js `requireInterview` accepts, or the reason it cannot be used. Only answered and deferred questions are carried, as they are. */
export function ledgerForCamunda(pegaLedger: Ledger, stage: string): { ledger: Record<string, unknown> } | { reason: string } {
  if (pegaLedger.status !== 'complete') return { reason: 'the planning interview of the Pega project was not completed' };
  const all = Array.isArray(pegaLedger.questions) ? (pegaLedger.questions as Question[]) : null;
  if (all === null) return { reason: 'the interview ledger of the Pega project has no question list' };
  const open = all.filter((q) => q.status !== 'answered' && q.status !== 'deferred');
  if (open.length > 0) return { reason: `${open.length} question(s) of the Pega interview are neither answered nor put off` };
  if (all.length === 0 && typeof pegaLedger.noQuestionsReason !== 'string') return { reason: 'the Pega interview ledger has no questions and gives no reason' };
  return {
    ledger: {
      schema: 1,
      stage,
      status: 'complete',
      completedAt: typeof pegaLedger.completedAt === 'string' ? pegaLedger.completedAt : null,
      ...(typeof pegaLedger.noQuestionsReason === 'string' ? { noQuestionsReason: pegaLedger.noQuestionsReason } : {}),
      importedFrom: 'pega-to-camunda/docs/plan-interview.json',
      questions: all,
    },
  };
}

/**
 * Imports the interview ledger, registers the approved Pega plan as `implementation-plan` v1 and approves it. Run after `engine.js init`. Returns a step:
 * passed (registered and approved), not-run (nothing to carry over: the agent runs Stage 1 as for any project) or failed (a command failed; the agent is told).
 */
export async function importApprovedPegaPlan(input: { slug: string; projectDir: string; engineJs: string; repoRoot: string; /** The engine's stage the Pega plan becomes (its first stage). */ stage: string; /** Who approves, from Settings; null leaves the approval unattributed (engine.js records it as such). */ approvedBy?: string | null }, run: CommandRunner): Promise<Step> {
  const { slug, projectDir, engineJs, repoRoot, stage: STAGE } = input;
  const pegaPlan = path.join(projectDir, 'pega-to-camunda', 'docs', 'implementation-plan.md');
  if (planState(projectDir) !== 'approved') return skipped('the Pega implementation plan is not approved as it stands, so Studio did not register it');
  let pegaLedger: Ledger;
  try {
    pegaLedger = JSON.parse(fs.readFileSync(path.join(projectDir, 'pega-to-camunda', 'docs', 'plan-interview.json'), 'utf-8')) as Ledger;
  } catch {
    return skipped('the Pega project has no interview ledger (plan-interview.json), so there is no interview to carry over');
  }
  const converted = ledgerForCamunda(pegaLedger, STAGE);
  if ('reason' in converted) return skipped(`${converted.reason}, so Studio did not register the plan`);

  const options = { cwd: repoRoot, timeoutMs: STEP_TIMEOUT_MS };
  const copy = path.join(projectDir, LAYOUT.docs, `${slug}-implementation-plan-v1.md`);
  try {
    fs.mkdirSync(path.join(projectDir, LAYOUT.state), { recursive: true });
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(path.join(projectDir, LAYOUT.state, `plan-interview-${STAGE}.json`), JSON.stringify(converted.ledger, null, 2) + '\n', 'utf-8');
    fs.copyFileSync(pegaPlan, copy);
    // The engine refuses the plan unless the carried-over interview names every open point of the conversion report.
    writeStageCandidates(projectDir, STAGE);
  } catch (error) {
    return failure(`the plan or its interview ledger could not be written: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const args of [
    ['new-version', '--project', projectDir, '--stage', STAGE, '--file', copy, '--note', PEGA_APPROVAL_NOTE],
    ['approve', '--project', projectDir, '--stage', STAGE, '--version', '1', ...(input.approvedBy ? ['--approved-by', input.approvedBy] : [])],
  ]) {
    const out = await run(process.execPath, [engineJs, ...args], options);
    if (out.code !== 0 || out.timedOut || out.error) {
      const why = out.timedOut ? 'did not finish in time' : out.error ?? `exited with code ${out.code}: ${out.output.trim().slice(-400)}`;
      return failure(`\`engine.js ${args[0]}\` ${why}`);
    }
  }
  return done(`the approved Pega plan is registered as ${STAGE} v1 (${LAYOUT.docs}/${slug}-implementation-plan-v1.md) and approved, with its interview ledger imported`);
}
