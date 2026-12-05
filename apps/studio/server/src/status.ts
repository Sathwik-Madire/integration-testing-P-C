import type { ApprovalRequest, RunStatus, StageView } from '../../shared/types.js';

/**
 * Status questions are answered from project state, not by the model: instant, truthful, and available even
 * while a run is busy. Only short messages that clearly ask about progress qualify; anything that also asks
 * for work goes to Claude.
 */
const STATUS_PATTERN =
  /\b(status|progress|update|where (are|is)|how far|what('?s| is) (done|left|next|happening|going on)|what has been done|are we done|any news)\b/i;
// "Is process design completed?": a question about a stage's end state is a fact in the engine's record, not something the agent may say.
const COMPLETION_PATTERN = /^(is|are|was|were|has|have|did|does)\b.*\b(complete|completed|done|finished|ready)\b|\b(complete|completed|done|finished)\s*\?$/i;
const WORK_PATTERN = /\b(please|change|add|remove|fix|build|create|generate|revise|rewrite|redo|start|continue|approve|reject|make)\b|\b(re)?run\b.*\btests?\b/i;
const MAX_WORDS = 14;

export function isStatusQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.split(/\s+/).length > MAX_WORDS) return false;
  // "Build" is a stage's name in a completion question ("has build plan finished?"), not an order.
  if (COMPLETION_PATTERN.test(trimmed) && !WORK_PATTERN.test(trimmed.replace(/\bbuild\b/gi, ''))) return true;
  return STATUS_PATTERN.test(trimmed) && !WORK_PATTERN.test(trimmed);
}

export interface StatusInputs {
  projectName: string;
  stages: StageView[];
  approval: ApprovalRequest | null;
  run: RunStatus;
  lastStep: string | null;
  /** True facts about what is on disk that the stage list does not show (for example a process whose diagram was never drawn). */
  evidence?: string[];
}

const RUN_TEXT: Record<RunStatus, string> = {
  idle: 'Nothing is running right now.',
  queued: 'Your last message is queued and will start shortly.',
  running: 'Work is in progress.',
  waiting: 'I am waiting on you.',
  failed: 'The last run stopped before it finished.',
  cancelled: 'The last run was cancelled.',
  complete: 'Everything is finished.',
};

function list(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The stage a question names (the longest label found in it, so "build plan" is not read as "build"), or null. */
function namedStage(question: string, stages: StageView[]): StageView | null {
  const text = question.toLowerCase();
  return stages.filter((s) => text.includes(s.label.toLowerCase())).sort((a, b) => b.label.length - a.label.length)[0] ?? null;
}

export function answerStatus({ projectName, stages, approval, run, lastStep, evidence = [] }: StatusInputs, question = ''): string {
  const done = stages.filter((s) => s.status === 'done' || s.status === 'skipped');
  const current = stages.find((s) => s.status !== 'done' && s.status !== 'skipped') ?? null;
  const lines: string[] = [];

  const asked = COMPLETION_PATTERN.test(question.trim()) ? namedStage(question, stages) : null;
  if (asked) lines.push(asked.status === 'done' || asked.status === 'skipped' ? `Yes. ${asked.label} is finished.` : `No. ${asked.label} is not finished yet.`);
  lines.push(`${projectName}: ${done.length} of ${stages.length} stages are finished.`);
  if (done.length > 0) lines.push(`Finished: ${list(done.map((s) => s.label))}.`);
  if (current === null) {
    lines.push('All stages are complete.');
  } else if (approval) {
    lines.push(`Waiting for you: approve ${approval.stageLabel.toLowerCase()} (version ${approval.version}) or ask for changes.`);
  } else if (current.status === 'failed') {
    lines.push(`${current.label} needs attention: ${current.note ?? 'it did not pass its checks'}.`);
  } else if (current.status === 'stale') {
    lines.push(`${current.label} has to be redone because an earlier stage changed.`);
  } else {
    lines.push(`Now: ${current.label.toLowerCase()}.`);
  }
  lines.push(...evidence);
  if (lastStep && run === 'running') lines.push(`Latest step: ${lastStep.toLowerCase()}.`);
  lines.push(RUN_TEXT[run]);
  if (current?.status === 'active' && !approval && (run === 'idle' || run === 'failed' || run === 'cancelled')) {
    lines.push('This stage is not finished. Send "continue" and I will resume it.');
  }
  return lines.join(' ');
}
