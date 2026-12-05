import { ChevronDown, CircleAlert, CircleCheck, Folder, FileText } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { OrgEntry, OrgGroup, OrgLibrary, OrgLeftOut, OrgProjectRef, UploadLimits } from '../../../shared/types';
import { splitLeftOut } from '../../../shared/template';
import { api } from '../api/client';
import { reportsOf, useDocumentChecks } from '../hooks/useDocumentChecks';
import { formatSize } from '../lib/format';
import { addedToText, itemKey, startProjectWith } from '../lib/organization';
import { field, primary, secondary } from '../lib/ui';
import { useStored } from '../state/store';
import { FileList } from './FileList';

const CHECK_WORDS = { ok: null, warn: 'Used after a warning', block: 'Blocked' } as const;

const dateOf = (iso: string): string => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** Files from a folder pick that are never part of a skill or guide: hidden files such as .DS_Store. */
const visibleOnly = (files: File[]): File[] => files.filter((f) => !f.name.startsWith('.'));

/** Plain words for the files of dependency and build folders that a folder pick or an upload left out. */
export const leftOutNote = ({ count, folders }: OrgLeftOut): string => `Left out ${count} ${count === 1 ? 'file' : 'files'} from ${folders.join(', ')}: dependencies and build output are never added.`;

type Notice = { ok: boolean; text: string };

const NO_FILES: File[] = [];

/** The names of the projects an item is added to, each a link to the project. */
function ProjectLinks({ projects }: { projects: OrgProjectRef[] }) {
  if (projects.length === 0) return <span className="text-lantern">{addedToText([])}</span>;
  return (
    <span>
      Added to {projects.length} {projects.length === 1 ? 'project' : 'projects'}:{' '}
      {projects.map((p, i) => (
        <span key={p.slug}>
          {i > 0 && ', '}
          <a href={`#/p/${p.slug}`} className="underline underline-offset-2">{p.name}</a>
        </span>
      ))}
    </span>
  );
}

/** What an item is used by: the projects it is added to, a picker to change them, and how to start a project with it. */
function ItemProjects({ group, entry, projects, onLibrary, onNotice, onDone }: {
  group: OrgGroup; entry: OrgEntry; projects: OrgProjectRef[];
  onLibrary: (library: OrgLibrary) => void; onNotice: (notice: Notice) => void; onDone: () => void;
}) {
  const key = entry.projects.map((p) => p.slug).join('\n');
  const [selected, setSelected] = useState<string[]>(() => entry.projects.map((p) => p.slug));
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchId = useId();
  const headingId = useId();
  // A change made elsewhere (another save, the library read again) sets the ticks back to what Studio says.
  useEffect(() => setSelected(key === '' ? [] : key.split('\n')), [key]);

  const kind = entry.kind === 'folder' ? 'folder' : 'file';
  const shown = projects.filter((p) => p.name.toLowerCase().includes(search.trim().toLowerCase()));
  const changed = selected.length !== entry.projects.length || selected.some((s) => !entry.projects.some((p) => p.slug === s));

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const next = await api.setOrganizationProjects(group.id, entry.name, selected);
      onLibrary(next);
      const now = next.groups.find((g) => g.id === group.id)?.files.find((f) => f.name === entry.name)?.projects ?? [];
      onNotice({ ok: true, text: now.length === 0 ? `${entry.name} is not added to any project now.` : `${entry.name}: ${addedToText(now)}.` });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save that. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div role="region" aria-labelledby={headingId} className="mt-2 rounded-[10px] bg-raised p-3">
      <h4 id={headingId} className="m-0 text-label font-semibold">Where {entry.name} is used</h4>
      {entry.projects.length === 0 ? (
        <p className="m-0 mt-1 max-w-prose text-label text-haze">
          Not added to any project yet, so nothing uses it. A project follows only the files added to it.
          {projects.length === 0 && ' You have no project yet.'}
        </p>
      ) : (
        <p className="m-0 mt-1 text-label"><ProjectLinks projects={entry.projects} /></p>
      )}

      {projects.length > 0 && (
        <fieldset className="m-0 mt-3 min-w-0 border-0 p-0">
          <legend className="p-0 text-label font-semibold">Choose the projects that follow this {kind}</legend>
          {projects.length > 5 && (
            <div className="mt-2">
              <label htmlFor={searchId} className="sr-only">Search your projects</label>
              <input id={searchId} type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search your projects" className={field} />
            </div>
          )}
          <ul className="m-0 mt-2 max-h-56 list-none overflow-y-auto p-0">
            {shown.map((p) => (
              <li key={p.slug}>
                <label className="flex min-h-11 cursor-pointer items-center gap-2 sm:min-h-8">
                  <input
                    type="checkbox" checked={selected.includes(p.slug)} className="size-4 shrink-0 accent-course"
                    onChange={(e) => setSelected((all) => (e.target.checked ? [...all, p.slug] : all.filter((s) => s !== p.slug)))}
                  />
                  <span className="min-w-0 break-words">{p.name}</span>
                </label>
              </li>
            ))}
          </ul>
          {shown.length === 0 && <p role="status" className="m-0 mt-2 text-label text-haze">No project matches that search.</p>}
          {error && <p role="alert" className="m-0 mt-2 text-label text-reef">{error}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" className={secondary} disabled={!changed || saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save projects'}</button>
            <button type="button" className={secondary} onClick={onDone}>Cancel</button>
          </div>
        </fieldset>
      )}

      <div className="mt-3 border-t border-rule pt-3">
        <button type="button" className={secondary} onClick={() => startProjectWith([itemKey(group.id, entry.name)])}>Create a project with this {kind}</button>
      </div>
    </div>
  );
}

