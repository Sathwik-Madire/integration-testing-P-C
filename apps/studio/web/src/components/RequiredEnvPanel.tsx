import { CircleAlert, CircleCheck, Info } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { RequiredEnvVariable, RequiredEnvView } from '../../../shared/types';
import { api } from '../api/client';
import { primary, secondary } from '../lib/ui';
import { PanelFrame } from './ConnectorChoicesPanel';
import { NeedsAdmin } from './NeedsAdmin';

export interface RequiredEnvApi {
  get: (slug: string) => Promise<RequiredEnvView>;
  save?: (slug: string, name: string, value: string) => Promise<RequiredEnvView>;
  remove?: (slug: string, name: string) => Promise<RequiredEnvView>;
  /** A person lets this project use the value saved for all projects under a name (audit STUDIO-14). */
  useShared?: (slug: string, name: string) => Promise<RequiredEnvView>;
}
const realApi: RequiredEnvApi = { get: (s) => api.requiredEnv(s), save: (s, n, v) => api.requiredEnvSave(s, n, v), remove: (s, n) => api.requiredEnvRemove(s, n), useShared: (s, n) => api.requiredEnvUseShared(s, n) };

const storeKey = (slug: string) => `orkest.requiredEnvPanel.${slug}`;
function readHidden(slug: string): boolean {
  try { return window.localStorage.getItem(storeKey(slug)) === 'hidden'; } catch { return false; }
}
function writeHidden(slug: string, hidden: boolean): void {
  try { window.localStorage.setItem(storeKey(slug), hidden ? 'hidden' : 'shown'); } catch { /* storage blocked: the choice lasts until reload */ }
}

const WHERE: Record<NonNullable<RequiredEnvVariable['source']>, string> = {
  'this project': 'for this project',
  'all projects': 'for all projects',
  'Orkest .env': 'in the .env file in the Orkest folder',
  'computer environment': "in this computer's own settings",
};

/** Only an https address is ever made a link. */
const isHttps = (link: string | null): link is string => link !== null && link.startsWith('https://');

function HowToGet({ v }: { v: RequiredEnvVariable }) {
  const help = v.help;
  if (!help) return null;
  return (
    <details className="mt-1 text-small">
      <summary className="cursor-pointer text-haze">How to get this</summary>
      <ol className="m-0 mt-1 max-w-prose list-decimal pl-5 text-haze">
        {help.steps.map((step, i) => <li key={i}>{step}</li>)}
      </ol>
      {help.format ? <p className="m-0 mt-1 max-w-prose text-haze">What it looks like: <span className="font-mono">{help.format}</span></p> : null}
      {help.unverified ? <p className="m-0 mt-1 max-w-prose text-haze">This is general advice. Check it with your administrator.</p> : null}
      {isHttps(help.link) ? <p className="m-0 mt-1"><a href={help.link} target="_blank" rel="noopener noreferrer" className="underline">More help</a></p> : null}
    </details>
  );
}

/** The (i) button beside a setting: opens a small note with what it is for and how to get it. Toggles on click, closes on Escape (focus returns to the button). */
function InfoTip({ v }: { v: RequiredEnvVariable }) {
  const [open, setOpen] = useState(false);
  const noteId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const help = v.help;
  return (
    <span className="inline-flex" onKeyDown={(e) => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); button.current?.focus(); } }}>
      <button ref={button} type="button" aria-label={`About ${v.name}`} aria-expanded={open} aria-controls={open ? noteId : undefined} aria-describedby={open ? noteId : undefined}
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-haze hover:text-ink" onClick={() => setOpen((o) => !o)}>
        <Info size={15} aria-hidden="true" />
      </button>
      {open ? (
        <span id={noteId} role="note" className="absolute left-0 top-full z-10 mt-1 block w-full max-w-sm rounded-sm border border-rule bg-ground p-3 text-small font-normal text-ink shadow-md">
          <span className="block">{v.purpose.replace(/[.\s]+$/, '')}{v.neededFor ? `. Needed for ${v.neededFor}.` : ''}</span>
          <span className="mt-1 block text-haze">{v.optional ? 'You can leave this empty.' : 'The application cannot work without it.'} What you type is kept in the secret store on this computer and never shown again.</span>
          {help ? (
            <>
              <span className="mt-2 block font-semibold">How to get it</span>
              <ol className="m-0 list-decimal pl-5 text-haze">{help.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
              {help.format ? <span className="mt-1 block text-haze">What it looks like: <span className="font-mono">{help.format}</span></span> : null}
              {help.unverified ? <span className="mt-1 block text-haze">This is general advice. Check it with your administrator.</span> : null}
              {isHttps(help.link) ? <a href={help.link} target="_blank" rel="noopener noreferrer" className="mt-1 block underline">More help</a> : null}
            </>
          ) : <span className="mt-2 block text-haze">No steps were written for this one. Ask the person who set up the account or service.</span>}
        </span>
      ) : null}
    </span>
  );
}

