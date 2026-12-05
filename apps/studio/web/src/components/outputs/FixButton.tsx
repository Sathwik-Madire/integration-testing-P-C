import { Wrench } from 'lucide-react';
import { useState } from 'react';
import type { FixMessage } from '../../../../shared/fix-prompts';
import type { FixControl } from '../../hooks/useFix';

const style = 'inline-flex h-8 items-center gap-1.5 rounded-full border border-plate-ink px-3 text-label font-semibold text-plate-ink transition-colors hover:bg-plate-rule disabled:cursor-not-allowed disabled:border-plate-rule disabled:text-plate-haze disabled:hover:bg-transparent';

/**
 * "Fix this" beside one failing item. It asks the coding agent to fix exactly that item and shows what is happening next to it:
 * "Fixing…" while the agent works, and, if the item still fails after the run, a plain line saying so (the button comes back).
 * `stillFailing` is the item's own latest failure line, shown only after a try.
 */
export function FixButton({ control, id, message, label = 'Fix this', stillFailing }: { control: FixControl; id: string; message: FixMessage; label?: string; stillFailing?: string }) {
  const [error, setError] = useState<string | null>(null);
  const state = control.state(id);
  const fixing = state === 'fixing';
  const disabled = control.reason !== null || fixing;
  const reasonId = `${id}-why`.replace(/[^A-Za-z0-9_-]/g, '-');

  async function press() {
    setError(null);
    try {
      await control.fix(id, message);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The request could not be sent. Try again.');
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <button type="button" className={style} disabled={disabled} aria-describedby={control.reason !== null && !fixing ? reasonId : undefined} onClick={() => void press()}>
        <Wrench size={14} aria-hidden="true" />
        {fixing ? 'Fixing…' : label}
      </button>
      {control.reason !== null && !fixing && <span id={reasonId} className="text-small text-plate-haze">{control.reason}</span>}
      {state === 'tried' && <span role="status" className="text-label font-semibold text-reef">Still failing after the fix{stillFailing ? `: ${stillFailing}` : '.'}</span>}
      {error && <span role="alert" className="text-label text-reef">{error}</span>}
    </div>
  );
}
