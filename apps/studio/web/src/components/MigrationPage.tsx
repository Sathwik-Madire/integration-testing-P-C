import { useEffect, useId, useState } from 'react';
import type { MigrationNameCheck, MigrationSourceCheck, UploadLimits } from '../../../shared/types';
import { api } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { reportsOf, useDocumentChecks } from '../hooks/useDocumentChecks';
import { MIGRATION } from '../state/pages';
import { resetPrefix, useStored } from '../state/store';
import { field, formWithHelp, pageShell, primary, secondary } from '../lib/ui';
import { FileDrop } from './FileDrop';
import { PageHeader, PageTitle } from './PageHeader';

/** How long typing pauses before the path or the name is checked. */
export const CHECK_DELAY_MS = 350;

const MIGRATION_ENGINE = 'migration';
const extensionList = (extensions: string[]) => extensions.map((e) => e.slice(1).toUpperCase()).join(', ');

type Where = 'path' | 'upload';

/** Runs `check` for `value` once typing pauses; the answer is dropped when the value changed meanwhile or the page left. */
function useChecked<T>(value: string, check: (value: string) => Promise<T>): { result: T | null; checking: boolean } {
  const [state, setState] = useState<{ value: string; result: T | null } | null>(null);
  useEffect(() => {
    if (value.trim() === '') return;
    let current = true;
    const timer = setTimeout(() => {
      check(value.trim()).then(
        (result) => current && setState({ value, result }),
        () => current && setState({ value, result: null }),
      );
    }, CHECK_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
    // `check` is an api method that never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const answered = state !== null && state.value === value;
  return { result: answered ? state.result : null, checking: value.trim() !== '' && !answered };
}

const NO_FILES: File[] = [];
const forgetDraft = () => resetPrefix(MIGRATION);

const hint = 'm-0 mt-1 text-label text-haze';

/** Starts the move of a Camunda 7 project to Camunda 8: asks only what the migration needs, then hands over to the project's page. */
export function MigrationPage() {
  const { engines } = useConfig();
  const migration = engines.find((e) => e.id === MIGRATION_ENGINE);
  const versions = migration?.versions ?? [];

  // The page keeps its draft while the Studio tab is open, so leaving and coming back finds every choice as it was.
  const [where, setWhere] = useStored<Where>(`${MIGRATION}where`, 'path', { persist: true });
  const [path, setPath] = useStored(`${MIGRATION}path`, '', { persist: true });
  const [files, setFiles] = useStored<File[]>(`${MIGRATION}files`, NO_FILES);
  const [limits, setLimits] = useState<UploadLimits | null>(null);
  const [version, setVersion] = useStored<string | null>(`${MIGRATION}version`, null, { persist: true });
  const [name, setName] = useStored(`${MIGRATION}name`, '', { persist: true });
  const [nameTouched, setNameTouched] = useStored(`${MIGRATION}nameTouched`, false, { persist: true });
  const [approveMyself, setApproveMyself] = useStored(`${MIGRATION}approveMyself`, true, { persist: true });
  const [optimize, setOptimize] = useStored(`${MIGRATION}optimize`, false, { persist: true });
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const ids = { path: useId(), name: useId(), pathHint: useId(), nameHint: useId(), version: useId(), where: useId(), approve: useId(), improve: useId() };

  const checks = useDocumentChecks({ requirements: where === 'upload' ? files : [], organization: [] }, (picked) => api.checkMigrationFiles(picked), `${MIGRATION}checks`);
  const source = useChecked<MigrationSourceCheck>(where === 'path' ? path : '', api.checkMigrationSource);
  const nameCheck = useChecked<MigrationNameCheck>(name, api.checkMigrationName);

  useEffect(() => {
    api.limits().then(setLimits, () => undefined);
  }, []);

  // The version the table prefers, until the person picks another.
  const chosenVersion = version ?? migration?.defaultVersion ?? null;

  // Offer the project's own title as the name, until the person types one.
  const suggested = source.result?.ok ? source.result.title : null;
  useEffect(() => {
    if (!nameTouched && suggested) setName(suggested);
  }, [suggested, nameTouched]);

  const sourceReady = where === 'path' ? source.result?.ok === true : files.length > 0 && checks.canContinue;
  const nameReady = name.trim() !== '' && nameCheck.result?.available === true;
  const ready = sourceReady && nameReady && chosenVersion !== null && !starting;

  async function submit() {
    if (!ready || chosenVersion === null) return;
    setStarting(true);
    setError(null);
    try {
      const { slug } = await api.startMigration({
        name: name.trim(), target: chosenVersion, auto: !approveMyself, optimize,
        ...(where === 'path' ? { sourcePath: path.trim() } : { files, acknowledged: checks.acknowledgedNames }),
      });
      forgetDraft();
      window.location.hash = `#/p/${slug}`;
    } catch (e) {
      const refused = reportsOf(e);
      if (refused) checks.refresh(refused);
      setError(e instanceof Error ? e.message : 'Could not start the migration.');
      setStarting(false);
    }
  }

  const choice = (value: Where, label: string) => (
    <label className="flex cursor-pointer items-center gap-2 py-1 text-ink">
      <input type="radio" name={ids.where} value={value} checked={where === value} onChange={() => setWhere(value)} className="accent-[var(--course)]" />
      {label}
    </label>
  );

  return (
    <div data-page className={pageShell}>
      <PageHeader>
        <PageTitle title="Migrate to Camunda 8" info="Move a Camunda 7 project to Camunda 8, one stage at a time. You review each stage, and Studio asks you about anything it cannot decide for you." />
      </PageHeader>

      <div className={`mt-6 ${formWithHelp}`}>
      <section aria-labelledby="migration-scope" className="grid gap-4 rounded-[10px] bg-surface p-4 sm:grid-cols-2 sm:p-5 lg:col-start-2 lg:row-start-1 lg:grid-cols-1">
        <div>
          <h2 id="migration-scope" className="m-0 text-label font-semibold text-ink">What it does</h2>
          <p className="m-0 mt-1 text-label text-haze">Converts your process models, decision tables and forms. Asks you how each Java delegate should run on Camunda 8: as a job worker, a ready-made connector or a custom connector. Moves the code and your tests, checks the result, and shows a report for every step with its numbers and its cost.</p>
        </div>
        <div>
          <h2 className="m-0 text-label font-semibold text-ink">What it does not do</h2>
          <p className="m-0 mt-1 text-label text-haze">It never moves running cases or history, and never deploys anywhere, unless you ask for it and type your approval first. It never asks for a password or key in the chat: you only say where each one is kept. Your Camunda 7 project is only read, never changed. The result is a reviewed starting point, not something to release as it is.</p>
        </div>
      </section>

      <form
        className="lg:col-start-1 lg:row-start-1"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <fieldset className="m-0 border-0 p-0">
          <legend className="mb-1 block p-0 text-label text-ink">Your Camunda 7 project</legend>
          <div role="radiogroup" aria-label="Where your Camunda 7 project is" className="mb-3 flex flex-wrap gap-x-5">
            {choice('path', 'A folder or file on this computer')}
            {choice('upload', 'Upload files')}
          </div>

          {where === 'path' ? (
            <div>
              <label htmlFor={ids.path} className="sr-only">Folder or file path</label>
              <input
                id={ids.path} value={path} maxLength={1000} spellCheck={false} autoComplete="off" aria-describedby={ids.pathHint}
                aria-invalid={source.result !== null && !source.result.ok} placeholder="For example C:\Projects\invoice-approval" className={field}
                onChange={(e) => setPath(e.target.value)}
              />
              <p id={ids.pathHint} role={source.result && !source.result.ok ? 'alert' : 'status'} className={`${hint} ${source.result && !source.result.ok ? '!text-reef' : source.result ? '!text-buoy' : ''}`}>
                {path.trim() === '' ? 'Type or paste the full path. Studio only reads it; nothing there is changed.' : source.checking ? 'Checking…' : source.result?.message ?? 'Studio could not check that path. Try again.'}
              </p>
            </div>
          ) : (
            <FileDrop
              prompt="Drop your Camunda 7 files or a zip of the project here"
              hint={limits ? `${extensionList(limits.migrationExtensions)}. Up to ${limits.maxLibraryFiles} files, ${limits.maxFileMb} MB each. A zip of the whole project: one at a time, up to ${limits.bundle.maxMb} MB. Build folders, jars and scripts in it are left out.` : 'Process models, decision tables, forms, project and code files, or a zip of the project.'}
              extensions={limits?.migrationExtensions} pickerLabel="Choose Camunda 7 files" listLabel="Selected files" project
              files={files} onAdd={(picked) => setFiles((existing) => [...existing, ...picked.filter((f) => !existing.some((e) => e.name === f.name && e.size === f.size))])}
              onRemove={(f) => {
                checks.forget('requirements', f);
                setFiles((all) => all.filter((x) => x !== f));
              }}
              view={(f) => checks.view('requirements', f)} onAcknowledge={(f, on) => checks.acknowledge('requirements', f, on)}
              onAcknowledgeEntry={(f, entryPath, on) => checks.acknowledgeEntry('requirements', f, entryPath, on)}
            />
          )}
          {where === 'upload' && checks.waitingFor && <p className={hint}>{checks.waitingFor}</p>}
        </fieldset>

        <fieldset className="m-0 mt-6 border-0 p-0">
          <legend className="mb-1 block p-0 text-label text-ink">Move it to Camunda version</legend>
          <div role="radiogroup" aria-label="Camunda version" className="flex flex-wrap gap-x-5 gap-y-1">
            {versions.map((v) => (
              <label key={v.id} className="flex cursor-pointer items-center gap-2 py-1 text-ink">
                <input type="radio" name={ids.version} value={v.id} checked={chosenVersion === v.id} onChange={() => setVersion(v.id)} className="accent-[var(--course)]" />
                {v.label}
              </label>
            ))}
          </div>
          <p className={hint}>Moving the tests needs Camunda 8.9 or later; on 8.8 that step is left out.</p>
        </fieldset>

        <div className="mt-6">
          <label htmlFor={ids.name} className="mb-1 block text-label text-ink">Name of the new solution</label>
          <input
            id={ids.name} value={name} maxLength={120} aria-describedby={ids.nameHint} aria-invalid={nameCheck.result !== null && !nameCheck.result.available} className={field}
            onChange={(e) => {
              setNameTouched(true);
              setName(e.target.value);
            }}
          />
          <p id={ids.nameHint} role={nameCheck.result && !nameCheck.result.available ? 'alert' : undefined} className={`${hint} ${nameCheck.result && !nameCheck.result.available ? '!text-reef' : ''}`}>
            {nameCheck.result && !nameCheck.result.available
              ? nameCheck.result.message
              : suggested && name === suggested && !nameTouched ? 'Taken from your project. Change it if you like. It also becomes the folder name.' : 'This becomes the project\'s title and its folder name.'}
          </p>
        </div>

        <fieldset className="m-0 mt-6 border-0 p-0">
          <legend className="sr-only">How the migration runs</legend>
          <div className="flex items-start gap-2">
            <input id={ids.approve} type="checkbox" checked={approveMyself} onChange={(e) => setApproveMyself(e.target.checked)} aria-describedby={`${ids.approve}-note`} className="mt-1 accent-[var(--course)]" />
            <div>
              <label htmlFor={ids.approve} className="cursor-pointer text-ink">Approve each stage myself</label>
              <p id={`${ids.approve}-note`} className="m-0 text-label text-haze">
                {approveMyself
                  ? 'Studio stops after each stage and waits for your approval.'
                  : 'Studio approves automatically where there is nothing wrong. Problems and open decisions still stop and ask you.'}
              </p>
            </div>
          </div>
          <div className="mt-3 flex items-start gap-2">
            <input id={ids.improve} type="checkbox" checked={optimize} onChange={(e) => setOptimize(e.target.checked)} aria-describedby={`${ids.improve}-note`} className="mt-1 accent-[var(--course)]" />
            <div>
              <label htmlFor={ids.improve} className="cursor-pointer text-ink">Also propose improvements</label>
              <p id={`${ids.improve}-note`} className="m-0 text-label text-haze">After a successful migration, Studio suggests ways to simplify it. Nothing changes unless you approve it.</p>
            </div>
          </div>
        </fieldset>

        {error && <p role="alert" className="m-0 mt-4 text-reef">{error}</p>}

        <div className="mt-6 flex gap-2">
          <button type="submit" disabled={!ready} className={primary}>{starting ? 'Starting…' : 'Start migration'}</button>
          <a href="#/" onClick={forgetDraft} className={`${secondary} inline-flex items-center`}>Cancel</a>
        </div>
      </form>
      </div>
    </div>
  );
}
