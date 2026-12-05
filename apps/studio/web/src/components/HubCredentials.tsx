import { CircleAlert, CircleCheck } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { HUB_CREDENTIALS } from '../../../shared/hub-credentials';
import type { KeyState, ProviderKeySaved, ProviderKeyStatus } from '../../../shared/types';
import { api } from '../api/client';
import { field, primary, secondary } from '../lib/ui';

interface Api {
  status: (names: string[]) => Promise<ProviderKeyStatus>;
  save: (name: string, value: string) => Promise<ProviderKeySaved>;
  remove: (name: string) => Promise<ProviderKeySaved>;
}

const realApi: Api = { status: (n) => api.providerKeys(n), save: (n, v) => api.saveProviderKey(n, v), remove: (n) => api.removeProviderKey(n) };

/** One credential. Not set: only the field and Save. Set: only its name and Revoke. The value is sent once and never shown or kept. */
function Credential({ name, label, state, onState, io }: { name: string; label: string; state: KeyState | undefined; onState: (s: KeyState) => void; io: Api }) {
  const id = useId();
  const [value, setValue] = useState('');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A name that is set offers only Revoke; a name still being looked up offers nothing.
  const isSet = state === 'found' || state === 'restart';

  async function run(action: 'save' | 'remove') {
    setBusy(true);
    setError(null);
    try {
      const result = action === 'save' ? await io.save(name, value.trim()) : await io.remove(name);
      if (action === 'save') setValue('');
      setAsking(false);
      // A revoked variable is gone for the person even while a running Studio may still hold the old value.
      onState(action === 'remove' ? 'missing' : result.state);
    } catch (e) {
      setAsking(false);
      setError(e instanceof Error ? e.message : 'Could not change the credential.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-sm">
      {state === undefined ? (
        <p className="m-0 text-label text-haze"><span className="font-mono text-[0.85em]">{name}</span></p>
      ) : isSet ? (
        <>
          <p className="m-0 inline-flex items-center gap-1.5 text-label text-buoy">
            <CircleCheck size={15} aria-hidden="true" /> <span className="font-mono text-[0.85em]">{name}</span> is saved
          </p>
          {asking ? (
            <div role="group" aria-label={`Confirm revoking ${label}`} className="mt-2 rounded-[10px] bg-raised px-3 py-2.5">
              <p className="m-0 text-label text-ink">Revoke {name} from the secret store?</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" className={primary} disabled={busy} onClick={() => void run('remove')}>{busy ? 'Revoking…' : 'Yes, revoke it'}</button>
                <button type="button" className={secondary} disabled={busy} onClick={() => setAsking(false)}>Cancel</button>
              </div>
            </div>
          ) : (
            <div className="mt-2"><button type="button" className={secondary} onClick={() => setAsking(true)}>Revoke</button></div>
          )}
        </>
      ) : (
        // Not a <form>: this sits inside the Settings form, and a form inside a form is not allowed. Enter saves, like a form would.
        <div>
          <label htmlFor={id} className="block font-mono text-[0.85em]">{name}</label>
          <div className="mt-1 flex gap-2">
            <input
              id={id} type="password" value={value} autoComplete="off" spellCheck={false} aria-label={`${label} (${name})`} onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (value.trim() !== '' && !busy) void run('save'); } }}
              className={`${field} min-w-0 flex-1`}
            />
            <button type="button" className={secondary} disabled={value.trim() === '' || busy} onClick={() => void run('save')}>{busy ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      )}
      <div className="min-h-5 text-label" aria-live="polite">
        {error && <p role="alert" className="m-0 mt-1 inline-flex items-start gap-1.5 text-reef"><CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden="true" /> <span>{error}</span></p>}
      </div>
    </div>
  );
}

/** The Camunda Hub credentials, kept in the secret store on this computer. Studio reads them from there only when a Hub action is started. */
export function HubCredentials({ io = realApi, onChange }: { io?: Api; onChange?: (allSaved: boolean) => void }) {
  const [states, setStates] = useState<ProviderKeyStatus>({});
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    io.status(HUB_CREDENTIALS.map((c) => c.name)).then((s) => current && setStates(s), () => current && setFailed(true));
    return () => {
      current = false;
    };
  }, [io]);

  // The page learns whether both are saved, so it can offer the catalog connection only then.
  const allSaved = HUB_CREDENTIALS.every((c) => states[c.name] === 'found' || states[c.name] === 'restart');
  useEffect(() => {
    onChange?.(allSaved);
  }, [allSaved, onChange]);

  return (
    <div>
      <p className="m-0 max-w-prose text-small text-haze">Your Camunda Hub credentials are saved in the secret store on this computer, and read from there only when you start a Hub action. They are never shown.</p>
      {failed && <p role="alert" className="m-0 mt-2 text-label text-reef">Studio could not check which credentials are saved. Reload the page to try again.</p>}
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        {HUB_CREDENTIALS.map((c) => (
          <Credential key={c.name} name={c.name} label={c.label} state={states[c.name]} onState={(s) => setStates((all) => ({ ...all, [c.name]: s }))} io={io} />
        ))}
      </div>
    </div>
  );
}
