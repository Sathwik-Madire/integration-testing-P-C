import { useId, useState } from 'react';
import type { QuickChoice } from '../../../shared/choice';
/** Small pill buttons: quick replies sit quietly above the message box. */
const chip = 'min-h-8 rounded-full border border-control bg-surface px-3 py-1 text-label text-ink transition hover:border-ink active:scale-[0.97] disabled:cursor-not-allowed disabled:text-haze';
const field = 'min-h-9 min-w-[12rem] flex-1 rounded-[10px] border border-control bg-surface px-3 py-1.5 text-label text-ink placeholder:text-haze focus:border-ink focus:outline-none';
const chipPrimary = 'min-h-8 rounded-full bg-course px-3 py-1 text-label font-semibold text-course-ink transition-colors hover:bg-course-hover active:scale-[0.97] disabled:cursor-not-allowed disabled:bg-raised disabled:text-haze';

interface Props {
  agentName: string;
  /** The answers the agent offered, recommended first; none leaves only the generic recommendation button. */
  choices: QuickChoice[];
  /** Offer "Accept all recommendations" too: only for a planning interview, whose remaining questions it settles in one go. */
  all?: boolean;
  /** Sends the person's reply in the chat, exactly as if they typed it; rejects with a readable message. */
  onReply: (text: string) => Promise<void>;
}

/**
 * While a question waits: the agent's own options as buttons, its recommendation first, then the generic "use the recommendation", then "Other": a small
 * field for an answer that is none of the options. Typing another answer in the message box still works. A button only sends words, as typed text would; it never approves a stage
 * (approving is the card's own, explicit action for one version).
 */
export function QuickReplies({ agentName, choices, all = false, onReply }: Props) {
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [custom, setCustom] = useState(false);
  const [own, setOwn] = useState('');
  const ownId = useId();

  async function reply(text: string) {
    setWorking(text);
    setError(null);
    try {
      await onReply(text);
      setOwn('');
      setCustom(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send your answer.');
    } finally {
      setWorking(null);
    }
  }

  return (
    <section aria-label="Answer the question" className="px-4 pb-2" title={`${agentName}'s recommendation comes first. You can also type your own answer.`}>
      <div className="flex flex-wrap gap-1.5">
        {choices.map((choice) => (
          <button
            key={choice.reply} type="button" className={choice.recommended ? chipPrimary : chip}
            disabled={working !== null} onClick={() => void reply(choice.reply)}
          >
            {choice.label}{choice.recommended ? ' (recommended)' : ''}
          </button>
        ))}
        {choices.length === 0 || !choices.some((c) => c.recommended) ? (
          <button type="button" className={choices.length === 0 ? chipPrimary : chip} disabled={working !== null} onClick={() => void reply('recommended')}>Use the recommendation</button>
        ) : null}
        {all && <button type="button" className={chip} disabled={working !== null} onClick={() => void reply('accept all recommendations')}>Accept all recommendations</button>}
        <button type="button" className={chip} aria-expanded={custom} disabled={working !== null} onClick={() => setCustom(!custom)}>Other: type your own option</button>
      </div>
      {choices.length === 0 && !custom && (
        <p className="m-0 mt-2 text-label text-haze">There are no ready-made options for this question. Use the recommendation, or choose "Other" and type your own answer.</p>
      )}
      {custom && (
        <form className="mt-2 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (own.trim() !== '') void reply(own.trim()); }}>
          <label htmlFor={ownId} className="sr-only">Your own answer</label>
          <input
            id={ownId} className={field} type="text" autoFocus autoComplete="off" value={own} maxLength={2000} placeholder="Type your own option here"
            onChange={(e) => setOwn(e.target.value)}
          />
          <button type="submit" className={chipPrimary} disabled={working !== null || own.trim() === ''}>Send my answer</button>
        </form>
      )}
      {error && <p role="alert" className="m-0 mt-2 text-label text-reef">{error}</p>}
    </section>
  );
}
