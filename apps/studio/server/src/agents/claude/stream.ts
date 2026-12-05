/**
 * Turns Claude Code's `--output-format stream-json` lines into the few facts Studio may use.
 *
 * This is the privacy boundary: model reasoning (`thinking` blocks and `thinking_tokens`), hook output, tool
 * results (only the id of a finished call does) and rate-limit warnings never leave this function. Only the main agent's text (a subagent's never), the
 * names and inputs of tool calls (used to pick a plain-language label, never shown), the session id and the final result do.
 */
import { classify } from '../../permissions.js';
import type { StreamFact } from '../types.js';

interface RawBlock {
  type?: string;
  id?: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
}

export function parseStreamLine(line: string): StreamFact[] {
  const trimmed = line.trim();
  if (trimmed === '') return [];
  let event: Record<string, any>;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') {
    const facts: StreamFact[] = [{ kind: 'init', sessionId: event.session_id }];
    if (typeof event.model === 'string' && event.model !== '') facts.push({ kind: 'model', id: event.model });
    return facts;
  }
  if (event.type === 'system' && event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
    // Every running background task, each time. Only how many are helpers leaves; a command left running (a server) is not one.
    const helpers = event.tasks.filter((t: { task_type?: unknown } | null) => t?.task_type === 'local_agent' || t?.task_type === 'local_workflow');
    return [{ kind: 'helpers', running: helpers.length }];
  }
  if (event.type === 'assistant') {
    const blocks: RawBlock[] = Array.isArray(event.message?.content) ? event.message.content : [];
    // A message with a parent tool call comes from a subagent: only the name of what it did is kept, never its words.
    const parentId = typeof event.parent_tool_use_id === 'string' ? event.parent_tool_use_id : undefined;
    const facts: StreamFact[] = [];
    for (const block of blocks) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        if (parentId === undefined) facts.push({ kind: 'text', text: block.text });
      } else if (block.type === 'tool_use' && typeof block.name === 'string') {
        facts.push({
          kind: 'tool', name: block.name, input: block.input ?? {},
          ...(typeof block.id === 'string' ? { id: block.id } : {}),
          ...(parentId !== undefined ? { parentId } : {}),
        });
      }
      // every other block type, including `thinking`, is dropped on purpose
    }
    // The documented error on an assistant message: rate_limit is a 429 against the quota, overloaded a 529 (not a limit).
    if (event.error === 'rate_limit') facts.push({ kind: 'limit', resetsAt: null, creditsRequired: false });
    else if (event.error === 'overloaded') facts.push({ kind: 'busy' });
    return facts;
  }
  if (event.type === 'user') {
    // A tool result: its content is never kept, only the id of the call it answers, so Studio can tell a helper has finished.
    // A subagent's own tool results (they carry a parent) say nothing the main agent's do not.
    if (typeof event.parent_tool_use_id === 'string') return [];
    const blocks: RawBlock[] = Array.isArray(event.message?.content) ? event.message.content : [];
    return blocks.flatMap((b: RawBlock & { tool_use_id?: unknown }): StreamFact[] =>
      b.type === 'tool_result' && typeof b.tool_use_id === 'string' ? [{ kind: 'toolDone', id: b.tool_use_id }] : []);
  }
  if (event.type === 'rate_limit_event') {
    // Only a refusal counts (status "allowed" and "allowed_warning" are routine); what leaves is whether and when, as a number.
    if (event.rate_limit_info?.status !== 'rejected') return [];
    const info = event.rate_limit_info;
    const at = info.resetsAt;
    const credits = [info.errorCode, info.error_code, event.errorCode, event.error_code].includes('credits_required');
    return [{ kind: 'limit', resetsAt: typeof at === 'number' && Number.isFinite(at) ? at : null, creditsRequired: credits }];
  }
  if (event.type === 'result') {
    const denied: string[] = Array.isArray(event.permission_denials)
      ? event.permission_denials.map((d: { tool_name?: string }) => d.tool_name ?? 'a tool')
      : [];
    // What was refused, for the server's own log. It is never sent to the browser.
    const details: string[] = Array.isArray(event.permission_denials)
      ? event.permission_denials.map((d: { tool_name?: string; tool_input?: { command?: unknown; file_path?: unknown } }) =>
          `${d.tool_name ?? 'a tool'}: ${String(d.tool_input?.command ?? d.tool_input?.file_path ?? '').slice(0, 1000)}`)
      : [];
    // A refused command that belongs to a permission class: only the class and the matched prefix (`npm install`) are kept, never the arguments.
    const needs: StreamFact[] = Array.isArray(event.permission_denials)
      ? event.permission_denials.flatMap((d: { tool_name?: string; tool_input?: { command?: unknown } }): StreamFact[] => {
          const hit = d.tool_name === 'Bash' && typeof d.tool_input?.command === 'string' ? classify(d.tool_input.command) : null;
          return hit ? [{ kind: 'denied', classId: hit.classId, command: hit.prefix }] : [];
        })
      : [];
    const status = event.api_error_status;
    const signal: StreamFact[] = status === 429 ? [{ kind: 'limit', resetsAt: null, creditsRequired: false }] : status === 529 ? [{ kind: 'busy' }] : [];
    return [...signal, ...needs, {
      kind: 'result',
      isError: event.is_error === true,
      sessionId: typeof event.session_id === 'string' ? event.session_id : null,
      text: typeof event.result === 'string' ? event.result : '',
      deniedTools: denied,
      deniedDetails: details,
    }];
  }
  return [];
}
