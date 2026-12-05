import { useState } from 'react';
import { api, ApiError } from '../api/client';
import { usePegaPlan } from '../hooks/usePegaProject';
import { primary } from '../lib/ui';
import { PegaBuildPanel } from './PegaBuildPanel';
import { NeedsAdmin } from './NeedsAdmin';

/**
 * The next thing a Pega project waits for, in the chat where the person is looking: approve the written plan, then build.
 * Without it the person types "build it" into a chat that can only answer questions, and the buttons stay out of sight on another page.
 */
export function PegaNextStep({ slug, target, busy, onStarted }: { slug: string; /** The engine the project was started for; null for a project made before targets existed. */ target: string | null; busy: boolean; onStarted: () => void }) {
  const { plan, reload } = usePegaPlan(slug, busy);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!plan || (plan.state !== 'review' && plan.state !== 'approved')) return null;

  async function approve() {
    setWorking(true);
    setError(null);
    try {
      await api.pegaPlanApprove(slug);
      reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not approve the plan. Try again.');
    } finally {
      setWorking(false);
    }
  }

  return (
    <section aria-label="Next step" className="mx-3 mb-3 rounded-[12px] border border-rule bg-raised p-3">
      {plan.state === 'review' ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="m-0 min-w-0 flex-1 text-label text-ink">The implementation plan is ready. Read it under Implementation plan, then approve it: the application is built from the approved plan.</p>
          <NeedsAdmin action="pega.plan.approve"><button type="button" className={primary} disabled={working || busy} onClick={() => void approve()}>{working ? 'Approving…' : 'Approve plan'}</button></NeedsAdmin>
        </div>
      ) : (
        <PegaBuildPanel slug={slug} target={target} approved disabled={busy} onStarted={onStarted} />
      )}
      {error && <p role="alert" className="m-0 mt-2 text-label text-reef">{error}</p>}
    </section>
  );
}
