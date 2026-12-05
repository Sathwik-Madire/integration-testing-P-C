import { ArrowDown, ArrowUp, CircleAlert, CircleCheck, Plus, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { AgenticProvider, KeyState, ModelProvidersInfo, ProviderKeyStatus, ProviderOption } from '../../../shared/types';
import { api } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { useModelList, type FetchModels } from '../hooks/useModelList';
import { detectOs } from '../lib/os';
import { field, primary, secondary } from '../lib/ui';
import { PROVIDERS_DRAFT } from '../state/pages';
import { useStored } from '../state/store';
import { KeyBadge } from './KeyBadge';
import { KeyHelp } from './KeyHelp';
import { ModelCombobox } from './ModelCombobox';
import { ProviderKey } from './ProviderKey';


/** A workflow uses the main provider and at most three backups; the same limit as the server and the state engine. */
export const MAX_PROVIDERS = 4;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The sentence that must follow every "found" or "not found": Studio sees its own environment, the workflow engine has its own. */
export const KEY_CAVEAT = 'Studio sees it; the workflow engine may not: set it in the window that starts your workflow.';

const iconButton = 'inline-flex h-11 w-11 items-center justify-center rounded-full border border-control text-ink transition-colors hover:bg-ground disabled:cursor-not-allowed disabled:border-rule disabled:text-haze sm:h-[34px] sm:w-[34px]';

/** A new row for a provider: its default secret name, its default address, and no model yet. */
export function blankProvider(option: ProviderOption, taken: string[]): AgenticProvider {
  const base = option.secretName;
  let secretName = base;
  for (let n = 2; taken.includes(secretName); n++) secretName = `${base}_${n}`.slice(0, 64);
  return { provider: option.id, model: '', secretName, ...(option.openaiCompatible && option.baseUrl ? { baseUrl: option.baseUrl } : {}) };
}

/** Whether a row can be saved, and the plain reason when it cannot. */
export function problemWith(p: AgenticProvider, all: AgenticProvider[], reserved: string[]): string | null {
  if (p.model.trim() === '') return 'Choose or type a model.';
  if (!ENV_NAME.test(p.secretName)) return 'Use letters, digits and underscores only, and do not start with a digit.';
  if (all.filter((q) => q.secretName === p.secretName).length > 1 || reserved.includes(p.secretName)) return 'Another provider already uses this name. Each provider needs its own.';
  return null;
}

export const NOTHING_TO_SAVE = 'Nothing to save yet. Studio saves the provider, model and secret name, never the key.';

/** Plain words for a key set on this computer after Studio started. */
export const RESTART_NOTE = 'Set on this computer, but Studio was started before it was set: restart Studio (and the window that starts your workflow).';
/** Off Windows the shell profile cannot be read safely, so a missing name is said with where to set it. */
export const SHELL_NOTE = 'Studio cannot read your shell profile. Set it in the window that starts Studio.';

/** The first problem that stops Save, in the words of the row it belongs to; null when none. */
export function saveBlocker(draft: AgenticProvider[], problems: (string | null)[], offset = 0): string | null {
  for (let i = 0; i < draft.length; i++) {
    const problem = problems[i];
    if (problem === null) continue;
    const who = i + offset === 0 ? 'the main provider' : `Backup ${i + offset}`;
    if (draft[i].model.trim() === '') return i + offset === 0 ? 'Choose a model for the main provider first.' : `Choose a model for ${who} first.`;
    return `${i + offset === 0 ? 'Main provider' : who}: ${problem}`;
  }
  return null;
}

interface RowProps {
  index: number;
  position: string;
  provider: AgenticProvider;
  options: ProviderOption[];
  count: number;
  problem: string | null;
  state: KeyState | undefined;
  onKeyState: (state: KeyState) => void;
  fetchModels: FetchModels;
  onChange: (next: AgenticProvider) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
  removable: boolean;
}

/** One provider: which, which model (typed, or picked from the models its key lists), the secret name and, for an OpenAI-compatible one, its address. */
function ProviderRow({ index, position, provider, options, count, problem, state, onKeyState, fetchModels, onChange, onMove, onRemove, removable }: RowProps) {
  const ids = { provider: useId(), model: useId(), name: useId(), address: useId(), help: useId() };
  const option = options.find((o) => o.id === provider.provider);
  const [helpOpen, setHelpOpen] = useState(false);
  const [typedKey, setTypedKey] = useState('');
  const models = useModelList({ provider: provider.provider, local: option?.local === true, state, secretName: provider.secretName, typedKey, baseUrl: provider.baseUrl, fetchModels });
  const keyNote = option?.local || state === undefined || state === 'found' ? null : state === 'restart' ? RESTART_NOTE : detectOs() === 'windows' ? null : SHELL_NOTE;

  function changeProvider(id: string) {
    const next = options.find((o) => o.id === id);
    if (!next) return;
    setTypedKey('');
    onChange({ provider: id, model: '', secretName: next.secretName, ...(next.openaiCompatible && next.baseUrl ? { baseUrl: next.baseUrl } : {}) });
  }

  return (
    <li className="@container border-t border-rule px-3 py-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h4 className="m-0 text-label font-semibold">{position}</h4>
        <KeyBadge state={option?.local ? undefined : state} />
        <span className="ml-auto inline-flex items-center gap-2">
          <button type="button" className={iconButton} aria-label={`Move ${position} up`} disabled={index === 0} onClick={() => onMove(-1)}><ArrowUp size={15} aria-hidden="true" /></button>
          <button type="button" className={iconButton} aria-label={`Move ${position} down`} disabled={index === count - 1} onClick={() => onMove(1)}><ArrowDown size={15} aria-hidden="true" /></button>
          <button type="button" className={iconButton} aria-label={`Remove ${position}`} disabled={!removable} onClick={onRemove}><X size={15} aria-hidden="true" /></button>
        </span>
      </div>

      <div className="mt-3 grid gap-x-4 gap-y-3 @lg:grid-cols-2 @4xl:grid-cols-4">
        <div>
          <label htmlFor={ids.provider} className="block text-label">Provider</label>
          <select id={ids.provider} value={provider.provider} onChange={(e) => changeProvider(e.target.value)} className={`${field} mt-1`}>
            {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor={ids.model} className="block text-label">Model</label>
          <div className="mt-1">
            <ModelCombobox
              id={ids.model} value={provider.model} onChange={(model) => onChange({ ...provider, model })} {...models} className="font-mono text-[0.85em]"
              hint={state === 'restart' ? 'Restart Studio to list the models. You can still type one.' : undefined}
            />
          </div>
        </div>
        <div>
          <label htmlFor={ids.name} className="block text-label">Secret name</label>
          <input id={ids.name} type="text" value={provider.secretName} spellCheck={false} autoComplete="off" aria-invalid={problem !== null && problem !== 'Choose or type a model.'} onChange={(e) => onChange({ ...provider, secretName: e.target.value })} className={`${field} mt-1 font-mono text-[0.85em]`} />
        </div>
        {option?.openaiCompatible && (
          <div>
            <label htmlFor={ids.address} className="block text-label">API address</label>
            <input id={ids.address} type="text" value={provider.baseUrl ?? ''} spellCheck={false} autoComplete="off" placeholder="https://…/v1" onChange={(e) => onChange({ ...provider, baseUrl: e.target.value.trim() === '' ? undefined : e.target.value.trim() })} className={`${field} mt-1 font-mono text-[0.85em]`} />
          </div>
        )}
      </div>

      <div className="mt-3 border-t border-rule pt-3">
        <ProviderKey
          label={option?.label ?? provider.provider} local={option?.local === true} secretName={provider.secretName} canSave={ENV_NAME.test(provider.secretName)}
          state={state} value={typedKey} onValue={setTypedKey} onState={onKeyState} onHowTo={() => { setHelpOpen(true); document.getElementById(ids.help)?.scrollIntoView?.({ block: 'nearest' }); }}
        />
      </div>
      {keyNote && <p role="note" className="m-0 mt-2 max-w-prose text-small text-haze">{keyNote}</p>}
      {!option?.local && <KeyHelp id={ids.help} name={provider.secretName} open={helpOpen} onToggle={setHelpOpen} />}
      {problem && <p role="note" className="m-0 mt-2 text-label text-lantern">{problem}</p>}
    </li>
  );
}

export interface ProviderEditorProps {
  providers: AgenticProvider[];
  onChange: (next: AgenticProvider[]) => void;
  options: ProviderOption[];
  /** Rows before the first one shown: 0 when the list starts with the main provider, 1 when it holds backups only. */
  offset?: number;
  /** The most rows this editor may hold. */
  max?: number;
  /** Secret names already taken by providers outside this list. */
  reserved?: string[];
  /** The model list: a typed key goes in this call and is not kept; with none, the name of a key already set is given instead. */
  fetchModels?: FetchModels;
  /** Looks up which names Studio's own environment has; never a value. */
  loadKeys?: (names: string[]) => Promise<ProviderKeyStatus>;
  addLabel?: string;
  /** Whether the last row may be removed (a list with a required main provider keeps one). */
  minRows?: number;
}

/** An ordered list of model providers: add, remove, reorder, and per row the model, the secret name and whether its key is visible here. */
export function ProviderEditor({ providers, onChange, options, offset = 0, max = MAX_PROVIDERS, reserved = [], fetchModels = (p, k, b, n) => api.models(p, k, b, n), loadKeys = api.providerKeys, addLabel = 'Add a provider', minRows = 0 }: ProviderEditorProps) {
  const [keys, setKeys] = useState<ProviderKeyStatus>({});
  const names = providers.map((p) => p.secretName).filter((n) => ENV_NAME.test(n)).join(',');
  const [checking, setChecking] = useState(false);
  const latest = useRef(0);

  const readKeys = useCallback(() => {
    if (names === '' || typeof loadKeys !== 'function') return;
    const mine = ++latest.current;
    setChecking(true);
    loadKeys(names.split(',')).then((status) => mine === latest.current && setKeys(status), () => undefined).finally(() => mine === latest.current && setChecking(false));
  }, [names, loadKeys]);

  useEffect(readKeys, [readKeys]);

  const label = (i: number) => (i + offset === 0 ? 'Main provider' : `Backup ${i + offset}`);
  const move = (i: number, by: -1 | 1) => {
    const next = [...providers];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    onChange(next);
  };
  const add = useCallback(() => {
    const first = options.find((o) => !o.local) ?? options[0];
    if (first) onChange([...providers, blankProvider(first, [...providers.map((p) => p.secretName), ...reserved])]);
  }, [options, providers, reserved, onChange]);

  return (
    <div>
      {providers.length > 0 && (
        <ol className="m-0 grid list-none gap-x-10 border-b border-rule p-0 [grid-template-columns:repeat(auto-fill,minmax(min(100%,40rem),1fr))]">
          {providers.map((p, i) => (
            <ProviderRow
              key={i} index={i} count={providers.length} position={label(i)} provider={p} options={options} state={keys[p.secretName]} onKeyState={(next) => setKeys((all) => ({ ...all, [p.secretName]: next }))}
              problem={problemWith(p, providers, reserved)} fetchModels={fetchModels} removable={providers.length > minRows}
              onChange={(next) => onChange(providers.map((q, j) => (j === i ? next : q)))} onMove={(by) => move(i, by)} onRemove={() => onChange(providers.filter((_, j) => j !== i))}
            />
          ))}
        </ol>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="button" className={`${secondary} inline-flex items-center gap-2`} disabled={providers.length >= max} onClick={add}><Plus size={15} aria-hidden="true" /> {addLabel}</button>
        {providers.length >= max && <span className="text-small text-haze">That is the most a workflow can use ({MAX_PROVIDERS} in all).</span>}
      </div>
      {providers.some((p) => keys[p.secretName] !== undefined) && (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <p className="m-0 max-w-prose text-small text-haze">{KEY_CAVEAT}</p>
          <button type="button" className={`${secondary} inline-flex items-center gap-2`} disabled={checking} onClick={readKeys}><RefreshCw size={14} aria-hidden="true" /> {checking ? 'Checking…' : 'Check again'}</button>
        </div>
      )}
    </div>
  );
}

/** Settings: the default model providers a new agentic workflow starts with. Names only; a key is never typed here except for the one-shot model list. */
export function ModelProviders() {
  const { engines } = useConfig();
  const options = engines.find((e) => e.agentic)?.agentic?.providers ?? [];
  const [saved, setSaved] = useState<AgenticProvider[] | null>(null);
  // Edits not yet saved are kept with the app, like the other Settings drafts; a typed key lives in the picker and never reaches this.
  const [edits, setEdits, discardEdits] = useStored<AgenticProvider[] | null>(PROVIDERS_DRAFT, null);
  const draft = edits ?? saved ?? [];
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let current = true;
    api.modelProviders().then((info: ModelProvidersInfo) => {
      if (!current) return;
      setSaved(info.providers);
    }, (e) => current && setLoadError(e instanceof Error ? e.message : 'Could not read your model providers.'));
    return () => {
      current = false;
    };
  }, []);

  const problems = draft.map((p) => problemWith(p, draft, []));
  const dirty = saved !== null && JSON.stringify(draft) !== JSON.stringify(saved);
  const blocked = problems.some((p) => p !== null);
  const whySaveIsOff = saving ? null : saveBlocker(draft, problems) ?? (dirty || status?.ok ? null : NOTHING_TO_SAVE);

  async function save() {
    setSaving(true);
    setStatus(null);
    try {
      const result = await api.saveModelProviders(draft);
      setSaved(result.providers);
      discardEdits();
      setStatus({ ok: true, text: result.providers.length > 0 ? 'Model providers saved.' : 'Model providers cleared.' });
    } catch (e) {
      setStatus({ ok: false, text: e instanceof Error ? e.message : 'Could not save the model providers.' });
    } finally {
      setSaving(false);
    }
  }

  return (
    // Pressing Enter in a field here must not save the coding agent settings around it.
    <div onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT' && e.preventDefault()}>
      <p className="m-0 max-w-prose text-haze">
        A workflow with an AI agent starts with these providers, in this order. When one runs out of quota the workflow moves to the next and keeps running; when all are spent it waits and tries again.
        Studio keeps the names only: keys stay in your environment.
      </p>
      {loadError && <p role="alert" className="m-0 mt-3 text-reef">{loadError}</p>}
      {saved === null && !loadError && <p role="status" className="m-0 mt-3 text-haze">Loading…</p>}
      {saved !== null && (
        <div className="mt-4">
          {draft.length === 0 && <p className="m-0 mb-3 text-label text-haze">No default providers yet. You can still choose them when you start a build.</p>}
          <ProviderEditor providers={draft} onChange={(next) => { setEdits(next); setStatus(null); }} options={options} addLabel={draft.length === 0 ? 'Add the main provider' : 'Add a backup provider'} />
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button type="button" className={primary} disabled={!dirty || blocked || saving} aria-describedby={whySaveIsOff ? 'save-providers-why' : undefined} onClick={() => void save()}>{saving ? 'Saving…' : 'Save providers'}</button>
            <button type="button" className={secondary} disabled={!dirty || saving} onClick={discardEdits}>Undo provider changes</button>
          </div>
          {whySaveIsOff && <p id="save-providers-why" className="m-0 mt-2 max-w-prose text-label text-haze">{whySaveIsOff}</p>}
          <div aria-live="polite" className="mt-2 min-h-5 text-label">
            {status && (
              <p className={`m-0 inline-flex items-center gap-1.5 ${status.ok ? 'text-buoy' : 'text-reef'}`} role={status.ok ? undefined : 'alert'}>
                {status.ok ? <CircleCheck size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />} {status.text}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

