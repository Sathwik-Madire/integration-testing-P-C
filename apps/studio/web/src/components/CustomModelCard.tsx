import { CircleAlert, CircleCheck, Info, LoaderCircle } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import type { CustomModelCheck, CustomModelInfo } from '../../../shared/types';
import { api } from '../api/client';
import { field, primary, secondary } from '../lib/ui';

/** One field's label with an (i) button that opens a short plain explanation under it. */
function Labelled({ id, label, help, children }: { id: string; label: string; help: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-4 first:mt-0">
      <div className="flex items-center gap-1.5">
        <label htmlFor={id} className="text-label font-semibold">{label}</label>
        <button type="button" aria-label={`About ${label}`} aria-expanded={open} onClick={() => setOpen(!open)} className="inline-flex h-6 w-6 items-center justify-center rounded-full text-haze hover:text-ink">
          <Info size={15} aria-hidden="true" />
        </button>
      </div>
      {open && <p className="m-0 mt-1 max-w-prose rounded-[8px] bg-raised px-3 py-2 text-small text-ink">{help}</p>}
      <div className="mt-1">{children}</div>
    </div>
  );
}

const sameKeyName = (a: string, b: string | undefined): boolean => a.trim() === (b ?? '');

/**
 * Settings > Custom model: the person's own OpenAI-compatible server (vLLM, Ollama, LM Studio, LiteLLM, any gateway). The key is typed in the masked box and
 * kept by Studio on this computer; only the NAME of its setting is saved with the other details, and the key never comes back to this page.
 */