function Item({ group, entry, projects, onLibrary, onNotice, onRemoved }: {
  group: OrgGroup; entry: OrgEntry; projects: OrgProjectRef[];
  onLibrary: (library: OrgLibrary) => void; onNotice: (notice: Notice) => void; onRemoved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const nameButton = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const Icon = entry.kind === 'folder' ? Folder : FileText;
  const note = CHECK_WORDS[entry.check.verdict];

  async function remove() {
    try {
      onLibrary(await api.removeOrganization(group.id, entry.name));
      onNotice({ ok: true, text: `Removed ${entry.name} from ${group.label}.` });
      onRemoved();
    } catch (e) {
      onNotice({ ok: false, text: e instanceof Error ? e.message : 'Could not remove it.' });
    }
  }

  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 border-b border-rule py-2.5 last:border-b-0">
      <Icon size={16} aria-hidden="true" className="shrink-0 text-haze" />
      <button
        ref={nameButton} type="button" aria-expanded={open} aria-controls={open ? panelId : undefined} title={entry.name}
        className="flex min-h-11 min-w-0 items-center gap-1 rounded-[4px] text-left font-medium hover:underline sm:min-h-0"
        onClick={() => setOpen((o) => !o)}
      >
        <span className="min-w-0 break-words">{entry.name}</span>
        <ChevronDown size={14} aria-hidden="true" className={`shrink-0 text-haze transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <button
        type="button" className={`${secondary} row-span-2 !h-8 !px-3 sm:!h-8`} aria-label={`Remove ${entry.name} from ${group.label}`}
        onClick={() => (entry.projects.length > 0 ? setConfirming(true) : void remove())}
      >
        Remove
      </button>
      <span className="col-start-2 text-small text-haze">
        {entry.kind === 'folder' ? `${entry.fileCount} ${entry.fileCount === 1 ? 'file' : 'files'}, ` : ''}{formatSize(entry.size)}, added {dateOf(entry.addedAt)}
        {note && <span className="ml-2 text-lantern">{note}</span>}
      </span>
      <span className="col-span-3 col-start-1 mt-1 pl-7 text-small text-haze"><ProjectLinks projects={entry.projects} /></span>
      {confirming && (
        <div role="group" aria-label={`Remove ${entry.name}?`} className="col-span-3 mt-2 rounded-[10px] bg-raised p-3">
          <p className="m-0 text-label">
            Removing {entry.name} also takes it out of {entry.projects.length === 1 ? 'this project' : `these ${entry.projects.length} projects`}: {entry.projects.map((p) => p.name).join(', ')}. Their next run will no longer use it.
          </p>
          <div className="mt-2 flex gap-2">
            <button type="button" className={secondary} onClick={() => void remove()}>Remove it</button>
            <button type="button" className={secondary} autoFocus onClick={() => setConfirming(false)}>Keep it</button>
          </div>
        </div>
      )}
      {open && (
        <div id={panelId} className="col-span-3">
          <ItemProjects
            group={group} entry={entry} projects={projects} onLibrary={onLibrary} onNotice={onNotice}
            onDone={() => { setOpen(false); nameButton.current?.focus(); }}
          />
        </div>
      )}
    </li>
  );
}

function StoredList({ group, projects, onLibrary, onNotice, onRemoved }: {
  group: OrgGroup; projects: OrgProjectRef[];
  onLibrary: (library: OrgLibrary) => void; onNotice: (notice: Notice) => void; onRemoved: () => void;
}) {
  if (group.files.length === 0) return <p className="m-0 mt-3 text-label text-haze">Nothing here yet.</p>;
  return (
    <ul aria-label={`Stored in ${group.label}`} className="m-0 mt-3 list-none border-y border-rule p-0">
      {group.files.map((entry) => (
        <Item
          key={entry.name} group={group} entry={{ ...entry, projects: entry.projects ?? [] }} projects={projects}
          onLibrary={onLibrary} onNotice={onNotice} onRemoved={onRemoved}
        />
      ))}
    </ul>
  );
}

function Group({ group, projects, limits, onLibrary, onNotice }: { group: OrgGroup; projects: OrgProjectRef[]; limits: UploadLimits | null; onLibrary: (library: OrgLibrary) => void; onNotice: (notice: Notice) => void }) {
  // Kept while the tab is open: leaving Settings for a project and coming back finds the chosen files, their checks and the "Use anyway" choices as they were.
  const draft = `settings/organization/${group.id}`;
  const [pending, setPending] = useStored<File[]>(`${draft}/files`, NO_FILES);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [leftOut, setLeftOut] = useStored<OrgLeftOut | null>(`${draft}/leftOut`, null);
  const filePicker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);
  const choose = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  // The files are checked the way this group takes them: Frontend as a UI template, Backend skills as reference code, Rules as documents.
  const checks = useDocumentChecks({ requirements: [], organization: pending }, (requirements, organization) => api.checkDocuments(requirements, organization, group.id), `${draft}/checks`);

  function pick(input: HTMLInputElement) {
    const chosen = visibleOnly([...(input.files ?? [])]);
    input.value = '';
    // A folder with its dependencies (node_modules) or build output is cut down before anything is checked or sent.
    const { kept, leftOut: dropped } = splitLeftOut(chosen.map((file) => ({ file, relativePath: file.webkitRelativePath || file.name })));
    const picked = kept.map((k) => k.file);
    setLeftOut(dropped.count > 0 ? dropped : null);
    if (picked.length === 0) return;
    setError(null);
    const same = (a: File, b: File) => a.name === b.name && a.size === b.size && a.webkitRelativePath === b.webkitRelativePath;
    setPending((existing) => [...existing, ...picked.filter((f) => !existing.some((e) => same(e, f)))]);
  }

  async function add() {
    setSaving(true);
    setError(null);
    try {
      const library = await api.addOrganization(group.id, pending, checks.acknowledgedNames);
      onLibrary(library);
      onNotice({ ok: true, text: `Added to ${group.label}.${library.leftOut ? ` ${leftOutNote(library.leftOut)}` : leftOut ? ` ${leftOutNote(leftOut)}` : ''} Choose which projects follow it.` });
      setPending([]);
      setLeftOut(null);
      // The files are in the library now; their checks and OKs are not needed any more.
      pending.forEach((f) => checks.forget('organization', f));
      choose.current?.focus();
    } catch (e) {
      const refused = reportsOf(e);
      if (refused) checks.refresh(refused);
      setError(e instanceof Error ? e.message : 'Could not add those files.');
    } finally {
      setSaving(false);
    }
  }

  // What this group takes comes from the server's own list for it, never from a list kept here.
  const types = limits?.organizationExtensions[group.id] ?? [];
  const accept = types.join(',');
  return (
    <div role="group" aria-labelledby={headingId} className="flex min-w-0 flex-col rounded-[10px] bg-surface p-4 md:max-xl:last:odd:col-span-2">
      <h3 id={headingId} className="m-0 text-label font-semibold">{group.label}</h3>
      <p className="m-0 mt-1 max-w-prose text-haze">{group.purpose}</p>
      <StoredList group={group} projects={projects} onLibrary={onLibrary} onNotice={onNotice} onRemoved={() => choose.current?.focus()} />

      <div className="mt-auto flex flex-wrap items-center gap-2 pt-3">
        <input ref={filePicker} type="file" multiple hidden accept={accept} aria-label={`Choose files for ${group.label}`} onChange={(e) => pick(e.target)} />
        <input
          ref={(el) => { folderPicker.current = el; el?.setAttribute('webkitdirectory', ''); }}
          type="file" hidden aria-label={`Choose a folder for ${group.label}`} onChange={(e) => pick(e.target)}
        />
        <button ref={choose} type="button" className={secondary} onClick={() => filePicker.current?.click()}>Choose files</button>
        <button type="button" className={secondary} onClick={() => folderPicker.current?.click()}>Choose a folder</button>
        {types.includes('.zip') && <span className="basis-full text-label text-haze">A .zip is unpacked and every file in it is checked; dependency and build folders are left out.</span>}
        {limits && <span className="text-label text-haze">Up to {limits.maxLibraryFiles} files in {group.label}, {limits.maxFileMb} MB each.</span>}
      </div>
      {leftOut && pending.length === 0 && <p role="status" className="m-0 mt-2 text-label text-haze">{leftOutNote(leftOut)}</p>}

      {pending.length > 0 && (
        <div className="mt-3">
          <p role="status" className="m-0 text-label font-semibold text-ink">Not added yet: press “Add to {group.label}” to keep {pending.length === 1 ? 'this file' : `these ${pending.length} files`}. Until then your library does not have {pending.length === 1 ? 'it' : 'them'}.</p>
          <p className="m-0 mt-1 text-label text-haze">Studio checks each file before it is added.</p>
          <FileList
            files={pending} listLabel={`Files to add to ${group.label}`} view={(f) => checks.view('organization', f)} onAcknowledge={(f, on) => checks.acknowledge('organization', f, on)}
            onRemove={(f) => { checks.forget('organization', f); setPending((all) => all.filter((x) => x !== f)); }} onEmptied={() => choose.current?.focus()}
          />
          {leftOut && <p role="status" className="m-0 mt-2 text-label text-haze">{leftOutNote(leftOut)}</p>}
          {checks.waitingFor && <p className="m-0 mt-2 text-label text-haze">{checks.waitingFor}</p>}
          {error && <p role="alert" className="m-0 mt-2 text-label text-reef">{error}</p>}
          <div className="mt-2 flex gap-2">
            <button type="button" className={primary} disabled={!checks.canContinue || saving} onClick={() => void add()}>{saving ? 'Adding…' : `Add to ${group.label}`}</button>
            <button type="button" className={secondary} onClick={() => { pending.forEach((f) => checks.forget('organization', f)); setPending([]); setError(null); choose.current?.focus(); }}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Says plainly when some stored files are used by no project yet, and offers a new project that starts with them. */
function Overview({ library }: { library: OrgLibrary }) {
  const items = library.groups.flatMap((g) => g.files.map((f) => ({ key: itemKey(g.id, f.name), unused: (f.projects ?? []).length === 0 })));
  const unused = items.filter((i) => i.unused);
  const projects = library.projects ?? [];
  if (unused.length === 0) return null;
  return (
    <div role="status" className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[10px] bg-surface p-3">
      <p className="m-0 min-w-0 max-w-prose flex-1">
        {projects.length === 0
          ? 'You have no project yet. Your files are used only by a project you add them to.'
          : unused.length === items.length
            ? 'None of these files is added to a project yet, so no project uses them.'
            : `${unused.length} of your ${items.length} files ${unused.length === 1 ? 'is' : 'are'} not added to any project yet.`}
      </p>
      <button type="button" className={secondary} onClick={() => startProjectWith(unused.map((i) => i.key))}>Create a project with these artifacts</button>
    </div>
  );
}

/** The organization's own skills, design guidance and rules: kept once, listed here with the projects each is added to, and removable. Each action happens at once; it is not part of Save settings. */
export function OrganizationArtifacts() {
  const [library, setLibrary] = useState<OrgLibrary | null>(null);
  const [limits, setLimits] = useState<UploadLimits | null>(null);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    api.organization().then(setLibrary, () => setFailed(true));
    api.limits().then(setLimits, () => undefined);
  }, []);

  if (failed) return <p role="alert" className="m-0 text-reef">Studio could not load the library. Check that it is still running, then reload this page.</p>;
  if (!library) return <p className="m-0 text-haze">Loading…</p>;
  return (
    <>
      <p className="m-0 max-w-prose">Add your files once here, then choose which projects follow each one. A project uses only the files added to it.</p>
      <Overview library={library} />
      {/* One card per group: three across from xl, two from md, one on a phone. */}
      <div className="mt-4 grid items-stretch gap-4 md:grid-cols-2 xl:grid-cols-3">
        {library.groups.map((group) => (
          <Group key={group.id} group={group} projects={library.projects ?? []} limits={limits} onLibrary={setLibrary} onNotice={setNotice} />
        ))}
      </div>
      <div aria-live="polite" className="mt-3 min-h-5 text-label">
        {notice && (
          <p className={`m-0 inline-flex items-center gap-1.5 ${notice.ok ? 'text-buoy' : 'text-reef'}`} role={notice.ok ? undefined : 'alert'}>
            {notice.ok ? <CircleCheck size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />} {notice.text}
          </p>
        )}
      </div>
    </>
  );
}
