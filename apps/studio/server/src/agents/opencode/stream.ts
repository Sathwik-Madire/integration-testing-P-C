import type { StreamFact } from '../types.js';

/**
 * Turns `opencode run --format json` lines into the few facts Studio may use. Every event is one JSON line
 * `{type, timestamp, sessionID, ...}`; there is no init or result event, so the session id comes from any event
 * and the ending is the process exit. `reasoning`, step bookkeeping and tool output never leave this function.
 */

// The names the label rules know (Claude Code's), for the tools OpenCode names in lower case.
const TOOL_NAMES: Record<string, string> = {
  bash: 'Bash', read: 'Read', write: 'Write', edit: 'Edit', patch: 'Edit', glob: 'Glob', grep: 'Grep', list: 'Glob',
  todowrite: 'TodoWrite', task: 'Task', skill: 'Skill',
};

export function parseLine(line: string): StreamFact[] {
  const trimmed = line.trim();
  if (trimmed === '') return [];
  let event: Record<string, any>;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (typeof event !== 'object' || event === null || typeof event.type !== 'string') return [];
  const facts: StreamFact[] = [];
  if (typeof event.sessionID === 'string') facts.push({ kind: 'init', sessionId: event.sessionID });
  if (event.type === 'text' && typeof event.part?.text === 'string' && event.part.text.trim() !== '') {
    facts.push({ kind: 'text', text: event.part.text });
  } else if (event.type === 'tool_use' && typeof event.part?.tool === 'string') {
    const input: Record<string, unknown> = { ...(event.part.state?.input ?? {}) };
    if (typeof input.filePath === 'string') input.file_path = input.filePath;
    facts.push({ kind: 'tool', name: TOOL_NAMES[event.part.tool] ?? event.part.tool, input });
  } else if (event.type === 'error') {
    facts.push({ kind: 'error', message: String(event.error?.data?.message ?? event.error?.name ?? 'error') });
  }
  return facts;
}
