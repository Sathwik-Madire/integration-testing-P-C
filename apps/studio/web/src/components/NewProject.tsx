import { useEffect, useId, useState } from 'react';
import type { OrgLibrary, UploadLimits } from '../../../shared/types';
import { api } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { reportsOf, useDocumentChecks } from '../hooks/useDocumentChecks';
import { usePreview } from '../hooks/usePreview';
import { choicesOf, EMPTY_DRAFT, viewOf, type BuildDraft } from '../lib/buildChoices';
import { NEW_PROJECT, NEW_PROJECT_ORGANIZATION } from '../state/pages';
import { resetPrefix, useStored } from '../state/store';
import { field, formWithHelp, pageShell, primary, secondary } from '../lib/ui';
import { AGENT_REASON_ID, BuildChoices } from './BuildChoices';
import { FileDrop } from './FileDrop';
import { FilePreview } from './FilePreview';
import { allOrganizationItems, OrganizationChoice } from './OrganizationChoice';
import { PageHeader, PageTitle } from './PageHeader';

const NO_FILES: File[] = [];
const forgetDraft = () => resetPrefix(NEW_PROJECT);

const extensionList = (extensions: string[]) => extensions.map((e) => e.slice(1).toUpperCase()).join(', ');

export function NewProject() {
  // The page keeps its draft while the Studio tab is open: leaving and coming back finds the files, their checks, the name and the preview.
  const [files, setFiles] = useStored<File[]>(`${NEW_PROJECT}files`, NO_FILES);
  const [name, setName] = useStored(`${NEW_PROJECT}name`, '', { persist: true });
  const [touched, setTouched] = useStored(`${NEW_PROJECT}touched`, false, { persist: true });
  // The engine and its options: names and choices only (a key is typed in the model picker and never reaches this slice).
  // Memory only, so it is kept when the person visits another tab and back, and starts empty again after a page reload.
  const [build, setBuild] = useStored<BuildDraft>(`${NEW_PROJECT}build`, EMPTY_DRAFT);
  const { engines } = useConfig();
  const view = viewOf(build, engines);
  const choices = choicesOf(view);
  const [limits, setLimits] = useState<UploadLimits | null>(null);
  // The company's files a project can follow. Null while unknown (or when Studio could not list them): then the project is created without a choice.
  const [library, setLibrary] = useState<OrgLibrary | null>(null);
  // Null until the person (or "Create a project with these artifacts" in Settings) chooses: then every file is chosen.
  const [chosenOrganization, setChosenOrganization] = useStored<string[] | null>(NEW_PROJECT_ORGANIZATION, null, { persist: true });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const checks = useDocumentChecks({ requirements: files, organization: [] }, undefined, `${NEW_PROJECT}checks`);
  const preview = usePreview(files, `${NEW_PROJECT}preview`);
  const nameId = useId();
  const hintId = useId();
  const whyId = useId();
  // Why Create is off for want of an engine, said only once the files and the name are in, so the first thing a person sees is not a complaint. The missing model of a Yes is said under the providers.
  const why = view.engine === null && files.length > 0 && name.trim() !== '' ? view.reason : null;

  useEffect(() => {
    api.limits().then(setLimits, () => undefined);
    try {
      api.organization().then(setLibrary, () => undefined);
    } catch {
      /* no list of company files: the project is created without a choice */
    }
  }, []);
  const available = library ? allOrganizationItems(library) : [];
  const organization = chosenOrganization === null ? available : chosenOrganization.filter((k) => available.includes(k));

  // Offer a name from the first readable file, until the person types their own.
  useEffect(() => {
    const first = files.find((f) => /\.(md|txt)$/i.test(f.name));
    if (touched || !first) return;
    let current = true;
    api.suggestTitle(first).then(({ title }) => current && title && setName((n) => (n === '' ? title : n)), () => undefined);
    return () => {
      current = false;
    };
  }, [files, touched]);

  // A zip says what the project is called through its own content (a heading in a document, or its one folder), never through the zip's file name.
  const zip = files.find((f) => /\.zip$/i.test(f.name));
  const zipView = zip ? checks.view('requirements', zip) : undefined;
  const zipName = zipView?.state === 'done' ? (zipView.report.bundle?.suggestedName ?? null) : undefined;
  useEffect(() => {
    if (!touched && zipName) setName((n) => (n === '' ? zipName : n));
  }, [zipName, touched]);

  const addFiles = (picked: File[]) => {
    setError(null);
    setFiles((existing) => [...existing, ...picked.filter((f) => !existing.some((e) => e.name === f.name && e.size === f.size))]);
  };

  async function submit() {
    if (choices === null) return;
    setSaving(true);
    setError(null);
    try {
      const created = library
        ? await api.createProject(name.trim(), files, checks.acknowledgedNames, choices ?? undefined, organization)
        : await api.createProject(name.trim(), files, checks.acknowledgedNames, choices ?? undefined);
      forgetDraft();
      window.location.hash = `#/p/${created.summary.slug}`;
    } catch (e) {
      const refused = reportsOf(e);
      if (refused) checks.refresh(refused);
      setError(e instanceof Error ? e.message : 'Could not create the project.');
      setSaving(false);
    }
  }

  return (
    <div data-page className={pageShell}>
      <PageHeader>
        <PageTitle title="New project" info="Add the requirements document. Studio keeps your files on this computer, checks each one before saving it, and uses them to plan the build." />
      </PageHeader>

      {/* One grid, no wrapper around the form (it is `display: contents`), so the parts can be placed in either column: with no preview,
          What happens next is the right column; with one, the preview is, and What happens next sits under the project name. On a phone
          everything stacks in reading order. */}
      <div className={`mt-6 ${formWithHelp} lg:gap-y-0`}>
      <form
        id="new-project-form" className="contents"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="min-w-0 lg:col-start-1 lg:row-start-1">
          <FileDrop
            prompt={limits?.bundle ? 'Drop requirements, images or a zip of the BRD folder here' : 'Drop requirements files here'}
            hint={limits ? `${extensionList(limits.extensions)}. Up to ${limits.maxFiles} files, ${limits.maxFileMb} MB each.${limits.bundle ? ` A zip of the BRD folder: one at a time, up to ${limits.bundle.maxMb} MB, ${limits.bundle.maxEntries} files.` : ''}` : 'PDF, Word, Markdown, text or images, or a zip of the BRD folder.'}
            extensions={limits ? [...limits.extensions, ...(limits.bundle ? [limits.bundle.extension] : [])] : undefined} pickerLabel="Choose requirements files" listLabel="Selected files"
            files={files} onAdd={addFiles} onRemove={(f) => {
              checks.forget('requirements', f);
              setFiles((all) => all.filter((x) => x !== f));
            }}
            view={(f) => checks.view('requirements', f)} onAcknowledge={(f, on) => checks.acknowledge('requirements', f, on)}
            onAcknowledgeEntry={(f, entryPath, on) => checks.acknowledgeEntry('requirements', f, entryPath, on)}
            onPreview={preview.toggle} previewing={preview.open}
          />
        </div>

        {preview.open && (
          <div className="min-w-0 lg:col-start-2 lg:row-span-6 lg:row-start-1 lg:sticky lg:top-6">
            <FilePreview file={preview.open} onClose={preview.close} />
          </div>
        )}

        <div className="min-w-0 lg:col-start-1 lg:row-start-2 lg:mt-6">
          <label htmlFor={nameId} className="mb-1 block text-label text-ink">Project name</label>
          <input
            id={nameId} value={name} maxLength={120} aria-describedby={hintId} className={field}
            onChange={(e) => {
              setTouched(true);
              setName(e.target.value);
            }}
          />
          <p id={hintId} className="m-0 mt-1 text-label text-haze">This becomes the project's title and its folder name. Check it matches your document.</p>
          {zipName === null && name.trim() === '' && (
            <p role="status" className="m-0 mt-1 text-label text-haze">Studio could not tell the project's name from the zip's content. Type the name.</p>
          )}
        </div>

        <div className="min-w-0 lg:col-start-1 lg:row-start-3 lg:mt-6">
          <BuildChoices draft={build} view={view} onChange={setBuild} />
          {library && <OrganizationChoice library={library} selected={organization} onChange={setChosenOrganization} />}
        </div>

        {preview.open && <WhatHappensNext className="lg:col-start-1 lg:row-start-4 lg:mt-6" />}

        {(error || checks.waitingFor || why) && (
          <div className="min-w-0 space-y-2 lg:col-start-1 lg:row-start-5 lg:mt-6">
            {error && <p role="alert" className="m-0 text-reef">{error}</p>}
            {checks.waitingFor && <p className="m-0 text-label text-haze">{checks.waitingFor}</p>}
            {why && <p id={whyId} className="m-0 text-label text-haze">{why}</p>}
          </div>
        )}

        <div className="flex gap-2 lg:col-start-1 lg:row-start-6 lg:mt-6">
          <button type="submit" disabled={saving || files.length === 0 || name.trim() === '' || choices === null || !checks.canContinue} aria-describedby={why ? whyId : view.reason ? AGENT_REASON_ID : undefined} className={primary}>
            {saving ? 'Creating…' : 'Create project'}
          </button>
          <a href="#/" onClick={forgetDraft} className={`${secondary} inline-flex items-center`}>Cancel</a>
        </div>
      </form>

      {!preview.open && <WhatHappensNext className="lg:col-start-2 lg:row-span-6 lg:row-start-1 lg:sticky lg:top-6" />}
      </div>
    </div>
  );
}

function WhatHappensNext({ className }: { className: string }) {
  return (
    <aside aria-labelledby="new-project-next" className={`rounded-[10px] bg-surface p-4 sm:p-5 ${className}`}>
      <h2 id="new-project-next" className="m-0 text-section font-semibold">What happens next</h2>
      <ol className="m-0 mt-2 list-decimal space-y-2 pl-5 text-haze">
        <li>Studio checks each file before it saves it, and tells you about anything it cannot read.</li>
        <li>It plans the build from your requirements and waits for your approval.</li>
        <li>Each later stage, from the design to the checks, also waits for your approval.</li>
      </ol>
      <p className="m-0 mt-3 text-label text-haze">Your files stay on this computer.</p>
    </aside>
  );
}