/**
 * The settings the generated project needs from the person (an e-mail password, a database password, an API key). Each is listed by name with what it is for,
 * how to get it and whether it is Saved or Missing. The person types the value here; Studio keeps it in the secret store on this computer and never shows it
 * again. A value is held only in the input while it is typed and is cleared on Save, on leaving and on a failed answer. When the store cannot be used the card
 * says why and what to do, and nothing can be saved. Shown only when the project declares at least one.
 */
export function RequiredEnvPanel({ slug, refreshKey, io = realApi, embedded = false, emptyNote }: { slug: string; refreshKey?: unknown; io?: RequiredEnvApi; /** Inside the Settings drawer: always open, no Hide button. */ embedded?: boolean; /** Shown instead of nothing when the project declares no value (the Environment variables page). */ emptyNote?: string }) {
  const [view, setView] = useState<RequiredEnvView | null>(null);
  const [checking, setChecking] = useState(false);
  const [hiddenStored, setHidden] = useState(() => readHidden(slug));
  const hidden = embedded ? false : hiddenStored;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [replacing, setReplacing] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ name: string; text: string } | null>(null);
  useEffect(() => setHidden(readHidden(slug)), [slug]);
  // Nothing typed survives leaving the project or the page.
  useEffect(() => () => { setDrafts({}); setReplacing({}); setProblem(null); }, [slug]);
  const bodyId = useId();

  const load = useCallback(() => {
    setChecking(true);
    return Promise.resolve().then(() => io.get(slug)).then((v) => setView(v), () => setView(null)).finally(() => setChecking(false));
  }, [io, slug]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  const finish = (name: string, next: RequiredEnvView) => {
    setView(next);
    setDrafts((d) => ({ ...d, [name]: '' }));
    setReplacing((r) => ({ ...r, [name]: false }));
    setProblem(null);
  };
  const act = async (name: string, run: (() => Promise<RequiredEnvView>) | undefined) => {
    if (!run) return;
    setBusy(name);
    try { finish(name, await run()); } catch (e) {
      // The typed value is cleared on a failure too: it is never kept to retry.
      setDrafts((d) => ({ ...d, [name]: '' }));
      setProblem({ name, text: e instanceof Error && e.message !== '' ? e.message : 'Something went wrong. Try again.' });
    } finally { setBusy(null); }
  };

  if (!view || view.variables.length === 0) return emptyNote && view ? <p className="m-0 text-small text-haze">{emptyNote}</p> : null;
  const missing = view.variables.filter((v) => !v.present && !v.optional).length;
  const summary = missing === 0 ? 'Everything this project needs is saved.' : `${missing} still ${missing === 1 ? 'needs' : 'need'} you.`;
  const closed = view.store && !view.store.ready ? view.store.message : null;
  return (
    <PanelFrame label="Environment variables" title="Environment variables" summary={summary} hidden={hidden} bodyId={bodyId} embedded={embedded}
      onToggle={() => { const next = !hiddenStored; setHidden(next); writeHidden(slug, next); }}>
      <p className="m-0 mt-1 max-w-prose text-small text-haze">
        The application Orkest is building needs the values below to work, such as passwords or server addresses. Type each one in its box and choose Save. It is saved in the secret store on this computer, for this project only.
        It is never sent to the agent&apos;s chat and never shown again.
      </p>
      {closed ? (
        <p role="status" className="m-0 mt-2 flex max-w-prose items-start gap-1.5 text-label text-lantern">
          <CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden="true" /> <span>Nothing can be saved or removed yet. {closed} Then press Check again.</span>
        </p>
      ) : null}
      {view.connectorNames && view.connectorNames.length > 0 ? (
        <p className="m-0 mt-1 max-w-prose text-small text-haze">
          The process uses <span className="font-mono">{view.connectorNames.join(', ')}</span> to connect to other systems. Camunda on this computer reads these only when it starts, so after you save one, restart Camunda:
          press Restart on the Live run page, or ask the agent to restart it. Studio does the restart; a Camunda you start yourself does not get these values.
        </p>
      ) : null}
      <ul className="m-0 mt-2 list-none p-0">
        {view.variables.map((v) => {
          const editing = !v.present || replacing[v.name] === true;
          const draft = drafts[v.name] ?? '';
          const working = busy === v.name;
          return (
            <li key={v.name} className="border-t border-rule py-2 first:border-t-0">
              <p className="relative m-0 flex flex-wrap items-baseline gap-x-2">
                <span className="font-mono font-semibold">{v.name}</span>
                <span className="text-small text-haze">{v.optional ? 'optional' : 'needed'}</span>
                <InfoTip v={v} />
              </p>
              <p className="m-0 text-small text-haze">{v.purpose.replace(/[.\s]+$/, '')}{v.neededFor ? `. Needed for ${v.neededFor}.` : ''}</p>
              <p className={`m-0 mt-1 inline-flex items-center gap-1.5 text-label ${v.present ? 'text-buoy' : 'text-lantern'}`}>
                {v.present ? <CircleCheck size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />}
                {v.present ? 'Saved' : 'Missing'}
                {v.present && v.source ? <span className="font-normal text-haze">({WHERE[v.source]})</span> : null}
              </p>
              {v.sharedWaiting ? (
                <p className="m-0 mt-1 flex max-w-prose flex-wrap items-center gap-2 text-small text-haze">
                  <span>A value for this name is saved for all projects. It is not used here until you allow it.</span>
                  <NeedsAdmin action="secrets.write"><button type="button" className={secondary} disabled={working || closed !== null} onClick={() => void act(v.name, io.useShared ? () => io.useShared!(slug, v.name) : undefined)}>Use it for this project</button></NeedsAdmin>
                </p>
              ) : null}
              {editing ? (
                <form className="mt-1 flex flex-wrap items-center gap-2" autoComplete="off"
                  onSubmit={(e) => { e.preventDefault(); if (draft !== '' && !working) void act(v.name, io.save ? () => io.save!(slug, v.name, draft) : undefined); }}>
                  <input type="password" name="orkest-setting-value" autoComplete="new-password" spellCheck={false} autoCapitalize="off" autoCorrect="off"
                    data-1p-ignore="true" data-lpignore="true" maxLength={view.maxLength} value={draft} disabled={working || closed !== null}
                    aria-label={`Value for ${v.name}`} className="min-w-[14rem] rounded-sm border border-rule bg-transparent px-2 py-1 text-small"
                    onChange={(e) => setDrafts((d) => ({ ...d, [v.name]: e.target.value }))} />
                  <NeedsAdmin action="secrets.write"><button type="submit" className={primary} disabled={draft === '' || working || closed !== null}>{working ? 'Saving…' : 'Save'}</button></NeedsAdmin>
                  {v.present ? <button type="button" className={secondary} disabled={working} onClick={() => { setReplacing((r) => ({ ...r, [v.name]: false })); setDrafts((d) => ({ ...d, [v.name]: '' })); }}>Cancel</button> : null}
                </form>
              ) : (
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <NeedsAdmin action="secrets.write"><button type="button" className={secondary} disabled={working || closed !== null} onClick={() => setReplacing((r) => ({ ...r, [v.name]: true }))}>Replace</button></NeedsAdmin>
                  {v.source === 'this project' ? <NeedsAdmin action="secrets.write"><button type="button" className={secondary} disabled={working || closed !== null} onClick={() => void act(v.name, io.remove ? () => io.remove!(slug, v.name) : undefined)}>Remove</button></NeedsAdmin> : null}
                </div>
              )}
              {problem && problem.name === v.name ? <p role="alert" className="m-0 mt-1 text-small text-lantern">{problem.text}</p> : null}
              <HowToGet v={v} />
            </li>
          );
        })}
      </ul>
      <p className="m-0 mt-2 max-w-prose text-small text-haze">
        The generated project includes a file named <span className="font-mono">.env.example</span> that lists these names, so anyone who gets the project knows what to fill in.
        {' '}<span className="font-semibold">{view.exampleFound ? 'Found' : 'Not created yet'}</span>.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <button type="button" className={secondary} disabled={checking} onClick={() => void load()}>Check again</button>
      </div>
      <details className="mt-2 text-small text-haze">
        <summary className="cursor-pointer">Technical details</summary>
        <p className="m-0 mt-1 max-w-prose">
          The names above are environment variables. A value typed here is saved in the local OpenBao secret store under <span className="font-mono">{view.storedIn}</span>, never in a
          file. Studio only writes the names this project declared. When the agent runs, each name is taken from there first, then from an older file in Studio&apos;s own folder, then
          from a value saved for all projects that you allowed this project to use, then from the <span className="font-mono">.env</span> file in the Orkest folder (read again each time), then from Studio&apos;s own
          environment, so the agent needs no restart. A local Camunda 8 started by Studio receives each connector secret as <span className="font-mono">SECRET_NAME</span>. The generated
          project refers to the names as placeholders such as <span className="font-mono">{'${NAME}'}</span> and lists them, with empty values, in its own <span className="font-mono">.env.example</span>.
          Studio never shows a value.
        </p>
      </details>
    </PanelFrame>
  );
}
