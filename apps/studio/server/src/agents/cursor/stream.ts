import type { StreamFact } from '../types.js';

/**
 * Turns `cursor-agent -p --output-format stream-json` lines into the few facts Studio may use. Shapes follow Cursor's
 * output-format docs (see NOTES.md); none has been proven by a real run. Tool results, file text and the echoed user
 * prompt never leave this function, and every line that is not on the whitelist is dropped.
 */

// The names the label rules know (Claude Code's), for the tools Cursor names `<name>ToolCall`.
const TOOL_NAMES: Record<string, string> = {
  readToolCall: 'Read', writeToolCall: 'Write', editToolCall: 'Edit', shellToolCall: 'Bash', globToolCall: 'Glob', grepToolCall: 'Grep', lsToolCall: 'Glob',
};

// Only these arguments are kept, under the names the label rules read.
const ARGS: Record<string, string> = { path: 'file_path', command: 'command', pattern: 'pattern' };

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
  const sessionId = typeof event.session_id === 'string' ? event.session_id : null;
  if (event.type === 'system' && event.subtype === 'init') return sessionId ? [{ kind: 'init', sessionId }] : [];
  if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
    const text = event.message.content.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('');
    return text.trim() === '' ? [] : [{ kind: 'text', text }];
  }
  if (event.type === 'tool_call' && event.subtype === 'started' && typeof event.tool_call === 'object' && event.tool_call !== null) {
    const [key] = Object.keys(event.tool_call);
    if (key === undefined) return [];
    const body = event.tool_call[key];
    if (key === 'function') return typeof body?.name === 'string' ? [{ kind: 'tool', name: body.name, input: {} }] : [];
    const input: Record<string, unknown> = {};
    for (const [from, to] of Object.entries(ARGS)) if (typeof body?.args?.[from] === 'string') input[to] = body.args[from];
    return [{ kind: 'tool', name: TOOL_NAMES[key] ?? key.replace(/ToolCall$/, ''), input }];
  }
  if (event.type === 'result') return [{ kind: 'result', isError: event.is_error === true, sessionId, text: '', deniedTools: [], deniedDetails: [] }];
  return [];
}
