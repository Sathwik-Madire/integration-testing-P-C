import { Play } from 'lucide-react';
import { useState } from 'react';
import { primary } from '../lib/ui';

interface Props {
  /** The stage that was started and not finished, in the person's words. */
  stageLabel: string;
  agentName: string;
  /** Sends the message that resumes the agent; rejects with a readable message when it cannot. */
  onContinue: () => Promise<void>;
}

/** Shown while nothing runs and a stage is unfinished: one press resumes the agent on the saved session, the same as typing "continue". */
export function ContinueCard({ stageLabel, agentName, onContinue }: Props) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go() {
    setWorking(true);
    setError(null);
    try {
      await onContinue();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not continue.');
    } finally {
      setWorking(false);
    }
  }

  return (
    <section aria-label="Continue" className="mx-3 mb-3 flex flex-wrap items-center gap-3 rounded-[12px] border border-rule bg-raised p-3">
      <p className="m-0 min-w-0 flex-1 text-label text-ink">
        <span className="font-semibold">{stageLabel}</span> is not finished and nothing is running. {agentName} picks it up where it stopped.
      </p>
      <button type="button" className={`${primary} inline-flex items-center gap-2`} disabled={working} onClick={() => void go()}>
        <Play size={14} aria-hidden="true" /> {working ? 'Continuing…' : 'Continue'}
      </button>
      {error && <p role="alert" className="m-0 basis-full text-label text-reef">{error}</p>}
    </section>
  );
}
