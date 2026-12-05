import { CircleAlert, CircleCheck, CircleDashed, LoaderCircle, Search, X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import type { AgentModel, AgentOption, Candidate, DetectResult, ProbeResult, SettingsInfo, SkillsStatus } from '../../../shared/types';
import { api } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { CONNECTOR_PREFILL, SETTINGS_DRAFT } from '../state/pages';
import { setQueryData, useCachedQuery } from '../state/query';
import { useStored } from '../state/store';
import type { Starter } from '../lib/templates';
import { detectOs, OS_LABEL, osOrder } from '../lib/os';
import { diffSettings, type Change } from '../lib/settingsChanges';
import { field, pageShell, primary, secondary } from '../lib/ui';
import { ComputerCheck } from './ComputerCheck';
import { ConnectorCatalog } from './ConnectorCatalog';
import { CustomModelCard } from './CustomModelCard';
import { HubCredentials } from './HubCredentials';
import { ModelProviders } from './ModelProviders';
import { OrganizationArtifacts } from './OrganizationArtifacts';
import { PageHeader, PageTitle } from './PageHeader';
import { SandboxStatusLine } from './SandboxStatusLine';
import { SETTINGS_BANNER, useAccess } from '../hooks/useAccess';

type Check = 'testing' | ProbeResult | null;

/** The answer to a save: what happened, the reason when it failed, and exactly what was added, changed or removed (or what was tried). */
interface Status {
  ok: boolean;
  text: string;
  changes?: Change[];
}

interface Toast extends Status {
  id: number;
}

/** The most messages kept on screen at once; the oldest go first. */
const MAX_TOASTS = 6;

/** One sign and one word for how a test went, announced politely as it changes. */
function Outcome({ check }: { check: Check }) {
  return (
    <div aria-live="polite" className="min-h-5 text-label">
      {check === 'testing' && (
        <p className="m-0 inline-flex items-center gap-1.5 text-haze">
          <LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> Testing…
        </p>
      )}
      {check !== null && check !== 'testing' && check.ok && (
        <p className="m-0 inline-flex items-center gap-1.5 text-buoy">
          <CircleCheck size={15} aria-hidden="true" />
          {check.version ? `It works. Version ${check.version}.` : 'It works.'}
        </p>
      )}
      {check !== null && check !== 'testing' && check.ok && check.warning && (
        <p className="m-0 mt-1 inline-flex items-start gap-1.5 text-lantern">
          <CircleAlert size={15} aria-hidden="true" className="mt-0.5 shrink-0" /> {check.warning}
        </p>
      )}
      {check !== null && check !== 'testing' && !check.ok && (
        <p className="m-0 inline-flex items-center gap-1.5 text-reef">
          <CircleAlert size={15} aria-hidden="true" /> {check.reason}
        </p>
      )}
    </div>
  );
}

/** A step that tells the person to run a command shows the command as selectable code. */
function Step({ text }: { text: string }) {
  const at = text.indexOf(' run: ');
  if (at < 0) return <li>{text}</li>;
  return (
    <li>
      {text.slice(0, at)} run <code className="select-all rounded-[6px] bg-surface px-1.5 py-0.5 font-mono text-[0.85em]">{text.slice(at + 6)}</code>
    </li>
  );
}

function Section({ title, hint, children, className = '', anchor }: { title: string; hint?: ReactNode; children: ReactNode; className?: string; anchor?: string }) {
  const id = useId();
  return (
    <section id={anchor ? `settings-${anchor}` : undefined} aria-labelledby={id} className={`mt-8 scroll-mt-24 border-t border-rule pt-6 first:mt-0 first:border-t-0 first:pt-0 ${className}`}>
      <h2 id={id} className="m-0 text-section font-semibold">{title}</h2>
      {hint && <p className="m-0 mt-1 max-w-prose text-haze">{hint}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

function AgentTag({ verified, installed }: { verified: boolean; installed: boolean | null }) {
  return (
    <>
      {installed !== null && (installed ? (
        <span className="inline-flex items-center gap-1 text-small text-buoy"><CircleCheck size={14} aria-hidden="true" /> Found on this computer</span>
      ) : (
        <span className="inline-flex items-center gap-1 text-small text-haze"><CircleDashed size={14} aria-hidden="true" /> Not found on this computer</span>
      ))}
      <span className="text-small text-haze">{verified ? 'Tested with Studio' : 'Not yet tested with Studio'}</span>
    </>
  );
}

/**
 * The model and the effort of the selected CLI, shown as lists on the page: the models are the ones the CLI itself offers (read from the CLI,
 * never typed from memory), so nobody has to look them up. A choice is saved at once, so the next run uses it. The effort row is shown only for a
 * CLI that has such a setting, and only with the levels the chosen model accepts.
 */
/** The dropdown entry that means a model that is not in the CLI's list, typed by hand. */
const OTHER = '__other__';
/** The dropdown entry, last in every list, that connects the person's own model server instead (the Custom model agent). */
const OWN_SERVER = '__own_server__';

function ModelAndEffort({ agent, model, effort, onChange, disabled, onOwnServer }: { agent: AgentOption; model: string; effort: string; onChange: (next: { model: string; effort: string }) => void; disabled: boolean; onOwnServer?: () => void }) {
  const [models, setModels] = useState<AgentModel[] | null>(null);
  const [efforts, setEfforts] = useState<string[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const selectId = useId();
  const searchId = useId();
  const [query, setQuery] = useState('');
  const [typing, setTyping] = useState(false);
  // What is typed in the model field; a model id has no spaces (the same rule the server applies), so it is said at once, not after Save.
  const [typed, setTyped] = useState(model);
  const typedBad = typed.trim() !== '' && !/^[A-Za-z0-9.\-_:/\[\]]{1,80}$/.test(typed.trim());
  useEffect(() => {
    let live = true;
    setModels(null);
    setEfforts([]);
    setCurrent(null);
    setTyping(false);
    setQuery('');
    Promise.resolve(api.agentModels(agent.id)).then((r) => { if (live) { setModels(r?.models ?? []); setEfforts(r?.efforts ?? []); setCurrent(r?.current ?? null); } }, () => live && setModels([]));
    return () => { live = false; };
  }, [agent.id]);
  // A saved full id is shown as the entry it stands for (the last one, so a family name wins over a generic default).
  const known = models?.find((m) => m.id === model) ?? [...(models ?? [])].reverse().find((m) => m.resolved === model && model !== '');
  // The levels are the ones the CLI reports (for the chosen model when it says which); none are written into Studio.
  const levels = known?.efforts ?? efforts;
  // The search narrows the list by any part of a name, any case; the model in use stays listed so the box never shows a blank choice.
  const needle = query.trim().toLowerCase();
  const matches = (m: AgentModel) => needle === '' || m.id === model || `${m.id} ${m.label} ${m.description ?? ''}`.toLowerCase().includes(needle);
  const shown = (models ?? []).filter(matches);
  const freeModels = shown.filter((m) => m.free);
  const otherModels = shown.filter((m) => !m.free);
  const optionOf = (m: AgentModel) => <option key={m.id} value={m.id}>{m.description ? `${m.label} — ${m.description}` : m.label !== m.id ? `${m.label} (${m.id})` : m.id}</option>;
  const custom = typing || (model !== '' && models !== null && !known);
  const choose = (picked: AgentModel | null) => {
    setTyping(false);
    // A level the new model does not accept is dropped, so the CLI is never given one it would refuse.
    onChange({ model: picked?.id ?? '', effort: picked?.efforts && !picked.efforts.includes(effort) ? '' : effort });
  };
  return (
    <div className="mt-4 rounded-[10px] border border-rule bg-surface p-4">
      <h3 className="m-0 text-label font-semibold">Model and effort for {agent.label}</h3>
      <p className="m-0 mt-1 text-small text-haze">These are the models {agent.label} offers. Pick one and it is used from the next run on. Change it here any time.</p>
      <label className="mt-3 block text-label font-medium" htmlFor={selectId}>Model</label>
      {models !== null && models.length > 0 && (
        <input
          id={searchId} type="search" aria-label={`Search the models of ${agent.label}`} placeholder="Search models" className={`${field} mt-1 max-w-md`} value={query} autoComplete="off" spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      <select
        id={selectId} aria-label={`Model for ${agent.label}`} className={`${field} mt-1 max-w-md`} disabled={disabled || models === null}
        value={custom ? OTHER : known?.id ?? model} onChange={(e) => { if (e.target.value === OWN_SERVER) { onOwnServer?.(); return; } if (e.target.value === OTHER) { setTyping(true); return; } choose(models?.find((m) => m.id === e.target.value) ?? null); }}
      >
        <option value="">{agent.label}'s own default</option>
        {freeModels.length > 0 && <optgroup label="Free models">{freeModels.map(optionOf)}</optgroup>}
        {freeModels.length > 0 && otherModels.length > 0 ? <optgroup label="All other models">{otherModels.map(optionOf)}</optgroup> : otherModels.map(optionOf)}
        <option value={OTHER}>Another model…</option>
        {onOwnServer && <optgroup label="Your own server"><option value={OWN_SERVER}>Custom model: connect your own server…</option></optgroup>}
      </select>
      {needle !== '' && models !== null && shown.length === 0 && <p role="status" className="m-0 mt-1 text-small text-haze">No model matches “{query.trim()}”.</p>}
      {models === null && <p role="status" className="m-0 mt-1 text-small text-haze">Reading the models…</p>}
      {current && <p className="m-0 mt-1 text-small text-haze">{agent.label} says it is using {current} right now.</p>}
      {models !== null && models.length === 0 && <p className="m-0 mt-2 text-small text-haze">{agent.label} gave no list of models, so choose its default or choose Another model and type a name.</p>}
      {custom && (
        <input
          type="text" aria-label={`Model name for ${agent.label}`} className={`${field} mt-2 max-w-md font-mono`} defaultValue={model} spellCheck={false} autoComplete="off" aria-invalid={typedBad}
          placeholder="Type the model name exactly as the CLI expects it" onChange={(e) => setTyped(e.target.value)} onBlur={(e) => { if (typedBad) return; if (e.target.value.trim() !== model) onChange({ model: e.target.value.trim(), effort }); }}
        />
      )}
      {custom && typedBad && (
        <p role="alert" className="m-0 mt-1 text-small text-red-700">A model name has no spaces and uses only letters, numbers and . - _ : / [ ]. Nothing is saved until it is valid.</p>
      )}
      {levels.length > 0 ? (
        <fieldset className="m-0 mt-4 border-0 p-0">
          <legend className="p-0 text-label">Effort <span className="text-haze">(how hard the model thinks: low is quicker and cheaper, high is slower and more careful)</span></legend>
          <div role="radiogroup" aria-label="Effort" className="mt-2 inline-flex gap-0.5 rounded-full border border-rule bg-raised p-0.5">
            {['', ...levels].map((level) => (
              <button
                key={level || 'default'} type="button" role="radio" aria-checked={effort === level} disabled={disabled}
                onClick={() => onChange({ model, effort: level })}
                className={`rounded-full px-3.5 py-1 text-label font-medium transition ${effort === level ? 'bg-surface text-ink shadow-sm' : 'text-haze hover:text-ink'}`}
              >{level === '' ? 'Default' : `${level.charAt(0).toUpperCase()}${level.slice(1)}`}</button>
            ))}
          </div>
          {known?.defaultEffort && effort === '' && <p className="m-0 mt-1 text-small text-haze">This model's own default is {known.defaultEffort}.</p>}
        </fieldset>
      ) : (
        <p className="m-0 mt-4 text-small text-haze">{agent.label} has no effort setting, so there is nothing to choose here.</p>
      )}
    </div>
  );
}

/**
 * The answer to every save, shown just below the navigation bar where nobody can miss it, wherever on the page the change was made.
 * Either kind has a close button, and goes away by itself after 10 seconds when it was not closed.
 */
const TOAST_MS = 10_000;
function ToastCard({ toast, onClose }: { toast: Toast; onClose: (id: number) => void }) {
  useEffect(() => {
    const timer = setTimeout(() => onClose(toast.id), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast.id, onClose]);
  const changes = toast.changes ?? [];
  const BADGE: Record<Change['kind'], string> = { added: 'Added', changed: 'Changed', removed: 'Removed' };
  const BADGE_STYLE: Record<Change['kind'], string> = { added: 'bg-buoy/15 text-buoy', changed: 'bg-course/15 text-course', removed: 'bg-reef/15 text-reef' };
  return (
    <div
      role={toast.ok ? 'status' : 'alert'}
      className={`pointer-events-auto flex w-full max-w-xl items-start gap-3 rounded-[12px] border bg-surface p-4 shadow-[var(--shadow-pop)] ${toast.ok ? 'border-buoy' : 'border-reef'}`}
    >
      {toast.ok ? <CircleCheck size={20} aria-hidden="true" className="mt-0.5 shrink-0 text-buoy" /> : <CircleAlert size={20} aria-hidden="true" className="mt-0.5 shrink-0 text-reef" />}
      <div className="min-w-0 flex-1">
        <p className="m-0 text-label font-semibold text-ink">{toast.ok ? (changes.length === 0 ? 'Nothing left to save' : 'Settings saved') : 'Settings not saved'}</p>
        <p className="m-0 mt-0.5 text-label text-haze">{toast.ok && changes.length === 0 ? 'Everything on the page was already saved. Choosing a CLI, model or effort saves it the moment you click it.' : toast.text}</p>
        {changes.length > 0 && (
          <ul aria-label={toast.ok ? 'What was saved' : 'What could not be saved'} className="m-0 mt-2 list-none space-y-1 p-0">
            {changes.map((c) => (
              <li key={`${c.kind}:${c.what}`} className="flex items-baseline gap-2 text-label text-ink">
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-small font-medium ${toast.ok ? BADGE_STYLE[c.kind] : 'bg-raised text-haze'}`}>{toast.ok ? BADGE[c.kind] : 'Tried'}</span>
                <span className="min-w-0 break-words">{c.text}</span>
              </li>
            ))}
          </ul>
        )}
        {!toast.ok && <p className="m-0 mt-2 text-small text-haze">Nothing was changed. Your earlier settings are still in use.</p>}
      </div>
      <button type="button" aria-label="Close this message" onClick={() => onClose(toast.id)} className="-m-1 inline-flex size-8 shrink-0 items-center justify-center rounded-full text-haze hover:text-ink">
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * Every save has its own message, and they stack under the navigation bar, newest at the bottom, so changing the CLI, then the model, then the effort
 * leaves three messages and not only the last. Each closes by itself after 10 seconds, or when its close button is pressed.
 */
function SettingsToasts({ toasts, onClose }: { toasts: Toast[]; onClose: (id: number) => void }) {
  if (toasts.length === 0) return null;
  // Drawn on the page body, not inside the bar it is called from: that bar blurs what is behind it, which would make a fixed message stay inside the bar.
  return createPortal(
    <div className="pointer-events-none fixed inset-x-0 top-[4.75rem] z-30 flex max-h-[calc(100dvh-6rem)] flex-col items-center gap-2 overflow-y-auto px-4">
      {toasts.map((t) => <ToastCard key={t.id} toast={t} onClose={onClose} />)}
    </div>,
    document.body,
  );
}

/** What to do to get the selected CLI ready and how Studio uses it. Written from the CLI's own entry, so a new CLI needs no change here. */
function AgentGuide({ agent, installed, saved }: { agent: AgentOption; installed: boolean | null; saved: boolean }) {
  const steps: { title: string; lines: string[] }[] = [
    { title: `Install ${agent.label}`, lines: agent.setup?.install ?? [`Install ${agent.label} by following its maker's own guide.`, 'Open a new terminal and ask it for its version to check it is installed.'] },
    { title: 'Sign in once', lines: agent.setup?.signIn ?? [`Run ${agent.label} once in a terminal and sign in when it asks. Studio never sees your sign-in.`] },
    { title: 'Let Studio find it', lines: ['Press Detect below. Studio looks in the usual places and fills in the path. If it cannot, paste the path yourself (the steps are further down).'] },
    { title: 'Test, then save', lines: ['Press Test connection, then Save settings. From then on every project uses this CLI.'] },
  ];
  return (
    <div className="mt-4 rounded-[10px] border border-rule bg-surface p-4">
      <h3 className="m-0 text-label font-semibold">How to set up and use {agent.label}</h3>
      <p className="m-0 mt-1 text-small text-haze">
        {installed ? `${agent.label} was found on this computer${saved ? ' and is set up. Nothing more to do.' : '. Press Save settings to start using it.'}` : `${agent.label} was not found on this computer yet. Follow the steps once.`}
      </p>
      {!(installed && saved) && (
        <ol className="m-0 mt-3 list-decimal space-y-2 pl-5 text-body">
          {steps.map((step) => (
            <li key={step.title}><span className="font-medium">{step.title}.</span> {step.lines.map((l) => <span key={l} className="block text-haze">{l}</span>)}</li>
          ))}
        </ol>
      )}
      <p className="m-0 mt-3 text-small text-haze">To use another CLI later, press Select on it. Studio keeps the path of each one, so switching back is one click. A project continues with the CLI that started it only within one chat; a new run with another CLI starts a fresh chat session.</p>
    </div>
  );
}

/** Read-only: which skills folder the chosen agent uses and whether the repository holds all the skills in it. */
function SkillsLine({ agentId }: { agentId: string }) {
  const [skills, setSkills] = useState<SkillsStatus | null>(null);
  useEffect(() => {
    let current = true;
    setSkills(null);
    api.skills(agentId).then((s) => current && setSkills(s), () => current && setSkills(null));
    return () => {
      current = false;
    };
  }, [agentId]);
  return (
    <div aria-live="polite" className="mt-4 min-h-5 text-label">
      {skills?.state === 'ready' && (
        <p className="m-0 inline-flex items-center gap-1.5 text-buoy">
          <CircleCheck size={15} aria-hidden="true" /> {`Skills ready: ${skills.dir} (${skills.count} skills)`}
        </p>
      )}
      {skills && skills.state !== 'ready' && (
        <p className="m-0 inline-flex items-center gap-1.5 text-lantern">
          <CircleAlert size={15} aria-hidden="true" />
          {skills.state === 'missing'
            ? `The skills folder ${skills.dir} is missing. Ask a developer to run the sync tool.`
            : `${skills.dir} has ${skills.count} of ${skills.expected} skills. Ask a developer to run the sync tool.`}
        </p>
      )}
    </div>
  );
}

/** The Camunda version new projects start with, and the Camunda 8 Run installs Studio found by looking at folders; it never starts them. */
/** Folders are shown with forward slashes whatever the system writes, as Camunda's own instructions do. */
const shown = (dir: string) => dir.replace(/\\/g, '/');

function CamundaSection({ version, onVersion, version7, onVersion7 }: { version: string | null; onVersion: (version: string) => void; version7: string | null; onVersion7: (version: string) => void }) {
  // What was found last time is shown at once; the folders are looked at again in the background.
  const { data: info, refreshing: checking, error, refresh } = useCachedQuery('settings/camunda', api.camunda);
  const failed = error !== null;
  const selectId = useId();
  const select7Id = useId();
  const look = () => void refresh();

  const selected = version ?? info?.defaultVersion ?? null;
  const found = info && selected ? info.installs.find((i) => i.minor === selected && i.runnable) : null;
  return (
    <Section title="Camunda" anchor="camunda" hint="Camunda builds are made for one version. New projects start with the version chosen here; you can still pick another when you start one.">
      {info && (
        <div>
          <label htmlFor={selectId} className="block text-label">Camunda version for new projects</label>
          <select id={selectId} value={selected ?? ''} onChange={(e) => onVersion(e.target.value)} className={`${field} mt-1 max-w-[10rem]`}>
            {selected === null && <option value="" disabled>Select version</option>}
            {info.versions.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
          </select>
        </div>
      )}

      {info?.camunda7 && info.camunda7.versions.length > 0 && (
        <div className="mt-4">
          <label htmlFor={select7Id} className="block text-label">Camunda 7 version for new projects</label>
          <select id={select7Id} value={version7 ?? info.camunda7.defaultVersion ?? ''} onChange={(e) => onVersion7(e.target.value)} className={`${field} mt-1 max-w-[10rem]`}>
            {(version7 ?? info.camunda7.defaultVersion) === null && <option value="" disabled>Select version</option>}
            {info.camunda7.versions.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
          </select>
        </div>
      )}

      <h3 className="m-0 mt-6 text-label font-semibold">Installed on this computer</h3>
      <div aria-live="polite" className="mt-2 min-h-5">
        {checking && (
          <p className="m-0 inline-flex items-center gap-1.5 text-label text-haze">
            <LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> Looking…
          </p>
        )}
        {!checking && failed && !info && <p className="m-0 text-label text-reef">Studio could not look for Camunda 8 Run. Try again.</p>}
        {!checking && info && info.installs.length === 0 && <p className="m-0 text-label text-haze">No Camunda 8 Run was found on this computer.</p>}
        {!checking && info && info.installs.length > 0 && (
          <ul className="m-0 list-none border-y border-rule p-0">
            {info.installs.map((i) => (
              <li key={`${i.dir}|${i.version}`} className="border-b border-rule py-2 text-label last:border-b-0">
                {`Camunda 8 Run ${i.version} - ${shown(i.dir)}${i.runnable ? '' : ' (start program missing)'}`}
              </li>
            ))}
          </ul>
        )}
      </div>
      {!checking && info?.camunda7 && (
        info.camunda7.installs.length === 0
          ? <p className="m-0 mt-2 text-label text-haze">No Camunda 7 Run was found on this computer.</p>
          : (
            <ul className="m-0 mt-2 list-none border-y border-rule p-0">
              {info.camunda7.installs.map((i) => (
                <li key={`${i.dir}|${i.version}`} className="border-b border-rule py-2 text-label last:border-b-0">
                  {`Camunda 7 Run ${i.version} - ${shown(i.dir)}${i.runnable ? '' : ' (start program missing)'}`}
                </li>
              ))}
            </ul>
          )
      )}
      <div className="mt-3">
        <button type="button" className={`${secondary} inline-flex items-center gap-2`} onClick={look} disabled={checking}>
          <Search size={15} aria-hidden="true" /> Check again
        </button>
      </div>
      {!checking && info && selected && (
        <p aria-live="polite" className={`m-0 mt-3 inline-flex items-center gap-1.5 text-label ${found ? 'text-buoy' : 'text-lantern'}`}>
          {found ? <CircleCheck size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />}
          {found ? `For Camunda ${selected}: Camunda 8 Run ${found.version} at ${shown(found.dir)}.` : `Not found: install Camunda 8 Run ${selected}`}
        </p>
      )}
    </Section>
  );
}

/** The connector library, always for one Camunda version: the one picked here, else the project's it was opened from, else the one for new projects. */
function ConnectorsSection({ version }: { version: string | null }) {
  const { data: info } = useCachedQuery('settings/camunda', api.camunda);
  // A custom connector asked for from a project names that project's version, so its list opens on it.
  const [prefill] = useStored<Starter | null>(CONNECTOR_PREFILL, null);
  const asked = prefill?.camunda ?? null;
  const [picked, setPicked] = useState<string | null>(asked);
  useEffect(() => { if (asked) setPicked(asked); }, [asked]);
  const selected = picked ?? version ?? info?.defaultVersion ?? null;
  const [credentialsSaved, setCredentialsSaved] = useState(false);
  const id = useId();
  return (
    <Section title="Connectors" anchor="connectors" hint="Connector templates builds can use, listed for one Camunda version at a time.">
      <label htmlFor={id} className="block text-label font-semibold">Show connectors for Camunda version</label>
      <select id={id} value={selected ?? ''} onChange={(e) => setPicked(e.target.value || null)} className={`${field} mt-1 w-auto min-w-[10rem]`}>
        {selected === null && <option value="">Choose a version</option>}
        {(info?.versions ?? []).map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
      </select>
      <p aria-live="polite" className="m-0 mt-2 max-w-prose text-small text-haze">
        {selected
          ? `Only connectors that work with Camunda ${selected} are listed. A project is always offered the ones for its own version.`
          : 'Choose a Camunda version to see its connectors.'}
      </p>
      {selected && (
        <div className="mt-6">
          <h3 className="m-0 text-label font-semibold">Camunda Hub credentials</h3>
          <div className="mt-2"><HubCredentials onChange={setCredentialsSaved} /></div>
          <div className="mt-8 border-t border-rule pt-6"><ConnectorCatalog canConnect={credentialsSaved} camunda={selected} /></div>
        </div>
      )}
    </Section>
  );
}

/** `needs` is the engine capability a section depends on: the section is listed only while a shown engine brings it. */
const ALL_SUB: { id: string; label: string; needs?: string }[] = [
  { id: 'computer', label: 'Check this computer' },
  { id: 'agent', label: 'Coding agent' },
  { id: 'camunda', label: 'Camunda', needs: 'versions' },
  { id: 'models', label: 'AI model providers' },
  { id: 'organization', label: 'Organization Artifacts' },
  { id: 'connectors', label: 'Connectors', needs: 'connectors' },
  { id: 'safety', label: 'Safety rules' },
];

/** The sub-settings menu: a sticky "Contents" column beside the form on wide screens, a row of pills above it on narrow ones. Each link goes to its section; the one in view is marked. */
function SettingsNav() {
  const { has } = useConfig();
  const SUB = ALL_SUB.filter((s) => s.needs === undefined || has(s.needs));
  const [active, setActive] = useState(SUB[0].id);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const seen = new Set<string>();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const id = e.target.id.replace('settings-', '');
        if (e.isIntersecting) seen.add(id);
        else seen.delete(id);
      }
      const first = SUB.find((s) => seen.has(s.id));
      if (first) setActive(first.id);
    }, { rootMargin: '-96px 0px -55% 0px' });
    SUB.forEach((s) => {
      const el = document.getElementById(`settings-${s.id}`);
      if (el) io.observe(el);
    });
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- SUB follows `has`, which changes only when the config loads
  }, [SUB.map((s) => s.id).join()]);
  const go = (id: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    setActive(id);
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    document.getElementById(`settings-${id}`)?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
  };
  return (
    <nav aria-label="Settings sections" className="mb-6 lg:sticky lg:top-24 lg:col-start-2 lg:row-start-1 lg:mb-0 lg:self-start">
      <p className="m-0 hidden border-b border-rule pb-3 font-display text-section font-semibold lg:block">Contents</p>
      <ul className="m-0 flex list-none gap-1 overflow-x-auto p-0 lg:mt-3 lg:flex-col lg:gap-0.5 lg:overflow-visible">
        {SUB.map((s) => (
          <li key={s.id} className="shrink-0">
            <a
              href={`#settings-${s.id}`} onClick={go(s.id)} aria-current={active === s.id ? 'true' : undefined}
              className={`block whitespace-nowrap rounded-full px-3.5 py-1.5 text-label transition-colors lg:whitespace-normal lg:rounded-none lg:border-l-2 ${active === s.id ? 'bg-surface font-semibold text-course shadow-[inset_0_0_0_1px_var(--rule)] lg:border-course lg:bg-transparent lg:shadow-none' : 'text-haze hover:bg-raised hover:text-ink lg:border-transparent'}`}
            >{s.label}</a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

const SETTINGS_KEY = 'settings';

/** The editable fields, as the form holds them: what stays between visits until it is saved or undone. */
interface Draft {
  agentId: string | null;
  exe: string;
  useWsl: boolean;
  distro: string;
  camundaVersion: string | null;
  camunda7Version: string | null;
  model: string;
  effort: string;
  cliVersion: string | null;
  allowUnprotected: boolean;
}

const EMPTY_DRAFT: Draft = { agentId: null, exe: '', useWsl: false, distro: '', camundaVersion: null, camunda7Version: null, model: '', effort: '', cliVersion: null, allowUnprotected: false };

const draftOf = (info: SettingsInfo): Draft => ({
  agentId: info.agentId, exe: info.executablePath ?? '', useWsl: info.wsl !== null, distro: info.wsl?.distro ?? '',
  camundaVersion: info.camundaVersion, camunda7Version: info.camunda7Version ?? null, model: info.model ?? '', effort: info.effort ?? '', cliVersion: info.cliVersion ?? null, allowUnprotected: info.allowUnprotectedRuns === true,
});

const sameAs = (a: SettingsInfo, b: SettingsInfo) => JSON.stringify(a) === JSON.stringify(b);

export function SettingsPage() {
  const { isAdmin } = useAccess();
  const { agents, selectedAgent, has, refresh: refreshConfig } = useConfig();
  const settings = useCachedQuery(SETTINGS_KEY, api.settings);
  const saved = settings.data ?? null;
  const loadError = saved === null ? settings.error : null;
  // Edits not yet saved are kept with the page, so leaving Settings and coming back finds them (Undo and Save still work on them).
  const [edits, setEdits, discardEdits] = useStored<Draft | null>(SETTINGS_DRAFT, null, { persist: true });
  const { agentId, exe, useWsl, distro, camundaVersion, camunda7Version, model, effort, cliVersion, allowUnprotected } = { ...EMPTY_DRAFT, ...(edits ?? (saved ? draftOf(saved) : EMPTY_DRAFT)) };
  const patch = (changes: Partial<Draft>) => setEdits((e) => ({ ...(e ?? (saved ? draftOf(saved) : EMPTY_DRAFT)), ...changes }));
  // Which agents are on this computer: shown first, and the others are marked, so nobody picks a program they do not have.
  // The projects whose agent is working now. While one is, the CLI, model and effort cannot be changed (the server refuses it too).
  const [working, setWorking] = useState<string[]>([]);
  useEffect(() => {
    let on = true;
    const read = () => api.agentsWorking().then((r) => on && setWorking(r.working), () => undefined);
    void read();
    const timer = setInterval(read, 3000);
    return () => { on = false; clearInterval(timer); };
  }, []);
  const installedNow = useCachedQuery('settings/installed', api.installedAgents).data?.installed ?? null;
  const listed = installedNow === null ? agents : [...agents.filter((a) => installedNow.includes(a.id)), ...agents.filter((a) => !installedNow.includes(a.id))];
  const [agentCheck, setAgentCheck] = useState<Check>(null);
  const [detecting, setDetecting] = useState(false);
  const [found, setFound] = useState<DetectResult | null>(null);
  const [chosenFromList, setChosenFromList] = useState(false);
  const [detectFailed, setDetectFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextToast = useRef(0);
  const notify = (status: Status) => setToasts((all) => [...all, { ...status, id: ++nextToast.current }].slice(-MAX_TOASTS));
  const closeToast = useCallback((id: number) => setToasts((all) => all.filter((t) => t.id !== id)), []);
  const os = detectOs();
  const exeId = useId();
  const distroId = useId();

  const agent: AgentOption | undefined = agents.find((a) => a.id === agentId);
  // An agent that is given Windows paths cannot run inside WSL, so nothing saved for it is used.
  const wslAllowed = agent?.supportsWsl !== false;
  const wslOn = useWsl && wslAllowed;
  const current: SettingsInfo = {
    agentId, executablePath: exe.trim() || null, wsl: wslOn && distro.trim() ? { distro: distro.trim() } : null, camundaVersion,
    ...(camunda7Version ? { camunda7Version } : {}),
    ...(model.trim() ? { model: model.trim() } : {}),
    ...(effort ? { effort } : {}),
    ...(cliVersion ? { cliVersion } : {}),
    ...(allowUnprotected ? { allowUnprotectedRuns: true } : {}),
  };
  const dirty = saved !== null && !sameAs(current, saved);
  const agentWorking = working.length > 0;
  // What differs between what is saved and what the page shows now: the things that still need Save settings.
  const pending: Change[] = dirty && saved ? diffSettings(saved, current, (id) => agents.find((a) => a.id === id)?.label ?? id ?? '') : [];
  const showWsl = os === 'windows' || useWsl;
  const wslAgents = agents.filter((a) => a.supportsWsl).map((a) => a.label).join(', ');

  function chooseAgent(id: string) {
    if (id === agentId) return;
    // A program path belongs to one agent, so only the saved agent keeps its saved path.
    const restore = saved?.agentId === id;
    patch({ agentId: id, exe: restore ? saved?.executablePath ?? '' : '', useWsl: restore && saved?.wsl != null, distro: restore ? saved?.wsl?.distro ?? '' : '', model: restore ? saved?.model ?? '' : '', effort: restore ? saved?.effort ?? '' : '', cliVersion: null });
    setAgentCheck(null);
    setFound(null);
    setChosenFromList(false);
    setDetectFailed(false);
  }

  const labelOf = (id: string | null): string => agents.find((a) => a.id === id)?.label ?? id ?? '';
  /** The specific changes between what was saved and what is being saved (or was tried). */
  const changesTo = (next: SettingsInfo): Change[] => diffSettings(saved, next, labelOf);

  /** Press Select: the CLI becomes the one in use right away. A CLI that is on this computer is looked for and saved at once; one that is not shows its setup guide. Only a person's press selects an agent: Studio never picks one for them. */
  async function selectAgent(id: string) {
    chooseAgent(id);
    if (installedNow !== null && !installedNow.includes(id)) return;
    const option = agents.find((a) => a.id === id);
    let exePath = saved?.agentId === id ? saved.executablePath ?? '' : '';
    let wsl = saved?.agentId === id ? saved.wsl : null;
    setDetecting(true);
    try {
      if (!exePath) {
        const result = await api.detectAgent(id);
        const first = result.candidates.find((c) => !c.wsl || option?.supportsWsl !== false);
        if (!first) return;
        exePath = first.path;
        wsl = first.wsl ?? null;
      }
      const keep = saved?.agentId === id;
      const next: SettingsInfo = { agentId: id, executablePath: exePath, wsl, camundaVersion, ...(keep && saved?.model ? { model: saved.model } : {}), ...(keep && saved?.effort ? { effort: saved.effort } : {}), ...(saved?.allowUnprotectedRuns ? { allowUnprotectedRuns: true } : {}) };
      const changes = changesTo(next);
      const result = await api.saveSettings(next);
      setQueryData(SETTINGS_KEY, result);
      discardEdits();
      void refreshConfig();
      notify({ ok: true, text: `${option?.label ?? id} is now the coding agent.`, changes });
    } catch (e) {
      notify({ ok: false, text: e instanceof Error ? e.message : 'Could not select that CLI.', changes: changesTo({ agentId: id, executablePath: exePath || null, wsl, camundaVersion }) });
    } finally {
      setDetecting(false);
    }
  }

  async function test() {
    if (!agentId) return;
    setAgentCheck('testing');
    try {
      const result = await api.testAgent(agentId, exe.trim(), current.wsl);
      setAgentCheck(result);
      // Kept with the settings, so Studio can tell later when the program was updated or is older than it was checked with.
      patch({ cliVersion: result.ok ? result.version : null });
    } catch (e) {
      setAgentCheck({ ok: false, reason: e instanceof Error ? e.message : 'The test could not run.' });
    }
  }

  async function detect() {
    if (!agentId) return;
    setDetecting(true);
    setFound(null);
    setChosenFromList(false);
    setDetectFailed(false);
    try {
      setFound(await api.detectAgent(agentId));
    } catch {
      setDetectFailed(true);
    } finally {
      setDetecting(false);
    }
  }

  /** A copy inside WSL is only offered to an agent that can run there; offering it to the others set a path that can never run. */
  function usable(candidates: Candidate[]): Candidate[] {
    return candidates.filter((c) => !c.wsl || wslAllowed);
  }

  function isInUse(candidate: Candidate): boolean {
    return exe.trim() === candidate.path && (candidate.wsl ? wslOn && distro.trim() === candidate.wsl.distro : !wslOn);
  }

  function use(candidate: Candidate) {
    patch({ exe: candidate.path, useWsl: candidate.wsl !== undefined, distro: candidate.wsl?.distro ?? '', cliVersion: null });
    setAgentCheck(null);
    setChosenFromList(true);
  }

  /** Saves the given settings at once (used by the model and effort controls), keeping the screen in step with what the server stored. */
  async function saveNow(info: SettingsInfo) {
    setSaving(true);
    const changes = changesTo(info);
    try {
      const result = await api.saveSettings(info);
      setQueryData(SETTINGS_KEY, result);
      discardEdits();
      void refreshConfig();
      notify({ ok: true, text: 'It is used from the next run.', changes });
    } catch (e) {
      notify({ ok: false, text: e instanceof Error ? e.message : 'Could not save your settings.', changes });
    } finally {
      setSaving(false);
    }
  }

  async function save() {
    setSaving(true);
    try {
      const changes = changesTo(current);
      const result = await api.saveSettings(current);
      setQueryData(SETTINGS_KEY, result);
      discardEdits();
      void refreshConfig();
      notify({ ok: true, text: result.agentId ? 'Settings saved.' : 'Settings saved. No coding agent is chosen.', changes });
    } catch (e) {
      notify({ ok: false, text: e instanceof Error ? e.message : 'Could not save your settings.', changes: changesTo(current) });
    } finally {
      setSaving(false);
    }
  }

  const ready = saved !== null && selectedAgent !== undefined;

  return (
    <div data-page className={pageShell}>
      <PageHeader>
        <PageTitle title="Settings" info="Choose the coding agent Studio works with and tell it where that program is on this computer." />
      </PageHeader>

      {!isAdmin && <p id="settings-view-only" role="note" className="m-0 mt-6 rounded-[8px] border border-lantern bg-surface px-4 py-3 text-body font-medium text-ink">{SETTINGS_BANNER}</p>}
      {loadError && <p role="alert" className="mt-6 text-reef">{loadError}</p>}
      {!ready && !loadError && <p role="status" className="mt-6 text-haze">Loading your settings…</p>}

      {ready && (
        <form
          className="lg:grid lg:grid-cols-[minmax(0,1fr)_15rem] lg:gap-x-12"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <fieldset disabled={!isAdmin} aria-describedby={isAdmin ? undefined : 'settings-view-only'} className="contents">
          <SettingsNav />
          <div className="min-w-0 lg:col-start-1 lg:row-start-1">
          <Section title="Check this computer" anchor="computer" hint="Studio looks at what is installed here and tells you what to do about anything missing. It changes nothing.">
            <ComputerCheck />
          </Section>

          <Section title="Coding agent" anchor="agent" hint="Studio hands each build step to this program. It must already be installed and signed in.">
            {agentWorking && <p role="status" className="m-0 mb-3 rounded-[8px] border border-reef px-3 py-2 text-label text-ink">The coding agent, model and effort are locked while the agent is working on {working.join(', ')}. They can be changed again once it has stopped.</p>}
            <ul aria-label="Coding agents" className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2">
              {listed.map((option) => {
                const isSelected = agentId === option.id;
                const isInstalled = installedNow === null ? null : installedNow.includes(option.id);
                return (
                  <li key={option.id} className={`flex flex-col gap-2 rounded-[10px] border p-4 ${isSelected ? 'border-course bg-raised' : 'border-rule bg-surface'}`}>
                    <div className="flex items-start justify-between gap-3">
                      <span className="font-semibold">{option.label}</span>
                      <button
                        type="button" className={isSelected ? `${secondary} inline-flex items-center gap-1.5 !border-course` : primary} aria-pressed={isSelected}
                        aria-label={`${isSelected ? 'Selected' : 'Select'} ${option.label}`} disabled={detecting || (agentWorking && !isSelected)}
                        onClick={() => void selectAgent(option.id)}
                      >
                        {isSelected && <CircleCheck size={15} aria-hidden="true" />}{isSelected ? 'Selected' : 'Select'}
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5"><AgentTag verified={option.verified} installed={isInstalled} /></div>
                  </li>
                );
              })}
            </ul>
            <div aria-live="polite" className="mt-3 min-h-5 text-label">
              {detecting && <p role="status" className="m-0 inline-flex items-center gap-1.5 text-haze"><LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> Looking for the program and saving your choice…</p>}
            </div>
            {agent?.ownModelCard && <CustomModelCard disabled={agentWorking} />}
            {agent && !agent.ownModelCard && saved?.agentId === agent.id && !!saved?.executablePath && (
              <ModelAndEffort
                agent={agent} model={model} effort={effort} disabled={saving || agentWorking}
                onOwnServer={agents.some((a) => a.ownModelCard) && !agent.ownModelCard ? () => { const own = agents.find((a) => a.ownModelCard); if (own) void selectAgent(own.id); } : undefined}
                onChange={(next) => { patch(next); void saveNow({ ...current, model: next.model || undefined, effort: next.effort || undefined }); }}
              />
            )}
            <p className="m-0 mt-3 text-small text-haze">New to this? <a href="#/guide/agent" className="text-course underline underline-offset-2">How to install and sign in to the coding agent</a></p>
            {agent && <AgentGuide agent={agent} installed={installedNow === null ? null : installedNow.includes(agent.id)} saved={saved?.agentId === agent.id && !!saved?.executablePath && !dirty} />}
            {agentId && <SkillsLine agentId={agentId} />}
          </Section>

          {agent && (
            <Section title={`Where ${agent.label} is installed`} hint="Paste the full path to the program, or let Studio look for it. A path ending in .exe or .cmd both work, and quotes around it are fine.">
              <label htmlFor={exeId} className="block text-label">{wslOn ? `Linux path to ${agent.label} inside WSL` : `Path to ${agent.label}`}</label>
              {/* A text area, not a one-line field: a one-line field drops the line breaks of a pasted command output, and Studio picks the first usable line itself. */}
              <textarea
                id={exeId} value={exe} spellCheck={false} autoComplete="off" wrap="off" rows={Math.min(4, Math.max(1, exe.split('\n').length))}
                placeholder={wslOn ? '/home/you/.local/bin/' + agent.id : os === 'windows' ? 'C:\\Users\\you\\…' : '/usr/local/bin/' + agent.id}
                onChange={(e) => {
                  patch({ exe: e.target.value, cliVersion: null });
                  setAgentCheck(null);
                }}
                className={`${field} mt-1 resize-none font-mono text-[0.85em]`}
              />
              {showWsl && (
                <div className="mt-4">
                  <label className="inline-flex min-h-6 cursor-pointer items-center gap-2 text-label">
                    <input
                      type="checkbox" role="switch" checked={wslOn} disabled={!wslAllowed} className="h-4 w-4 accent-[var(--course)]"
                      onChange={(e) => {
                        patch({ useWsl: e.target.checked, ...(e.target.checked && distro.trim() === '' ? { distro: 'orkest-agent' } : {}) });
                        setAgentCheck(null);
                      }}
                    />
                    Run through WSL
                  </label>
                  <p className="m-0 mt-0.5 max-w-prose text-small text-haze">
                    {wslAllowed
                      ? 'For an agent installed inside Windows Subsystem for Linux. Ticking it also creates the protected environment (the sandbox) for you. The path above is then a Linux path.'
                      : `${agent.label} has to be the Windows install, so it cannot run inside WSL or use the protected environment. To turn this on, choose an agent that can: ${wslAgents}.`}
                  </p>
                  {wslOn && (
                    <div className="mt-3 max-w-xs">
                      <label htmlFor={distroId} className="block text-label">WSL distro name</label>
                      <input
                        id={distroId} type="text" value={distro} spellCheck={false} autoComplete="off" placeholder="Ubuntu"
                        onChange={(e) => {
                          patch({ distro: e.target.value });
                          setAgentCheck(null);
                        }}
                        className={`${field} mt-1`}
                      />
                      {distro.trim() !== '' && (
                        <p className="m-0 mt-2 text-small text-haze">
                          {`Sign in once inside this environment: open PowerShell, run wsl -d ${distro.trim()}, then start ${agent.label} there and follow its sign-in steps. Studio never sees your sign-in.`}
                        </p>
                      )}
                      {distro.trim() !== '' && <SandboxStatusLine saved={saved?.wsl?.distro === distro.trim()} />}
                    </div>
                  )}
                </div>
              )}

              <div className="mt-4">
                <label className="inline-flex min-h-6 cursor-pointer items-center gap-2 text-label">
                  <input
                    type="checkbox" role="switch" checked={allowUnprotected} className="h-4 w-4 accent-[var(--course)]"
                    onChange={(e) => patch({ allowUnprotected: e.target.checked })}
                  />
                  Allow runs outside the protected environment (local development only)
                </label>
                <p className="m-0 mt-0.5 max-w-prose text-small text-haze">
                  Off by default. Studio only starts a coding agent inside the protected environment, where your approvals are verified. Turn this on only on a computer you use for development: runs outside it do not have that protection.
                </p>
              </div>

              <div className="mt-4 flex flex-wrap items-center gap-2">
                <button type="button" className={`${secondary} inline-flex items-center gap-2`} onClick={() => void detect()} disabled={detecting}>
                  {detecting ? <LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : <Search size={15} aria-hidden="true" />}
                  {detecting ? 'Looking…' : 'Detect'}
                </button>
                <button type="button" className={secondary} onClick={() => void test()} disabled={exe.trim() === '' || agentCheck === 'testing'}>
                  Test connection
                </button>
              </div>
              <div className="mt-2"><Outcome check={agentCheck} /></div>

              <div aria-live="polite" className="mt-2">
                {detectFailed && <p role="alert" className="m-0 max-w-prose text-label text-reef">Studio could not look for {agent.label}. Try Detect again, or paste the path yourself.</p>}
                {found !== null && found.candidates.length === 0 && (
                  <p className="m-0 max-w-prose text-label text-haze">
                    Studio looked in {found.searched.length} {found.searched.length === 1 ? 'folder' : 'folders'} and did not find {agent.label}. Follow the steps below to get its path and paste it above.
                  </p>
                )}
                {found !== null && usable(found.candidates).length > 0 && (
                  <div>
                    <p className="m-0 text-label">{usable(found.candidates).length === 1 ? 'Studio found one copy.' : `Studio found ${usable(found.candidates).length} copies.`}</p>
                    <ul className="m-0 mt-1 list-none border-y border-rule p-0">
                      {usable(found.candidates).map((c) => {
                        const inUse = isInUse(c);
                        return (
                          <li key={`${c.wsl?.distro ?? ''}:${c.path}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-rule py-2 last:border-b-0">
                            <span className="min-w-0 flex-1 break-all font-mono text-[0.8em]">{c.path}</span>
                            {c.wsl && <span className="text-small text-haze">in WSL ({c.wsl.distro})</span>}
                            <button type="button" className={secondary} onClick={() => use(c)} aria-label={`Use ${c.path}`} aria-pressed={inUse}>{inUse ? 'In use' : 'Use this one'}</button>
                          </li>
                        );
                      })}
                    </ul>
                    {chosenFromList && <p role="status" className="m-0 mt-2 text-label text-haze">The path above is set. Press Test connection to check it, then Save settings.</p>}
                  </div>
                )}
                {found !== null && found.searched.length > 0 && (
                  <details className="mt-2 max-w-prose">
                    <summary className="cursor-pointer text-small text-haze">Folders Studio looked in ({found.searched.length})</summary>
                    <ul className="m-0 mt-1 list-none p-0">
                      {found.searched.map((folder) => <li key={folder} className="break-all font-mono text-[0.75em] text-haze">{folder}</li>)}
                    </ul>
                  </details>
                )}
              </div>

              <div className="mt-6">
                <h3 className="m-0 text-label font-semibold">How to find the path</h3>
                <div className="mt-2 border-y border-rule">
                  {osOrder(os).map((name, index) => (
                    <details key={name} open={index === 0} className="border-b border-rule py-2 last:border-b-0">
                      <summary className="cursor-pointer text-label font-semibold">{index === 0 ? `${OS_LABEL[name]} (this computer)` : OS_LABEL[name]}</summary>
                      <ol className="m-0 mt-2 max-w-prose select-text list-decimal space-y-1 pl-5 text-body">
                        {agent.findHelp[name].map((step) => <Step key={step} text={step} />)}
                      </ol>
                    </details>
                  ))}
                </div>
              </div>
            </Section>
          )}

          {has('versions') && <CamundaSection version={camundaVersion} onVersion={(v) => patch({ camundaVersion: v })} version7={camunda7Version} onVersion7={(v) => patch({ camunda7Version: v })} />}

          <Section title="AI model providers" anchor="models" hint="Which AI models a workflow with an AI agent uses, and the backups it switches to when one runs out of quota."><ModelProviders /></Section>

          <Section title="Organization Artifacts" anchor="organization">
            <OrganizationArtifacts />
          </Section>

          {has('connectors') && <ConnectorsSection version={camundaVersion} />}

          <Section title="Safety rules" anchor="safety">
            <div className="grid gap-x-12 gap-y-3 md:grid-cols-2">
            <p className="m-0 max-w-prose">
              Whichever agent you choose, Studio runs it under the same rules. It cannot delete files, change your git history, reach other machines,
              stop processes or publish anything. Approving each stage stays with you.
            </p>
            <p className="m-0 max-w-prose">
              Your sign-in and any API keys stay inside the coding agent itself. Studio never asks for them and never stores them.
            </p>
            </div>
          </Section>

          </div>

          {/* Always at the bottom of the screen, so Save and Undo are reachable from any section. */}
          <div className="sticky bottom-0 z-10 -mx-4 mt-8 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-rule bg-ground px-4 py-3 sm:-mx-6 sm:px-6 lg:-mx-10 lg:px-10 2xl:-mx-16 2xl:px-16 lg:col-span-2">
            <button type="submit" className={primary} disabled={saving || !dirty}>
              {saving ? 'Saving…' : 'Save settings'}
            </button>
            <button type="button" className={secondary} disabled={!dirty || saving} onClick={discardEdits}>
              Undo changes
            </button>
            <p role="note" className="m-0 min-w-0 basis-full [overflow-wrap:anywhere] text-label text-haze sm:flex-1 sm:basis-0" title={pending.map((c) => c.text).join('\n')}>
              {pending.length === 0
                ? 'Everything is saved. A CLI, model or effort you choose is saved the moment you click it.'
                : `Not saved yet: ${pending.map((c) => c.text).join('; ')}. Press Save settings.`}
            </p>
            <SettingsToasts toasts={toasts} onClose={closeToast} />
          </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}
