import { classify } from '../../permissions.js';
import type { StreamFact } from '../types.js';

/**
 * Turns `codex exec --json` lines into the few facts Studio may use. Shapes follow OpenAI's non-interactive docs and a
 * community cheatsheet (see NOTES.md); none has been proven by a real run. Reasoning, command output, file contents and
 * token usage never leave this function, and every line that is not on the whitelist is dropped.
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
  if (typeof event !== 'object' || event === null || typeof event.type !== 'string') return [];
  const item = event.item;
  switch (event.type) {
    case 'thread.started':
      return typeof event.thread_id === 'string' ? [{ kind: 'init', sessionId: event.thread_id }] : [];
    case 'item.completed':
      if (item?.type === 'agent_message' && typeof item.text === 'string' && item.text.trim() !== '') return [{ kind: 'text', text: item.text }];
      if (item?.type === 'command_execution' && typeof item.id === 'string') {
        // Only whether the command worked leaves, and, for a refusal, the class and the matched prefix (Codex marks a command the person's rules refused as declined, and prints a line starting "Rejected").
        const refused = item.status === 'declined' || (typeof item.aggregated_output === 'string' && /^\s*Rejected/.test(item.aggregated_output));
        const hit = refused && typeof item.command === 'string' ? classify(item.command) : null;
        return [{ kind: 'toolDone', id: item.id, ok: !refused && item.exit_code === 0 }, ...(hit ? [{ kind: 'denied' as const, classId: hit.classId, command: hit.prefix }] : [])];
      }
      if (item?.type === 'file_change') {
        const first = Array.isArray(item.changes) ? item.changes[0] : null;
        return [{ kind: 'tool', name: 'Edit', input: typeof first?.path === 'string' ? { file_path: first.path } : {} }];
      }
      return [];
    case 'item.started':
      if (item?.type === 'command_execution' && typeof item.command === 'string') return [{ kind: 'tool', name: 'Bash', input: { command: item.command }, ...(typeof item.id === 'string' ? { id: item.id } : {}) }];
      if (item?.type === 'mcp_tool_call' && typeof item.tool === 'string') return [{ kind: 'tool', name: item.tool, input: {} }];
      return [];
    case 'turn.failed':
      return [{ kind: 'error', message: String(event.error?.message ?? 'turn failed') }];
    default:
      return [];
  }
}
