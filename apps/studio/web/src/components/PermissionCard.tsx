import { ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import type { PermissionDecisionStatus } from '../../../shared/types';
import { primary, secondary } from '../lib/ui';
import { NeedsAdmin } from './NeedsAdmin';

interface Props {
  title: string;
  explanation: string;
  /** The matched command prefix, shown only behind Technical details. */
  command: string | null;
  status: PermissionDecisionStatus;
  /** What this agent can do with a yes, when it cannot take it from Studio. */
  note: string | null;
  /** Sends the answer; rejects with a readable message when it cannot. */
  onDecide: (decision: 'allow' | 'decline') => Promise<void>;
}

const answered: Record<Exclude<PermissionDecisionStatus, 'pending'>, string> = {
  allowed: 'You accepted. Studio gave the agent this permission and let it carry on.',
  declined: 'You declined. The agent was told to carry on without it.',
};

/** A question for the person in the chat: the agent needs something that is closed until you decide. Two plain buttons; one question at a time. */
export function PermissionCard({ title, explanation, command, status, note, onDecide }: Props) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function decide(decision: 'allow' | 'decline') {
    setWorking(true);
    setError(null);
    try {
      await onDecide(decision);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not record your answer.');
    } finally {
      setWorking(false);
    }
  }

  return (
    <section aria-label={`Question: ${title}`} className="rounded-[12px] border border-[color-mix(in_srgb,var(--course)_35%,var(--surface))] bg-[color-mix(in_srgb,var(--course)_8%,var(--surface))] p-3">
      <h2 className="m-0 flex items-center gap-2 text-body font-semibold text-ink">
        <ShieldCheck size={16} aria-hidden="true" className="shrink-0 text-course" /> {title}
      </h2>
      <p className="m-0 mt-1 max-w-prose text-label text-ink">{explanation}</p>
      {note && <p className="m-0 mt-1 max-w-prose text-label text-haze">{note}</p>}
      {command && (
        <details className="mt-1 text-label text-haze">
          <summary className="cursor-pointer select-none">Technical details</summary>
          <p className="m-0 mt-1">The agent tried a command starting with <code className="font-mono text-ink">{command}</code>.</p>
        </details>
      )}
      {status === 'pending' ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <NeedsAdmin action="permissions.decide"><button type="button" className={primary} disabled={working} onClick={() => void decide('allow')}>Accept</button></NeedsAdmin>
          <NeedsAdmin action="permissions.decide"><button type="button" className={secondary} disabled={working} onClick={() => void decide('decline')}>Decline</button></NeedsAdmin>
        </div>
      ) : (
        <p role="status" className="m-0 mt-2 text-label font-semibold text-ink">{answered[status]}</p>
      )}
      {error && <p role="alert" className="m-0 mt-2 text-label text-reef">{error}</p>}
    </section>
  );
}