export function CustomModelCard({ disabled = false }: { disabled?: boolean }) {
  const ids = { url: useId(), model: useId(), name: useId(), key: useId() };
  const [info, setInfo] = useState<CustomModelInfo | null>(null);
  const [baseUrl, setBaseUrl] = useState('');
  const [modelId, setModelId] = useState('');
  const [keyName, setKeyName] = useState('');
  const [keyValue, setKeyValue] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [check, setCheck] = useState<CustomModelCheck | 'testing' | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (next: CustomModelInfo) => {
    setInfo(next);
    if (next.customModel) { setBaseUrl(next.customModel.baseUrl); setModelId(next.customModel.modelId); setKeyName(next.customModel.keyEnvName ?? ''); }
  };
  useEffect(() => {
    let live = true;
    Promise.resolve(api.customModel()).then((r) => live && r && load(r), () => undefined);
    return () => { live = false; };
  }, []);

  const saved = info?.customModel ?? null;
  const dirty = saved === null || saved.baseUrl !== baseUrl.trim().replace(/\/+$/, '') || saved.modelId !== modelId.trim() || !sameKeyName(keyName, saved.keyEnvName);
  const keyReady = saved?.keyEnvName !== undefined && sameKeyName(keyName, saved.keyEnvName);

  async function run<T>(work: () => Promise<T>, done: (r: T) => string): Promise<void> {
    setBusy(true);
    setNotice(null);
    try { setNotice({ ok: true, text: done(await work()) }); } catch (e) { setNotice({ ok: false, text: e instanceof Error ? e.message : 'That did not work. Try again.' }); } finally { setBusy(false); }
  }

  const saveDetails = () => run(
    () => api.saveCustomModel({ baseUrl: baseUrl.trim(), modelId: modelId.trim(), ...(keyName.trim() ? { keyEnvName: keyName.trim() } : {}) }),
    (r) => { load(r); setCheck(null); return 'Details saved. Now check the connection, then choose Custom model above.'; },
  );
  const saveKey = () => run(() => api.saveCustomModelKey(keyValue), (r) => { setInfo(r); setKeyValue(''); return 'The key is saved on this computer. It is not shown again.'; });
  const removeKey = () => run(() => api.removeCustomModelKey(), (r) => { setInfo(r); return 'The saved key was removed.'; });

  async function checkNow() {
    setCheck('testing');
    try {
      const r = await api.checkCustomModel({ baseUrl: baseUrl.trim(), ...(modelId.trim() ? { modelId: modelId.trim() } : {}), ...(keyName.trim() ? { keyEnvName: keyName.trim() } : {}) });
      setCheck(r);
      if (r.models.length > 0) setModels(r.models);
    } catch (e) {
      setCheck({ ok: false, reachable: false, models: [], modelListed: null, tools: 'unknown', message: e instanceof Error ? e.message : 'The check could not run.' });
    }
  }

  const keyText = info?.keySource === 'studio' ? 'A key is saved in Studio on this computer.' : info?.keySource === 'environment' ? 'The key is already set on this computer, so nothing needs saving here.' : info?.keyNeeded ? 'No key is saved yet.' : 'No key is set. That is fine if your server does not ask for one.';

  return (
    <div className="mt-4 rounded-[10px] border border-rule bg-surface p-4" aria-label="Custom model details">
      <h3 className="m-0 text-label font-semibold">Your own model server</h3>
      <p className="m-0 mt-1 max-w-prose text-small text-haze">Connect a model your organization runs itself (vLLM, Ollama, LM Studio, LiteLLM or any server that speaks the OpenAI format). Studio saves these details once for every project.</p>

      <Labelled id={ids.url} label="Server address" help="The web address of your model server. For most servers it ends in /v1. Ask whoever runs the server if you are not sure. Do not put a password in it.">
        <input id={ids.url} className={`${field} max-w-xl font-mono`} value={baseUrl} disabled={disabled || busy} spellCheck={false} autoComplete="off" placeholder="https://your-server/v1" onChange={(e) => { setBaseUrl(e.target.value); setCheck(null); }} />
      </Labelled>

      <Labelled id={ids.model} label="Model name" help="The name your server gives the model, exactly as it lists it. After a successful check you can pick it from the list instead of typing it.">
        {models.length > 0 && (
          <select aria-label="Models your server lists" className={`${field} mb-2 max-w-xl`} value={models.includes(modelId) ? modelId : ''} disabled={disabled || busy} onChange={(e) => { if (e.target.value) { setModelId(e.target.value); setCheck(null); } }}>
            <option value="">Pick a model from your server</option>
            {models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        )}
        <input id={ids.model} className={`${field} max-w-xl font-mono`} value={modelId} disabled={disabled || busy} spellCheck={false} autoComplete="off" onChange={(e) => { setModelId(e.target.value); setCheck(null); }} />
      </Labelled>

      <Labelled id={ids.name} label="Name of the key setting" help="Your server may need a key. Write only the NAME Studio keeps it under, in capital letters, for example MY_MODEL_API_KEY. Leave this empty if the server needs no key. Never type the key here.">
        <input id={ids.name} className={`${field} max-w-xl font-mono`} value={keyName} disabled={disabled || busy} spellCheck={false} autoComplete="off" placeholder="MY_MODEL_API_KEY" onChange={(e) => { setKeyName(e.target.value); setCheck(null); }} />
      </Labelled>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" className={primary} disabled={disabled || busy || baseUrl.trim() === '' || modelId.trim() === '' || !dirty} onClick={() => void saveDetails()}>Save details</button>
      </div>

      {keyName.trim() !== '' && (
        <Labelled id={ids.key} label="The key" help="Type the key once. Studio keeps it on this computer, outside your project files, and passes it to the model only while a build runs. It is never shown again, never written into a project, and never sent anywhere except your own server.">
          <div className="flex flex-wrap items-center gap-2">
            <input id={ids.key} type="password" className={`${field} max-w-md`} value={keyValue} disabled={disabled || busy || !keyReady} autoComplete="off" placeholder={keyReady ? 'Paste the key here' : 'Save the details first'} onChange={(e) => setKeyValue(e.target.value)} />
            <button type="button" className={secondary} disabled={disabled || busy || !keyReady || keyValue === ''} onClick={() => void saveKey()}>{info?.keySource === 'studio' ? 'Replace key' : 'Save key'}</button>
            {info?.keySource === 'studio' && <button type="button" className={secondary} disabled={disabled || busy} onClick={() => void removeKey()}>Remove key</button>}
          </div>
          <p className="m-0 mt-1 text-small text-haze">{keyText}</p>
        </Labelled>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" className={secondary} disabled={disabled || busy || check === 'testing' || baseUrl.trim() === ''} onClick={() => void checkNow()}>Check the connection</button>
        {dirty && saved !== null && <span className="text-small text-haze">The check uses the saved key; unsaved details are checked as typed.</span>}
      </div>

      <div aria-live="polite" className="mt-3 min-h-5 text-label">
        {check === 'testing' && <p role="status" className="m-0 inline-flex items-center gap-1.5 text-haze"><LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> Checking your server…</p>}
        {check !== null && check !== 'testing' && (
          <p role={check.ok ? 'status' : 'alert'} className={`m-0 flex max-w-prose items-start gap-1.5 ${check.ok ? 'text-buoy' : 'text-ink'}`}>
            {check.ok ? <CircleCheck size={15} aria-hidden="true" className="mt-0.5 shrink-0" /> : <CircleAlert size={15} aria-hidden="true" className="mt-0.5 shrink-0" />}<span>{check.message}</span>
          </p>
        )}
        {notice && <p role={notice.ok ? 'status' : 'alert'} className="m-0 mt-1 max-w-prose">{notice.text}</p>}
      </div>
    </div>
  );
}
