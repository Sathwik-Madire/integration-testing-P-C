import { useEffect, useId, useRef, useState } from 'react';
import type { AgenticChoice, AgenticOptionInfo, AgenticProvider, KeyState, ModelProvidersInfo, ProviderKeyStatus, SendChoice, VersionOption } from '../../../shared/types';
import { api } from '../api/client';
import { useModelList, type FetchModels } from '../hooks/useModelList';
import { field } from '../lib/ui';
import { ConfirmDialog } from './ConfirmDialog';
import { KeyBadge } from './KeyBadge';
import { KeyHelp } from './KeyHelp';
import { ModelCombobox } from './ModelCombobox';
import { problemWith, ProviderEditor } from './ModelProviders';
import { ProviderKey } from './ProviderKey';

interface Props {
  open: boolean;
  /** The engine's name for the title, for example "Camunda". */
  engineName: string;
  /** The versions to choose between; empty for an engine with one version. */
  versions: VersionOption[];
  defaultVersion: string | null;
  /** The agentic question; null for an engine that does not offer it (Camunda 7): it is not asked and nothing about it is sent. */
  agentic: AgenticOptionInfo | null;
  /**
   * Only for a project that has no target yet: the targets to choose between, none preselected. `versions` and `agentic` then belong to the chosen one (empty and
   * null until a target is chosen), and Start waits for the choice. `onTarget` is called with the chosen id, which is also sent as `target`.
   */
  targets?: { id: string; label: string }[];
  target?: string | null;
  onTarget?: (id: string) => void;
  /** Asks the server for a provider's models. A typed key goes in this one call and is not kept anywhere; with none, the name of a key already set is given. */
  fetchModels?: FetchModels;
  /** Which key names Studio's own environment has, for the badge on each backup; names only, never a value. */
  loadKeys?: (names: string[]) => Promise<ProviderKeyStatus>;
  /** The default providers saved in Settings, which the backups start from. */
  loadDefaults?: () => Promise<ModelProvidersInfo>;
  working?: boolean;
  error?: string | null;
  onStart: (choice: SendChoice) => void;
  onCancel: () => void;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const versionBefore = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] !== y[0] ? x[0] < y[0] : x[1] < y[1];
};

const MAX_BACKUPS = 3;
const NO_AGENTIC: AgenticOptionInfo = { minVersion: null, providers: [] };
const radioRow = 'flex cursor-pointer items-center gap-2 py-2.5 sm:py-1 text-ink has-[:disabled]:cursor-not-allowed has-[:disabled]:text-haze';

/**
 * The questions asked before the first run of Camunda, so the agent never has to: which Camunda version,
 * and whether the workflow uses an AI agent. A Yes opens the provider, its key (a key already set is only revoked, never shown or asked
 * again; otherwise it is typed once to list models), the searchable model list (cheapest first) and the name of the environment variable that holds the key.
 */
