import { CircleAlert, CircleCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { KeyState, ProviderKeySaved } from '../../../shared/types';
import { api } from '../api/client';
import { primary, secondary } from '../lib/ui';

type Step = 'idle' | 'save' | 'remove';

interface Props {
  /** The environment variable NAME the key is saved under; its SECRET_ form is saved with it. */
  name: string;
  /** What the key field next to this holds. It is sent once, on the person's yes, and is not kept here. */
  value: string;
  /** Where the name stands now: a name that is set offers Revoke, one that is not offers Save. */
  state: KeyState | undefined;
  /** Runs right after a successful save, so the owner of the key field can empty it. */
  onSaved: () => void;
  /** The state after a save or a remove, for the badge. */
  onState: (state: KeyState) => void;
  save?: (name: string, value: string) => Promise<ProviderKeySaved>;
  remove?: (name: string) => Promise<ProviderKeySaved>;
}

/** Said after a revoke when the name is also set outside the secret store, where Studio changes nothing. */
export const ALSO_SET = 'Removed from the secret store. This name is also set on this computer, which Studio does not change.';

/**
 * "Save key on this computer" saves the key's name and its SECRET_ form in the secret store on this computer, and "Revoke key"
 * removes them again, each after one inline question. Only one of the two is offered, by whether the name is set. The key is
 * sent once and the field is emptied; nothing here remembers it.
 */
export function KeySaver({ name, value, state, onSaved, onState, save = (n, v) => api.saveProviderKey(n, v), remove = (n) => api.removeProviderKey(n) }: Props) {
  const [step, setStep] = useState<Step>('idle');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const yes = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const removeTrigger = useRef<HTMLButtonElement>(null);
  const asked = useRef<Step>('idle');

  // Moving into a question puts the keyboard on its "Yes"; leaving it puts the keyboard back on the button that opened it.
  useEffect(() => {
    if (step !== 'idle') yes.current?.focus();
    else if (asked.current === 'save') trigger.current?.focus();
    else if (asked.current === 'remove') removeTrigger.current?.focus();
    asked.current = step;
  }, [step]);

  const both = `${name} and SECRET_${name}`;
  const isSet = state === 'restart' || state === 'found';

  function ask(next: Step) {
    setStatus(null);
    setStep(next);
  }

  async function run(action: 'save' | 'remove') {
    setBusy(true);
    try {
      const result = action === 'save' ? await save(name, value.trim()) : await remove(name);
      setStep('idle');
      if (action === 'save') onSaved();
      // A revoked key is gone for the person even while Studio, started earlier, still holds the old value: the key field comes back at once.
      onState(action === 'remove' ? 'missing' : result.state);
      setStatus({
        ok: true,
        text: action === 'save'
          ? 'Saved in the secret store on this computer.'
          : result.state === 'missing' ? 'Revoked from the secret store.' : ALSO_SET,
      });
    } catch (e) {
      setStep('idle');
      setStatus({ ok: false, text: e instanceof Error ? e.message : action === 'save' ? 'Could not save the key.' : 'Could not remove the key.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 max-w-sm">
      {!isSet && <p className="m-0 text-small text-haze">Saves this key in the secret store on this computer as {name} and SECRET_{name} so the workflow can use it. It is never shown again.</p>}

      {step === 'save' ? (
        <div role="group" aria-label="Confirm saving the key" className="mt-2 rounded-[10px] bg-raised px-3 py-2.5">
          <p className="m-0 text-label text-ink">Save it now as {both}?</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button ref={yes} type="button" className={primary} disabled={busy} onClick={() => void run('save')}>{busy ? 'Saving…' : 'Yes, save it'}</button>
            <button type="button" className={secondary} disabled={busy} onClick={() => setStep('idle')}>Cancel</button>
          </div>
        </div>
      ) : step === 'remove' ? (
        <div role="group" aria-label="Confirm revoking the key" className="mt-2 rounded-[10px] bg-raised px-3 py-2.5">
          <p className="m-0 text-label text-ink">Revoke {both} from the secret store?</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button ref={yes} type="button" className={primary} disabled={busy} onClick={() => void run('remove')}>{busy ? 'Revoking…' : 'Yes, revoke it'}</button>
            <button type="button" className={secondary} disabled={busy} onClick={() => setStep('idle')}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {isSet ? (
            <button ref={removeTrigger} type="button" className={secondary} onClick={() => ask('remove')}>Revoke key</button>
          ) : (
            <button ref={trigger} type="button" className={secondary} disabled={value.trim() === ''} onClick={() => ask('save')}>Save key on this computer</button>
          )}
        </div>
      )}

      <div className="mt-2 min-h-5 text-label" aria-live="polite">
        {status && (
          <p role={status.ok ? 'status' : 'alert'} className={`m-0 inline-flex items-start gap-1.5 ${status.ok ? 'text-buoy' : 'text-reef'}`}>
            {status.ok ? <CircleCheck size={15} className="mt-0.5 shrink-0" aria-hidden="true" /> : <CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden="true" />}
            <span>{status.text}</span>
          </p>
        )}
      </div>
    </div>
  );
}
