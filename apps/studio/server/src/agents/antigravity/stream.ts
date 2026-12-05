import type { StreamFact } from '../types.js';

/**
 * Turns `agy -p --output-format stream-json` lines into the few facts Studio may use. Shapes follow Google's headless
 * docs (see NOTES.md); none has been proven by a real run. Text arrives as many deltas, which would split into many
 * messages, so the reply is read once from the closing `result` event instead. Thinking tokens, usage and tool details
 * never leave this function, and every line that is not on the whitelist is dropped.
 */
export function parseLine(line: string): StreamFact[] {
  const trimmed = line.trim();
  if (trimmed === '') return [];
  let event: Record<string, any>;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (typeof event !== 'object' || event === null || typeof event.event !== 'string') return [];
  if (event.event === 'init') return typeof event.conversation_id === 'string' ? [{ kind: 'init', sessionId: event.conversation_id }] : [];
  if (event.event === 'step_update') {
    const step = event.step_update;
    return step?.state === 'ACTIVE' && typeof step.tool_name === 'string' ? [{ kind: 'tool', name: step.tool_name, input: {} }] : [];
  }
  if (event.event === 'result' && typeof event.result === 'object' && event.result !== null) {
    const { response, status, conversation_id: id } = event.result;
    const facts: StreamFact[] = [];
    if (typeof response === 'string' && response.trim() !== '') facts.push({ kind: 'text', text: response });
    facts.push({ kind: 'result', isError: status !== 'SUCCESS', sessionId: typeof id === 'string' ? id : null, text: '', deniedTools: [], deniedDetails: [] });
    return facts;
  }
  return [];
}