export function BuildOptionsDialog({ open, engineName, versions, defaultVersion, agentic: offered, targets, target = null, onTarget, fetchModels = api.models, loadKeys = api.providerKeys, loadDefaults = api.modelProviders, working = false, error = null, onStart, onCancel }: Props) {
  const asks = offered !== null;
  const agentic = offered ?? NO_AGENTIC;
  const choosing = targets !== undefined && targets.length > 0;
  const preselected = defaultVersion !== null && versions.some((v) => v.id === defaultVersion) ? defaultVersion : null;
  const [version, setVersion] = useState<string | null>(preselected);
  const [useAgent, setUseAgent] = useState<boolean | null>(null);
  const [provider, setProvider] = useState(agentic.providers[0]?.id ?? '');
  const [model, setModel] = useState<string | null>(null);
  const [secretName, setSecretName] = useState(agentic.providers[0]?.secretName ?? '');
  const [backups, setBackups] = useState<AgenticProvider[]>([]);
  const [helpOpen, setHelpOpen] = useState(false);
  const [keyState, setKeyState] = useState<KeyState | undefined>(undefined);
  const [typedKey, setTypedKey] = useState('');
  const ids = { target: useId(), version: useId(), agent: useId(), provider: useId(), model: useId(), secret: useId(), help: useId() };

  const current = agentic.providers.find((p) => p.id === provider);
  const blocked = agentic.minVersion !== null && version !== null && versionBefore(version, agentic.minVersion);
  const secretValid = ENV_NAME.test(secretName);

  // The options are compared by content: a parent that draws again (a refreshed configuration, the token counter) hands over an equal copy, and that must not wipe the person's answers.
  const offeredKey = offered === null ? '' : JSON.stringify(offered);
  // Each time the dialog opens the person decides afresh; closing also drops the key, which was never kept anywhere else.
  useEffect(() => {
    setVersion(preselected);
    setUseAgent(null);
    setProvider(agentic.providers[0]?.id ?? '');
    setSecretName(agentic.providers[0]?.secretName ?? '');
    setBackups([]);
    setModel(null);
    setTypedKey('');
    setHelpOpen(false);
  }, [open, preselected, offeredKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // The backups start from the default list saved in Settings (without the entry that is the main provider); a person can change them here.
  const prefilled = useRef(false);
  useEffect(() => {
    if (!open) prefilled.current = false;
    if (!open || !useAgent || model === null || prefilled.current || typeof loadDefaults !== 'function') return;
    prefilled.current = true;
    loadDefaults().then(
      (info) => setBackups((now) => (now.length > 0 ? now : info.providers.filter((p) => p.secretName !== secretName).slice(0, MAX_BACKUPS))),
      () => undefined,
    );
  }, [open, useAgent, model, secretName, loadDefaults]);

  // A name Studio does not know gets no save or revoke button.
  const saveable = !current?.local && secretValid && agentic.providers.some((p) => secretName === p.secretName || (secretName.startsWith(p.secretName) && /^_\d{1,2}$/.test(secretName.slice(p.secretName.length))));
  // Where the main provider's key name stands: a key already set is read by its name and never asked for again.
  const keyed = !current?.local && secretValid;
  useEffect(() => {
    setKeyState(undefined);
    if (!open || !useAgent || !keyed || typeof loadKeys !== 'function') return;
    let current = true;
    loadKeys([secretName]).then((status) => current && setKeyState(status[secretName]), () => undefined);
    return () => {
      current = false;
    };
  }, [open, useAgent, keyed, secretName, loadKeys]);
  const models = useModelList({ provider, local: current?.local === true, state: keyed ? keyState : undefined, secretName, typedKey, fetchModels });

  // A version below the agentic minimum hides the question and builds the normal workflow.
  useEffect(() => {
    if (blocked && useAgent !== false) setUseAgent(false);
  }, [blocked, useAgent]);

  function pickProvider(id: string) {
    setProvider(id);
    setSecretName(agentic.providers.find((p) => p.id === id)?.secretName ?? '');
    setModel(null);
    setTypedKey('');
  }

  const answered = !asks || useAgent !== null;
  const backupsReady = backups.every((p) => problemWith(p, backups, [secretName]) === null);
  const ready = (!choosing || target !== null) && answered && (versions.length === 0 || version !== null) && (!asks || useAgent === false || (model !== null && secretValid && backupsReady));

  function start() {
    if (!ready) return;
    const choice: SendChoice = {};
    if (versions.length > 0 && version !== null) choice.engineVersion = version;
    if (choosing && target !== null) choice.target = target;
    if (!asks) { /* nothing is asked about an agent, so nothing is sent */ }
    else if (useAgent === false) choice.agentic = { enabled: false };
    else if (model !== null) {
      const yes: AgenticChoice = { enabled: true, provider, model, secretName };
      // The main provider stays first; its flat fields are the alias of entry 0.
      if (backups.length > 0) yes.providers = [{ provider, model, secretName }, ...backups];
      choice.agentic = yes;
    }
    onStart(choice);
  }

  return (
    <ConfirmDialog
      open={open} title={`Set up this ${engineName} build`} confirmLabel="Start" cancelLabel="Cancel" affirmative wide
      confirmDisabled={!ready} working={working} workingLabel="Starting…" error={error} onConfirm={start} onCancel={onCancel}
    >
      <p className="m-0">These choices are kept for this project. Your coding agent will not ask them again.</p>

      {choosing && (
        <fieldset aria-labelledby={ids.target} className="m-0 mt-4 border-0 p-0">
          <legend id={ids.target} className="p-0 font-semibold text-ink">What do you want to build on?</legend>
          <div className="mt-1 flex flex-wrap gap-x-5">
            {targets!.map((t) => (
              <label key={t.id} className={radioRow}>
                <input type="radio" name={ids.target} value={t.id} checked={target === t.id} onChange={() => onTarget?.(t.id)} className="accent-[var(--course)]" />
                {t.label}
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {versions.length > 0 && (
        <fieldset aria-labelledby={ids.version} className="m-0 mt-4 border-0 p-0">
          <legend id={ids.version} className="p-0 font-semibold text-ink">Which {engineName} version?</legend>
          <div className="mt-1 flex flex-wrap gap-x-5">
            {versions.map((v) => (
              <label key={v.id} className={radioRow}>
                <input type="radio" name={ids.version} value={v.id} checked={version === v.id} onChange={() => setVersion(v.id)} className="accent-[var(--course)]" />
                {v.label}
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {asks && !blocked && (
      <fieldset aria-labelledby={ids.agent} className="m-0 mt-4 border-0 p-0">
        <legend id={ids.agent} className="p-0 font-semibold text-ink">Should the workflow use an AI agent?</legend>
        <div className="mt-1 flex flex-wrap gap-x-5">
          <label className={radioRow}>
            <input type="radio" name={ids.agent} checked={useAgent === true} onChange={() => setUseAgent(true)} className="accent-[var(--course)]" />
            Yes
          </label>
          <label className={radioRow}>
            <input type="radio" name={ids.agent} checked={useAgent === false} onChange={() => setUseAgent(false)} className="accent-[var(--course)]" />
            No
          </label>
        </div>
      </fieldset>
      )}

      {useAgent === true && (
        <div className="mt-4 border-t border-rule pt-4">
          <label htmlFor={ids.provider} className="block font-semibold text-ink">Which AI provider?</label>
          <select id={ids.provider} value={provider} onChange={(e) => pickProvider(e.target.value)} className={`${field} mt-1`}>
            {agentic.providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>

          {keyed && <div className="mt-3"><KeyBadge state={keyState} /></div>}
          <div className="mt-3">
            <ProviderKey
              label={current?.label ?? provider} local={current?.local === true} secretName={secretName} canSave={saveable}
              state={keyState} value={typedKey} onValue={setTypedKey} onState={setKeyState} onHowTo={() => setHelpOpen(true)}
            />
          </div>

          <div className="mt-3 max-w-sm">
            <label htmlFor={ids.model} className="block font-semibold text-ink">Which model?</label>
            <div className="mt-1">
              <ModelCombobox
                id={ids.model} value={model ?? ''} onChange={(text) => setModel(text.trim() === '' ? null : text)} {...models} className="font-mono"
                hint={keyState === 'restart' ? 'Restart Studio to list the models. You can still type one.' : undefined}
              />
            </div>
          </div>

          <div className="mt-3">
            <label htmlFor={ids.secret} className="block font-semibold text-ink">Secret name</label>
            <input
              id={ids.secret} type="text" value={secretName} autoComplete="off" spellCheck={false} onChange={(e) => setSecretName(e.target.value)}
              aria-invalid={!secretValid} aria-describedby={`${ids.secret}-note`} className={`${field} mt-1 font-mono`}
            />
            <p id={`${ids.secret}-note`} className={`m-0 mt-1 text-label ${secretValid ? 'text-haze' : 'text-reef'}`}>
              {secretValid
                ? 'The name of the environment variable that will hold your key. Studio sets it only if you choose Save key on this computer (Windows); otherwise the plan will tell you how.'
                : 'Use letters, digits and underscores only, and do not start with a digit.'}
            </p>
          </div>

          {!current?.local && secretValid && <KeyHelp id={ids.help} name={secretName} open={helpOpen} onToggle={setHelpOpen} />}

          {model !== null && secretValid && (
            <div className="mt-5 border-t border-rule pt-4">
              <h3 className="m-0 text-body font-semibold text-ink">Backup providers (optional)</h3>
              <p className="m-0 mt-1 text-label text-haze">The workflow switches to the next one when a provider runs out of quota, so it keeps running. If every provider is spent it waits and tries again.</p>
              <div className="mt-3">
                <ProviderEditor
                  providers={backups} onChange={setBackups} options={agentic.providers} offset={1} max={MAX_BACKUPS} reserved={[secretName]}
                  fetchModels={fetchModels} loadKeys={loadKeys} addLabel="Add a backup provider"
                />
              </div>
            </div>
          )}
        </div>
      )}
    </ConfirmDialog>
  );
}
