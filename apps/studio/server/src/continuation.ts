import type { StageView } from '../../shared/types.js';

/** A message that only asks the agent to go on ("continue", "carry on"). Anything else the person wrote is theirs and goes to the agent as it is. */
const CONTINUE_WORDS = /^(continue|go on|carry on|resume|keep going|proceed)[.!]?$/i;

export const isContinueRequest = (text: string): boolean => CONTINUE_WORDS.test(text.trim());

export interface ContinueFacts {
  /** The project's folder, relative to the repository, as the engine commands take it. */
  projectRef: string;
  /** The stage that is not finished, as the engine's record has it; null when nothing is left. */
  stage: Pick<StageView, 'id' | 'label' | 'status'> | null;
  /** True things found on disk that the stage list does not show (see bpmn-evidence.ts). */
  evidence: string[];
}

/**
 * What the agent is told when the person (or Studio, after a run that stopped by itself) says "continue". The bare word is not enough: the agent remembers
 * its own last messages, which may say a helper is working or a stage is done, and a helper never carries on between messages. So it gets the facts as the
 * engine's record and the files have them, and is told to do the work itself in this turn.
 */
export function continuationPrompt({ projectRef, stage, evidence }: ContinueFacts): string {
  if (stage === null) {
    return 'Continue. Studio\'s record shows every stage finished, so nothing is left to build: say so in one sentence and list the outputs, or ask the person what they want next.';
  }
  const lines = [
    `Continue ${stage.label.toLowerCase()} from where it stopped, and do the work now, in this turn. Do not announce it first.`,
    'What is true now (from Studio\'s record and the files, not from your memory):',
    `- ${stage.label} is not finished. The engine records it as "${stage.status}".`,
    ...evidence.map((line) => `- ${line}`),
    '- No helper agent is running. Helpers (Brickwright, Plumbline) do not carry on between messages, so anything you said earlier about a helper working is no longer true. Do the work yourself, or start a new helper and wait for its result in this turn.',
    '- A command Studio refused earlier must not be repeated in the same form. Inline interpreter code (python -c, node -e) is refused: put a script in a file and run that.',
  ];
  if (stage.status !== 'active') {
    lines.push(`- The engine never started this stage. Register it first with node .claude/skills/orkest-core/scripts/generation-state/engine.js (start for a code stage, new-version for a document stage), --project ${projectRef} --stage "${stage.id}", so Studio can see the progress.`);
  }
  lines.push('Finish with the stage\'s own gate and the list of files it produced. Never end a message with a promise: do the next thing instead of saying you will.');
  return lines.join('\n');
}
