import { useId } from 'react';
import type { KeyState } from '../../../shared/types';
import { field } from '../lib/ui';
import { KeySaver } from './KeySaver';

interface Props {
  /** The provider's name, for the labels. */
  label: string;
  /** A provider on this computer (Ollama) needs no key. */
  local: boolean;
  /** The environment variable NAME the key is kept under. */
  secretName: string;
  /** Whether Studio may save and revoke a key under this name (a name it knows, valid as a variable name). */
  canSave: boolean;
  /** Where the name stands: a key that is already set is never asked for again, it can only be revoked. */
  state: KeyState | undefined;
  /** What the key field holds; it is used once to list the models, then cleared by a save, and kept nowhere else. */
  value: string;
  onValue: (key: string) => void;
  onState: (state: KeyState) => void;
  /** Opens the "How to set it" help for the key. */
  onHowTo?: () => void;
}

/**
 * The key of one provider. With no key set there is a key field (used to list the models, and saved on this computer when
 * asked); with a key already set there is no field, only "Revoke key". The key itself is never shown.
 */
export function ProviderKey({ label, local, secretName, canSave, state, value, onValue, onState, onHowTo }: Props) {
  const keyId = useId();
  if (local) return <p className="m-0 text-label">{label} runs on this computer and needs no key. Make sure it is running; its models are listed on their own.</p>;
  const isSet = state === 'found' || state === 'restart';

  return (
    <div className="max-w-sm">
      {isSet ? (
        <p className="m-0 text-small text-haze">The key is read from {secretName} when it is needed. Studio never shows it.</p>
      ) : (
        <>
          <label htmlFor={keyId} className="block text-label">{label} key</label>
          <input id={keyId} type="password" value={value} autoComplete="off" spellCheck={false} onChange={(e) => onValue(e.target.value)} className={`${field} mt-1`} aria-describedby={`${keyId}-note`} />
          <p id={`${keyId}-note`} className="m-0 mt-1 text-small text-haze">
            {canSave
              ? 'Used to list the models, then cleared when you save it. Save it if the workflow should use it. Studio saves only the provider, model and secret name.'
              : 'Used to list the models. It is not saved here: Studio saves only the provider, model and secret name.'}
            {onHowTo && <> To set it for real, see <button type="button" className="underline underline-offset-4 hover:text-course" onClick={onHowTo}>How to set it</button>.</>}
          </p>
        </>
      )}
      {canSave && <KeySaver name={secretName} value={value} state={state} onSaved={() => onValue('')} onState={onState} />}
    </div>
  );
}
