import { Info } from 'lucide-react';
import type { MessageRole } from '../../../shared/types';
import { Markdown } from './Markdown';

const FENCED = /```[\s\S]*?(```|$)/g;
// The running application's addresses are what a person asks for: shown as plain text so they become links.
const LOCAL_ADDRESS = /`(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?[^`\s]*)`/gi;
const PATHLIKE = /`[^`\n]*(?:[\\/]|\.[a-z]{1,5}\b)[^`\n]*`/gi;

/** Backstop to the instruction the coding agent is given: a reply never shows code blocks, commands or file paths. */
export function plainReply(text: string): string {
  return text.replace(FENCED, '').replace(LOCAL_ADDRESS, '$1').replace(PATHLIKE, 'the file').replace(/\n{3,}/g, '\n\n').trim();
}

export function Message({ role, text, agentName = 'Your coding agent', model, first = true }: { role: MessageRole; text: string; agentName?: string; /** The model's display name, kept as a tooltip on the agent's name. */ model?: string; /** The agent's name shows above its first reply in a row only. */ first?: boolean }) {
  if (role === 'user') {
    return (
      <div className="panel-enter ml-auto w-fit max-w-[80%] rounded-[12px] rounded-br-[3px] border border-[color-mix(in_srgb,var(--course)_25%,var(--surface))] bg-[color-mix(in_srgb,var(--course)_12%,var(--surface))] px-4 py-2.5 text-ink">
        <span className="sr-only">You said: </span>
        <p className="m-0 whitespace-pre-wrap">{text}</p>
      </div>
    );
  }
  if (role === 'status') {
    return (
      <p className="m-0 flex items-start gap-2 text-haze">
        <Info size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
        <span>{text}</span>
      </p>
    );
  }
  return (
    <div className="panel-enter mr-auto min-w-0 max-w-[88%] rounded-[12px] rounded-bl-[3px] border border-rule bg-surface px-4 py-3">
      {first && <p className="m-0 mb-1 text-small font-medium text-haze" title={model}>{agentName.charAt(0).toUpperCase() + agentName.slice(1)}</p>}
      <Markdown variant="chat">{plainReply(text)}</Markdown>
    </div>
  );
}
