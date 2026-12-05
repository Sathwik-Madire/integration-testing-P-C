import { CircleAlert, Clock, LoaderCircle, Square } from 'lucide-react';
import type { RunStatus } from '../../../shared/types';

/**
 * What the project is doing right now, in words. Always mounted as a polite live region so a screen reader
 * hears each change; it renders nothing visible while the project is simply ready. While a step is running the
 * conversation already shows it with a spinner, so this line is spoken but not drawn a second time.
 */
export function RunLine({ run, currentStep }: { run: RunStatus; currentStep: string | null }) {
  let content: React.ReactNode = null;
  const shownInChat = run === 'running' && currentStep !== null;
  if (run === 'running') {
    content = (
      <>
        <LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
        <span>Working{currentStep ? `: ${currentStep.charAt(0).toLowerCase()}${currentStep.slice(1)}` : ''}</span>
      </>
    );
  } else if (run === 'queued') {
    content = (
      <>
        <Clock size={15} aria-hidden="true" />
        <span>Your message is queued and starts when the current step finishes.</span>
      </>
    );
  } else if (run === 'waiting') {
    content = (
      <>
        <CircleAlert size={15} aria-hidden="true" className="text-lantern" />
        <span>Waiting for you.</span>
      </>
    );
  } else if (run === 'failed') {
    content = (
      <>
        <CircleAlert size={15} aria-hidden="true" className="text-reef" />
        <span>The last run stopped before it finished.</span>
      </>
    );
  } else if (run === 'cancelled') {
    content = (
      <>
        <Square size={13} aria-hidden="true" />
        <span>Stopped.</span>
      </>
    );
  }
  return (
    <div role="status" aria-live="polite" className={`px-4 text-label text-ink ${shownInChat ? '' : 'min-h-9 py-2'}`}>
      {content && <p className={shownInChat ? 'sr-only' : 'm-0 flex items-center gap-2'}>{content}</p>}
    </div>
  );
}
