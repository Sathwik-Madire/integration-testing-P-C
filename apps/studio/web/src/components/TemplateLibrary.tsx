import { CircleAlert, CircleCheck, LoaderCircle } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { PublishPlan, TemplateBody, TemplateDetail, TemplateSummary } from '../../../shared/types';
import { api } from '../api/client';
import { shortDate } from '../lib/catalog';
import { saveBlob } from '../lib/download';
import { STARTER_README, starterTemplate, type Starter } from '../lib/templates';
import { downloadWithTicket } from '../lib/download';
import { field, primary, secondary } from '../lib/ui';
import { Markdown } from './Markdown';

export interface TemplatesApi {
  get: (id: string) => Promise<TemplateDetail>;
  create: (body: TemplateBody) => Promise<TemplateDetail>;
  update: (id: string, body: TemplateBody) => Promise<TemplateDetail>;
  restore: (id: string, file: string) => Promise<TemplateDetail>;
  remove: (id: string) => Promise<{ removed: string }>;
  publishPlan: (id: string) => Promise<PublishPlan>;
  publish: (id: string) => Promise<TemplateDetail>;
  /** The ZIP for GitHub of what is in the editor now, saved or not. */
  exportZip: (body: TemplateBody) => Promise<{ blob: Blob; filename: string }>;
}

export const realTemplatesApi: TemplatesApi = {
  get: (id) => api.template(id), create: (b) => api.createTemplate(b), update: (id, b) => api.updateTemplate(id, b), restore: (id, f) => api.restoreTemplate(id, f), remove: (id) => api.removeTemplate(id),
  publishPlan: (id) => api.publishPlan(id), publish: (id) => api.publishTemplate(id), exportZip: (b) => api.exportTemplateZip(b),
};

const errText = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

const MAX_IMPORT = 1024 * 1024;

/** The text of a file the person chose. It is read here in the browser; nothing is sent anywhere. */
function readText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('The file could not be read.'));
    reader.readAsText(file);
  });
}

type View = { kind: 'list' } | { kind: 'edit'; id: string | null } | { kind: 'history'; id: string } | { kind: 'publish'; id: string } | { kind: 'read'; id: string };

function Note({ result }: { result: { ok: boolean; text: string } | null }) {
  return (
    <div aria-live="polite" className="min-h-5 text-label">
      {result && (
        <p role={result.ok ? 'status' : 'alert'} className={`m-0 inline-flex items-start gap-1.5 ${result.ok ? 'text-buoy' : 'text-reef'}`}>
          {result.ok ? <CircleCheck size={15} className="mt-0.5 shrink-0" aria-hidden="true" /> : <CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden="true" />}
          <span>{result.text}</span>
        </p>
      )}
    </div>
  );
}

function BackLink({ onClick }: { onClick: () => void }) {
  return <button type="button" className="mb-3 text-label underline underline-offset-4 hover:text-course" onClick={onClick}>← Back to my templates</button>;
}

const sourceLabel = (t: TemplateSummary) => (t.source === 'hub' ? 'From Camunda Hub' : t.source === 'marketplace' ? 'From the Marketplace' : 'Made in Studio');

