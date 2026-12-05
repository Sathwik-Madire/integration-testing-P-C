import { KeyRound } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import { personMissing, requestLink, watchPerson } from '../api/person';
import { secondary } from '../lib/ui';

const SHOWN = 'A link is now in the window where you started Studio. Open it there. If you see none, close Studio and start it again from a terminal window.';
const NO_WINDOW = 'Studio cannot show a link, because it was not started from a terminal window. Close Studio, start it again from a terminal window, and open the link it shows.';
const NO_ANSWER = 'Studio is not responding. Check that it is still running, then try again.';

/** Shown across the page when Studio does not recognise it, usually after Studio restarted: what to do, in plain words. */
export function PersonNotice() {
  const missing = useSyncExternalStore(watchPerson, personMissing);
  const [said, setSaid] = useState<string | null>(null);
  if (!missing) return null;

  const ask = () => requestLink().then((shown) => setSaid(shown ? SHOWN : NO_WINDOW), () => setSaid(NO_ANSWER));

  return (
    <div role="alert" aria-label="Open Studio from its link" className="shrink-0 border-b border-lantern bg-surface px-4 py-3 sm:px-6 lg:px-8">
      <h2 className="m-0 flex items-center gap-2 text-body font-semibold text-ink">
        <KeyRound size={16} aria-hidden="true" className="shrink-0 text-lantern" /> Open Studio from its link to make changes
      </h2>
      <p className="m-0 mt-1 max-w-prose text-label text-ink">You can look around, but Studio changes nothing from this page yet. Go to the window where you started Studio and open the link it shows. You need to do this again each time Studio restarts.</p>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
        <button type="button" className={secondary} onClick={() => void ask()}>Show the link again</button>
        {said && <p role="status" className="m-0 max-w-prose text-label text-ink">{said}</p>}
      </div>
    </div>
  );
}
