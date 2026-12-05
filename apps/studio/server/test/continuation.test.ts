import { describe, expect, it } from 'vitest';
import { continuationPrompt, isContinueRequest } from '../src/continuation.js';
import { endedOnPromise } from '../src/run-outcome.js';

describe('endedOnPromise: a turn that announced work and then ended', () => {
  it.each([
    'Resuming Brickwright agent that was working on Stage 2. Let me check its progress:',
    'Agent resumed. Let me check what files Brickwright may have created:',
    'Checking Stage 2 completion status:',
    'Currently waiting for Brickwright to complete Stage 2 (BPMN, DMN, forms). Will report when finished.',
    'Both processes created. Now I will validate them and write the forms...',
    "I'll carry on once the helper answers.",
    'Next, I am going to lay out the diagram',
  ])('is true for %j', (text) => expect(endedOnPromise(text)).toBe(true));

  it.each([
    '',
    'Stage 2 is complete. All gates passed (exit 0).',
    'Which Camunda version do you want to build on?',
    'Shall I continue?',
    'Done.',
    `${'A long, finished explanation of what was built. '.repeat(30)}Let me know:`,
  ])('is false for %j', (text) => expect(endedOnPromise(text)).toBe(false));
});

describe('isContinueRequest', () => {
  it.each(['continue', 'Continue.', 'go on', 'carry on', 'resume', 'keep going', 'proceed'])('is true for %j', (text) => expect(isContinueRequest(text)).toBe(true));
  it.each(['continue with the screens but make the header red', 'do not continue', 'what is the status?', ''])('is false for %j', (text) => expect(isContinueRequest(text)).toBe(false));
});

describe('continuationPrompt', () => {
  const base = { projectRef: 'projects/loan', stage: { id: 'bpmn', label: 'Process design', status: 'pending' as const }, evidence: [] as string[] };

  it('tells the agent what is true now, so it does not trust its own memory of a helper that is gone', () => {
    const text = continuationPrompt({ ...base, evidence: ['paymentApplicationCase.bpmn has no diagram yet.'] });
    expect(text).toContain('Process design');
    expect(text).toContain('paymentApplicationCase.bpmn has no diagram yet.');
    expect(text).toMatch(/No helper agent is running/);
    expect(text).toMatch(/do the work yourself/i);
    expect(text).toMatch(/never end .* promise/i);
  });

  it('makes the agent register a stage the engine never started, naming the engine record', () => {
    const text = continuationPrompt(base);
    expect(text).toContain('generation-state/engine.js');
    expect(text).toContain('projects/loan');
    expect(text).toContain('"bpmn"');
  });

  it('does not tell the agent to register a stage the engine already has active', () => {
    expect(continuationPrompt({ ...base, stage: { ...base.stage, status: 'active' } })).not.toContain('generation-state/engine.js');
  });

  it('still gives sound guidance when every stage is finished or none is known', () => {
    const text = continuationPrompt({ projectRef: 'projects/loan', stage: null, evidence: [] });
    expect(text).toMatch(/nothing is left/i);
  });
});