/** Make or change a template: the JSON, its README, category and tags. Saving a change keeps the previous state in history. */
function Editor({ io, id, starter, camunda, onDone, onBack }: { io: TemplatesApi; id: string | null; starter?: Starter; camunda?: string; onDone: (saved: TemplateDetail, text: string) => void; onBack: () => void }) {
  const ids = { json: useId(), readme: useId(), category: useId(), tags: useId() };
  const [json, setJson] = useState(id === null ? starter?.json ?? starterTemplate(camunda) : '');
  const [readme, setReadme] = useState(id === null ? starter?.readme ?? STARTER_README : '');
  const [category, setCategory] = useState('');
  const [tags, setTags] = useState('');
  const [version, setVersion] = useState<number | null>(null);
  const [loading, setLoading] = useState(id !== null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const files = useRef<HTMLInputElement>(null);

  /** A template .json fills the JSON box and a .md fills the README. Nothing is saved until the person presses save. */
  async function importFiles(list: FileList | null) {
    if (!list) return;
    const loaded: string[] = [];
    for (const file of Array.from(list)) {
      const lower = file.name.toLowerCase();
      if (file.size > MAX_IMPORT) { setResult({ ok: false, text: `${file.name} is larger than 1 MB.` }); return; }
      if (!lower.endsWith('.json') && !lower.endsWith('.md')) { setResult({ ok: false, text: `${file.name} is not a .json template or a .md README.` }); return; }
      try {
        const text = await readText(file);
        if (lower.endsWith('.json')) setJson(JSON.stringify(JSON.parse(text), null, 2));
        else setReadme(text);
        loaded.push(file.name);
      } catch (e) {
        setResult({ ok: false, text: lower.endsWith('.json') ? `${file.name} is not valid JSON: ${errText(e, 'check it')}` : errText(e, 'The file could not be read.') });
        return;
      }
    }
    if (files.current) files.current.value = '';
    if (loaded.length > 0) setResult({ ok: true, text: `Loaded ${loaded.join(' and ')}. Check it, then save.` });
  }

  useEffect(() => {
    if (id === null) return;
    let current = true;
    io.get(id).then(
      (d) => {
        if (!current) return;
        setJson(JSON.stringify(d.template, null, 2));
        setReadme(d.readme);
        setCategory(d.category ?? '');
        setTags(d.tags.join(', '));
        setVersion(d.version);
        setLoading(false);
      },
      (e) => { if (current) { setResult({ ok: false, text: errText(e, 'Could not open the template.') }); setLoading(false); } },
    );
    return () => { current = false; };
  }, [id, io]);

  async function save() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (e) {
      setResult({ ok: false, text: `That is not valid JSON: ${errText(e, 'check the commas and quotes')}` });
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setResult({ ok: false, text: 'A template is one JSON object, starting with { and ending with }.' });
      return;
    }
    let template = parsed as Record<string, unknown>;
    let note = '';
    // A changed template needs a higher version (Camunda Hub refuses the same one), so Studio raises it when it was left as it was.
    if (id !== null && version !== null && (typeof template.version !== 'number' || template.version <= version)) {
      template = { ...template, version: version + 1 };
      setJson(JSON.stringify(template, null, 2));
      note = ` The version was raised to ${version + 1}.`;
    }
    setBusy(true);
    setResult(null);
    const body: TemplateBody = {
      template, readme, category: category.trim() === '' ? null : category.trim(),
      tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
    };
    try {
      const saved = id === null ? await io.create(body) : await io.update(id, body);
      const unsaid = saved.engine === null ? ' It does not say which Camunda version it works with, so projects are not offered it until you add that ("engines" in the template).' : '';
      onDone(saved, `${id === null ? 'Created' : 'Saved'} ${saved.name} as version ${saved.version}.${note}${id !== null ? ' The earlier state is kept in history.' : ''}${unsaid}`);
    } catch (e) {
      setResult({ ok: false, text: errText(e, 'Could not save the template.') });
    } finally {
      setBusy(false);
    }
  }

  /** Downloads the ZIP for GitHub of what is in the form now. Nothing is saved, and the version is not changed. */
  async function exportZip() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (e) {
      setResult({ ok: false, text: `That is not valid JSON: ${errText(e, 'check the commas and quotes')}` });
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setResult({ ok: false, text: 'A template is one JSON object, starting with { and ending with }.' });
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      const made = await io.exportZip({ template: parsed as Record<string, unknown>, readme, category: category.trim() === '' ? null : category.trim(), tags: tags.split(',').map((t) => t.trim()).filter(Boolean) });
      saveBlob(made.blob, made.filename);
      setResult({ ok: true, text: `Downloaded ${made.filename}. Open GUIDE.md inside it to set up GitHub.` });
    } catch (e) {
      setResult({ ok: false, text: errText(e, 'Could not make the ZIP.') });
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <p className="m-0 text-haze">Opening…</p>;
  return (
    <div>
      <BackLink onClick={onBack} />
      <h4 className="m-0 text-body font-semibold">{id === null ? 'New template' : `Edit ${id}`}</h4>
      <p className="m-0 mt-1 max-w-prose text-small text-haze">
        {id === null
          ? 'This starter is a connector that calls a job worker. Change the name, id and properties. The id cannot be changed afterwards.'
          : `Version ${version} now. Saving raises the version and keeps the current one in history. The id cannot be changed.`}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <input ref={files} type="file" accept=".json,.md,application/json,text/markdown" multiple tabIndex={-1} aria-label="Template files to import" className="sr-only" onChange={(e) => void importFiles(e.target.files)} />
        <button type="button" className={secondary} onClick={() => files.current?.click()}>Import files…</button>
        <span className="max-w-prose text-small text-haze">Load a template .json and its README.md from your computer, for example from your GitHub catalog repository. They are only read here; nothing is saved or sent until you press save.</span>
      </div>
      <label htmlFor={ids.json} className="mt-4 block text-label font-semibold">Template (JSON)</label>
      <textarea id={ids.json} value={json} spellCheck={false} rows={18} wrap="off" onChange={(e) => setJson(e.target.value)} className={`${field} mt-1 font-mono text-[0.85em]`} />
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <div>
          <label htmlFor={ids.category} className="block text-label font-semibold">Category (optional)</label>
          <input id={ids.category} value={category} maxLength={80} onChange={(e) => setCategory(e.target.value)} className={`${field} mt-1`} />
        </div>
        <div>
          <label htmlFor={ids.tags} className="block text-label font-semibold">Tags (separated by commas)</label>
          <input id={ids.tags} value={tags} onChange={(e) => setTags(e.target.value)} className={`${field} mt-1`} />
        </div>
      </div>
      <label htmlFor={ids.readme} className="mt-4 block text-label font-semibold">README (Markdown, published with the template)</label>
      <textarea id={ids.readme} value={readme} spellCheck rows={8} onChange={(e) => setReadme(e.target.value)} className={`${field} mt-1`} />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" className={primary} disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : id === null ? 'Create template' : 'Save changes'}</button>
        <button type="button" className={secondary} disabled={busy} onClick={onBack}>Cancel</button>
        <button type="button" className={secondary} disabled={busy} onClick={() => void exportZip()}>Export as ZIP</button>
      </div>
      <p className="m-0 mt-2 max-w-prose text-small text-haze">Export as ZIP downloads this template as it is in the form now, with the two GitHub workflow files and a GUIDE.md that explains the setup. Nothing is saved or sent.</p>
      <div className="mt-2"><Note result={result} /></div>
    </div>
  );
}

/** Every earlier state of a template. Restoring one backs up the state it replaces, so a restore can itself be undone. */
function History({ io, id, onRestored, onBack }: { io: TemplatesApi; id: string; onRestored: (d: TemplateDetail, text: string) => void; onBack: () => void }) {
  const [detail, setDetail] = useState<TemplateDetail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    let current = true;
    io.get(id).then((d) => current && setDetail(d), (e) => current && setResult({ ok: false, text: errText(e, 'Could not open the history.') }));
    return () => { current = false; };
  }, [id, io]);

  async function restore(file: string) {
    setBusy(file);
    setResult(null);
    try {
      const d = await io.restore(id, file);
      onRestored(d, `Restored version ${d.version}. The state it replaced is kept in history.`);
    } catch (e) {
      setResult({ ok: false, text: errText(e, 'Could not restore it.') });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <BackLink onClick={onBack} />
      <h4 className="m-0 text-body font-semibold">History of {detail?.name ?? id}</h4>
      <p className="m-0 mt-1 max-w-prose text-small text-haze">Every time a template is replaced, edited or restored, the earlier state is kept here.{detail ? ` Builds use version ${detail.version}.` : ''}</p>
      {detail && detail.history.length === 0 && <p className="m-0 mt-4 text-haze">No earlier versions yet.</p>}
      {detail && detail.history.length > 0 && (
        <ul className="m-0 mt-4 list-none border-y border-rule p-0">
          {detail.history.map((h) => (
            <li key={h.file} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-rule py-2 last:border-b-0">
              <span className="font-semibold">Version {h.version}</span>
              <span className="flex-1 text-label text-haze">Saved {shortDate(h.savedAt)} {h.savedAt ? new Date(h.savedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : ''}</span>
              <button type="button" className={secondary} disabled={busy !== null} onClick={() => void restore(h.file)}>{busy === h.file ? 'Restoring…' : `Restore version ${h.version}`}</button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2"><Note result={result} /></div>
    </div>
  );
}

/** Shows exactly what a publish sends and asks first: it changes the organization's catalog in Camunda Hub. */
function Publish({ io, id, onPublished, onBack }: { io: TemplatesApi; id: string; onPublished: (d: TemplateDetail, text: string) => void; onBack: () => void }) {
  const [plan, setPlan] = useState<PublishPlan | null>(null);
  const [detail, setDetail] = useState<TemplateDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    let current = true;
    Promise.all([io.publishPlan(id), io.get(id)]).then(
      ([p, d]) => { if (current) { setPlan(p); setDetail(d); } },
      (e) => current && setResult({ ok: false, text: errText(e, 'Could not prepare the publish.') }),
    );
    return () => { current = false; };
  }, [id, io]);

  const alreadyThere = detail !== null && detail.publishedVersion !== null && detail.version <= detail.publishedVersion;

  async function go() {
    setBusy(true);
    setResult(null);
    try {
      const d = await io.publish(id);
      onPublished(d, `Published ${d.name} version ${d.version} to your Camunda Hub catalog.`);
    } catch (e) {
      setResult({ ok: false, text: errText(e, 'Could not publish.') });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <BackLink onClick={onBack} />
      <h4 className="m-0 text-body font-semibold">Publish to Camunda Hub</h4>
      {plan && detail && (
        <div role="group" aria-label="What will be published" className="mt-3 max-w-prose rounded-[10px] bg-raised px-4 py-3">
          <p className="m-0 text-label text-ink">This sends <strong>{plan.publishing.name}</strong> (version {plan.publishing.version}) with its README to your organization&apos;s catalog. Everyone in your organization can then find it there.</p>
          {plan.alsoSent.length > 0 && (
            <>
              <p className="m-0 mt-3 text-label text-ink">Also sent again, unchanged, because they were published from Studio before:</p>
              <ul className="m-0 mt-1 list-disc pl-5 text-label">{plan.alsoSent.map((a) => <li key={a.id}>{a.name} (version {a.version})</li>)}</ul>
            </>
          )}
          <p className="m-0 mt-3 text-small text-haze">
            Camunda treats a publish as the complete wanted state, and takes down assets that are left out. Studio sends everything it published before so none of those is
            taken down, and publishes under the source name &quot;orkest-ai&quot;. Camunda does not document whether that keeps assets from other sources safe, so look at your catalog afterwards.
          </p>
          {alreadyThere && <p className="m-0 mt-3 text-label text-lantern">Version {detail.publishedVersion} is already published. Edit the template first: a changed template needs a higher version.</p>}
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" className={primary} disabled={busy || alreadyThere} onClick={() => void go()}>{busy ? 'Publishing…' : 'Yes, publish to Camunda Hub'}</button>
            <button type="button" className={secondary} disabled={busy} onClick={onBack}>Cancel</button>
          </div>
        </div>
      )}
      {!plan && !result && <p className="m-0 mt-3 inline-flex items-center gap-1.5 text-haze"><LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> Preparing…</p>}
      <div className="mt-2"><Note result={result} /></div>
    </div>
  );
}

/** The README of a template Studio holds. */
function Reader({ io, id, onBack }: { io: TemplatesApi; id: string; onBack: () => void }) {
  const [detail, setDetail] = useState<TemplateDetail | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    let current = true;
    io.get(id).then((d) => current && setDetail(d), (e) => current && setResult({ ok: false, text: errText(e, 'Could not open the README.') }));
    return () => { current = false; };
  }, [id, io]);
  return (
    <div>
      <BackLink onClick={onBack} />
      {detail && (<><h4 className="m-0 text-body font-semibold">{detail.name}</h4><div className="mt-3 max-w-prose"><Markdown variant="plate">{detail.readme}</Markdown></div></>)}
      <Note result={result} />
    </div>
  );
}

/**
 * What is worth telling about a template's updates, from both sides: Camunda Hub has a newer version (Update from Hub), or Studio's copy is
 * ahead of what was published or of what Hub holds (Publish update). Plain words, one line each.
 */
function statusOf(t: TemplateSummary, hub: number | undefined): { text: string; tone: string }[] {
  const out: { text: string; tone: string }[] = [];
  if (hub !== undefined && hub > t.version) out.push({ text: `Hub has a newer version (${hub}). Studio has ${t.version}.`, tone: 'text-lantern' });
  if (hub !== undefined && hub < t.version) out.push({ text: `Update ready to publish: Studio has version ${t.version}, Hub has ${hub}.`, tone: 'text-lantern' });
  else if (hub === undefined && t.publishedVersion !== null && t.version > t.publishedVersion) out.push({ text: `Update ready to publish: version ${t.version} (published: ${t.publishedVersion}).`, tone: 'text-lantern' });
  if (t.source === 'local' && t.publishedVersion === null && hub === undefined) out.push({ text: 'Not published from Studio yet.', tone: 'text-haze' });
  return out;
}

/**
 * The templates Studio keeps and builds use: make one, change one, see and restore earlier states, publish one to Camunda Hub.
 * The list belongs to the page above (it also decides which catalog assets can be updated); `onChanged` asks it to read again.
 */
export function TemplateLibrary({ templates, camunda, io = realTemplatesApi, onChanged, initialPublish, initialNew, starter, hubLatest, onHubUpdate, hubBusy = null }: {
  templates: TemplateSummary[] | null;
  /** The Camunda version shown: only templates that work with it are listed, and those that name none are kept apart so they can be fixed. */
  camunda?: string;
  io?: TemplatesApi;
  onChanged: () => void;
  /** Opens straight on the publish step of this template (from a catalog card that says Orkest is ahead of Hub). */
  initialPublish?: string;
  /** Opens straight on the new template form, ready for Import files. */
  initialNew?: boolean;
  /** The template the new template form starts from (for a custom connector asked for in the chat); the usual starter when absent. */
  starter?: Starter;
  /** The newest version Camunda Hub has of a template id, when the catalog has been read. */
  hubLatest?: (id: string) => number | undefined;
  /** Pulls the newest version of a template from Hub. */
  onHubUpdate?: (id: string) => void;
  /** The id being pulled now. */
  hubBusy?: string | null;
}) {
  const [view, setView] = useState<View>(initialPublish ? { kind: 'publish', id: initialPublish } : initialNew ? { kind: 'edit', id: null } : { kind: 'list' });
  const [asking, setAsking] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const back = () => setView({ kind: 'list' });
  const done = (_d: TemplateDetail, text: string) => {
    setResult({ ok: true, text });
    setView({ kind: 'list' });
    onChanged();
  };

  async function remove(id: string) {
    try {
      await io.remove(id);
      setResult({ ok: true, text: 'Moved to the trash folder in Studio\'s own folder. It is not deleted.' });
      onChanged();
    } catch (e) {
      setResult({ ok: false, text: errText(e, 'Could not remove it.') });
    } finally {
      setAsking(null);
    }
  }

  if (view.kind === 'edit') return <Editor io={io} id={view.id} starter={starter} camunda={camunda} onDone={done} onBack={back} />;
  if (view.kind === 'history') return <History io={io} id={view.id} onRestored={done} onBack={back} />;
  if (view.kind === 'publish') return <Publish io={io} id={view.id} onPublished={done} onBack={back} />;
  if (view.kind === 'read') return <Reader io={io} id={view.id} onBack={back} />;

  // A template without `fit` (no version asked for) is listed as it is.
  const shown = (templates ?? []).filter((t) => t.fit === undefined || t.fit === 'fits');
  const unsaid = (templates ?? []).filter((t) => t.fit === 'unknown');
  const others = (templates ?? []).filter((t) => t.fit === 'other').length;
  const exportAddress = (t: TemplateSummary) => `/api/connectors/templates/${encodeURIComponent(t.id)}/export.zip${camunda && t.fit === 'fits' ? `?camunda=${encodeURIComponent(camunda)}` : ''}`;
  const row = (t: TemplateSummary) => (
    <li key={t.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-rule py-3 last:border-b-0">
      <div className="min-w-[14rem] flex-1">
        <p className="m-0 font-semibold">{t.name}</p>
        <p className="m-0 text-small text-haze"><span className="font-mono">{t.id}</span> · version {t.version} · {sourceLabel(t)} · changed {shortDate(t.updatedAt)}{t.publishedVersion !== null ? ` · published version ${t.publishedVersion}` : ''}</p>
        {statusOf(t, hubLatest?.(t.id)).map((s) => <p key={s.text} className={`m-0 mt-1 text-small font-semibold ${s.tone}`}>{s.text}</p>)}
      </div>
      {asking === t.id ? (
        <div role="group" aria-label={`Confirm removing ${t.name}`} className="flex flex-wrap items-center gap-2 rounded-[10px] bg-raised px-3 py-2">
          <span className="text-label">Move {t.name} to the trash folder?</span>
          <button type="button" className={primary} onClick={() => void remove(t.id)}>Yes, remove it</button>
          <button type="button" className={secondary} onClick={() => setAsking(null)}>Cancel</button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={secondary} aria-label={`README of ${t.name}`} onClick={() => setView({ kind: 'read', id: t.id })}>README</button>
          <button type="button" className={secondary} aria-label={`Edit ${t.name}`} onClick={() => { setResult(null); setView({ kind: 'edit', id: t.id }); }}>Edit</button>
          <button type="button" className={secondary} aria-label={`History of ${t.name}`} onClick={() => setView({ kind: 'history', id: t.id })}>History ({t.historyCount})</button>
          {onHubUpdate && (hubLatest?.(t.id) ?? 0) > t.version && (
            <button type="button" className={secondary} disabled={hubBusy !== null} aria-label={`Update ${t.name} from Camunda Hub`} onClick={() => onHubUpdate(t.id)}>{hubBusy === t.id ? 'Updating…' : 'Update from Hub'}</button>
          )}
          <button type="button" className={secondary} aria-label={`Publish ${t.name} to Camunda Hub`} onClick={() => { setResult(null); setView({ kind: 'publish', id: t.id }); }}>{t.publishedVersion !== null && t.version > t.publishedVersion ? 'Publish update' : 'Publish'}</button>
          <a href={exportAddress(t)} download onClick={(e) => { e.preventDefault(); void downloadWithTicket(exportAddress(t), null); }} className={`${secondary} inline-flex items-center`} aria-label={`Export ${t.name} as a ZIP for GitHub`}>Export (.zip)</a>
          <button type="button" className={secondary} aria-label={`Remove ${t.name}`} onClick={() => setAsking(t.id)}>Remove</button>
        </div>
      )}
    </li>
  );

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="m-0 max-w-prose text-label text-haze">The templates builds use. A newer version from Camunda Hub replaces the copy here and the old copy is kept in history. Changes you make here can be published to Hub, or exported as a ZIP for GitHub.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primary} onClick={() => { setResult(null); setView({ kind: 'edit', id: null }); }}>New template</button>
        </div>
      </div>
      <div className="mt-2"><Note result={result} /></div>
      {templates === null ? <p className="m-0 mt-2 text-haze">Loading…</p> : templates.length === 0 ? (
        <p className="m-0 mt-2 max-w-prose text-haze">No templates yet. Make one with “New template”, or add one from the Browse assets tab after connecting to Camunda Hub. Each template then has an Export (.zip) button here.</p>
      ) : (
        <>
          {camunda && shown.length === 0 && <p className="m-0 mt-2 max-w-prose text-haze">No template here works with Camunda {camunda}.</p>}
          {shown.length > 0 && <ul className="m-0 mt-2 list-none border-y border-rule p-0">{shown.map(row)}</ul>}
          {others > 0 && <p className="m-0 mt-3 max-w-prose text-small text-haze">{`${others} ${others === 1 ? 'template is' : 'templates are'} for other Camunda versions and not shown. Choose that version above to see ${others === 1 ? 'it' : 'them'}.`}</p>}
          {unsaid.length > 0 && (
            <details className="mt-3">
              <summary className="cursor-pointer text-label underline underline-offset-4">{`${unsaid.length} ${unsaid.length === 1 ? 'template does' : 'templates do'} not say which Camunda version ${unsaid.length === 1 ? 'it works' : 'they work'} with`}</summary>
              <p className="m-0 mt-1 max-w-prose text-small text-haze">Projects are not offered these. Edit a template and add the version it works with (“engines” in the template).</p>
              <ul className="m-0 mt-2 list-none border-y border-rule p-0">{unsaid.map(row)}</ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}
