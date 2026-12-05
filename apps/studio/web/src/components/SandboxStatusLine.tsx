import { CircleAlert, CircleCheck, LoaderCircle } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { SandboxStatusInfo } from '../../../shared/types';
import { api } from '../api/client';
import { secondary } from '../lib/ui';

interface Props {
  /** True when Settings already holds the environment shown above (saved), so the answer is about it and not about an unsaved edit. */
  saved: boolean;
}

/**
 * Under the "Run through WSL" switch: whether the protected environment exists. Saving with the switch on creates it in the background, so this only shows
 * the progress (it checks again every few seconds while it is being made) and offers to try again when it could not be made.
 */
export function SandboxStatusLine({ saved }: Props) {
  const [status, setStatus] = useState<SandboxStatusInfo | null>(null);
  const [asking, setAsking] = useState(false);

  const look = useCallback(async () => {
    try {
      setStatus(await api.sandboxStatus());
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => { if (saved) void look(); }, [saved, look]);
  useEffect(() => {
    if (!saved || status?.state !== 'preparing') return undefined;
    const timer = setInterval(() => void look(), 3000);
    return () => clearInterval(timer);
  }, [saved, status?.state, look]);

  const prepare = async () => {
    setAsking(true);
    try {
      setStatus(await api.prepareSandbox());
    } catch {
      await look();
    } finally {
      setAsking(false);
    }
  };

  if (!saved) return <p className="m-0 mt-2 max-w-prose text-small text-haze">Save to create this protected environment automatically.</p>;
  if (status === null || status.state === 'off') return null;
  return (
    <div role="status" aria-live="polite" className="mt-2 max-w-prose text-small">
      {status.state === 'preparing' && <p className="m-0 flex items-start gap-2 text-haze"><LoaderCircle size={16} className="mt-0.5 shrink-0 animate-spin" aria-hidden="true" />{status.message}</p>}
      {status.state === 'ready' && <p className="m-0 flex items-start gap-2 text-ink"><CircleCheck size={16} className="mt-0.5 shrink-0" aria-hidden="true" />{status.message}</p>}
      {(status.state === 'failed' || status.state === 'idle') && (
        <div>
          <p className="m-0 flex items-start gap-2 text-haze">{status.state === 'failed' && <CircleAlert size={16} className="mt-0.5 shrink-0 text-reef" aria-hidden="true" />}{status.message}</p>
          <button type="button" className={`${secondary} mt-2`} disabled={asking} onClick={() => void prepare()}>{status.state === 'failed' ? 'Try again' : 'Prepare now'}</button>
        </div>
      )}
    </div>
  );
}
