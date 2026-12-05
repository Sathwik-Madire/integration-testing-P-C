import { useState } from 'react';
import { withVersion } from '../lib/engineVersion';
import { CircleAlert, CircleCheck, LoaderCircle, Plus, Search, Trash2 } from 'lucide-react';
import type { ProjectSummary } from '../../../shared/types';
import { api } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { useProjects } from '../hooks/useProjects';
import { forgetProject } from '../state/pages';
import { ALL, filtersFor, matches, type ProjectFilter } from '../lib/projectFilters';
import { pageShell, primary } from '../lib/ui';
import { ConfirmDialog } from './ConfirmDialog';
import { PageHeader, PageTitle } from './PageHeader';
import { NeedsAdmin } from './NeedsAdmin';

/** One sign and one word per state, so status never depends on colour alone. */
export function statusOf(p: ProjectSummary): { word: string; icon: 'alert' | 'check' | 'working' | null; tone: string } {
  if (p.needsYou) return { word: 'Needs you', icon: 'alert', tone: 'text-lantern' };
  if (p.run === 'complete') return { word: 'Finished', icon: 'check', tone: 'text-buoy' };
  if (p.run === 'running' || p.run === 'queued') return { word: 'Working', icon: 'working', tone: 'text-ink' };
  if (p.run === 'failed') return { word: 'Stopped early', icon: 'alert', tone: 'text-reef' };
  if (p.run === 'cancelled') return { word: 'Stopped', icon: null, tone: 'text-haze' };
  return { word: 'Ready', icon: null, tone: 'text-haze' };
}

/** One segment per stage, filled for each finished stage: this project's own progress, not decoration. */
function Progress({ done, total }: { done: number; total: number }) {
  return (
    <span className="flex w-full items-center gap-3">
      <span className="flex flex-1 gap-[3px]" aria-hidden="true">
        {Array.from({ length: total }, (_, i) => (
          <span key={i} className={`h-1.5 flex-1 rounded-full ${i < done ? 'bg-course' : 'bg-raised'}`} />
        ))}
      </span>
      <span className="shrink-0 text-small text-haze">{done} of {total} stages</span>
    </span>
  );
}

/** A row of totals above the list: where the whole workload stands, and what waits for the person. */
function Totals({ projects }: { projects: ProjectSummary[] }) {
  const cells = [
    { label: 'Projects', value: projects.length, note: 'in your workspace', tone: '' },
    { label: 'Needs you', value: projects.filter((p) => p.needsYou).length, note: 'waiting for your review', tone: 'text-lantern' },
    { label: 'Working', value: projects.filter((p) => p.run === 'running' || p.run === 'queued').length, note: 'being built now', tone: 'text-course' },
    { label: 'Finished', value: projects.filter((p) => p.run === 'complete').length, note: 'all stages done', tone: 'text-buoy' },
  ];
  return (
    <dl className="grid grid-cols-2 overflow-hidden rounded-[12px] border border-rule bg-surface sm:grid-cols-4">
      {cells.map((c, i) => (
        <div key={c.label} className={`flex flex-col gap-1 border-rule px-5 py-4 ${i % 2 === 1 ? 'border-l' : ''} ${i > 1 ? 'max-sm:border-t' : ''} sm:border-l sm:first:border-l-0`}>
          <dt className="text-label text-haze">{c.label}</dt>
          <dd className={`m-0 font-display text-[1.875rem] font-semibold leading-none tracking-tight tabular-nums ${c.tone}`}>{c.value}</dd>
          <dd className="m-0 text-small text-haze">{c.note}</dd>
        </div>
      ))}
    </dl>
  );
}

function Status({ project }: { project: ProjectSummary }) {
  const { word, icon, tone } = statusOf(project);
  return (
    <span className={`inline-flex items-center gap-1.5 ${tone}`}>
      {icon === 'alert' && <CircleAlert size={15} aria-hidden="true" />}
      {icon === 'check' && <CircleCheck size={15} aria-hidden="true" />}
      {icon === 'working' && <LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
      {word}
    </span>
  );
}

export function ProjectsPage() {
  const { projects, error, refreshing, refresh } = useProjects();
  const { engines, engineName, agentName, buildEngines, pegaTargets } = useConfig();
  const ownPage = engines.filter((e) => e.ownPage).map((e) => e.id);
  const filters = filtersFor(buildEngines, pegaTargets.length > 0, ownPage.length > 0, projects ?? []);
  const [doomed, setDoomed] = useState<ProjectSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Said after a delete that kept a backup, so the person knows where the metadata is and that it can be restored.
  const [backupNotice, setBackupNotice] = useState<{ name: string; folder: string | null } | null>(null);
  // Projects waiting on a person come first; otherwise the newest.
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ProjectFilter>(ALL);
  const ordered = [...(projects ?? [])]
    .sort((a, b) => Number(b.needsYou) - Number(a.needsYou))
    .filter((p) => matches(p, filter, ownPage) && p.name.toLowerCase().includes(query.trim().toLowerCase()));

  function ask(project: ProjectSummary) {
    setDeleteError(null);
    setBackupNotice(null);
    setDoomed(project);
  }

  async function remove(permanent: boolean) {
    if (!doomed) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const result = await api.deleteProject(doomed.slug, permanent);
      setBackupNotice(permanent ? null : { name: doomed.name, folder: result?.backup ?? null });
      forgetProject(doomed.slug);
      setDoomed(null);
      await refresh();
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : 'Could not delete the project.');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div data-page className={pageShell}>
      <PageHeader>
        <PageTitle title="Projects" info="Each project is a build from a requirements document, with your approval at every stage." />
        <a href="#/new" className={`${primary} inline-flex items-center gap-1.5`}><Plus size={15} aria-hidden="true" />New project</a>
      </PageHeader>

      {backupNotice && (
        <p role="status" className="mt-6 text-label text-ink">
          {backupNotice.name} was deleted. Its metadata is stored as a backup{backupNotice.folder ? ` (${backupNotice.folder})` : ''}, and you can restore it: ask {agentName} to bring the project back from that folder.
        </p>
      )}
      {error && !projects && <p role="alert" className="mt-6 text-reef">{error}</p>}
      {error && projects && <p role="status" className="mt-6 text-label text-haze">Could not refresh the list, so this is what Studio saw last. {error}</p>}
      {!projects && !error && <p role="status" className="mt-6 text-haze">Loading projects…</p>}
      {projects && refreshing && !error && <p role="status" className="mt-6 text-label text-haze">Updating…</p>}

      {projects && projects.length === 0 && (
        <div className="mt-10 max-w-prose rounded-[12px] border border-dashed border-control bg-surface p-8">
          <p className="m-0 font-display text-section font-semibold">No projects yet.</p>
          <p className="m-0 mt-1 text-haze">
            Upload a requirements document and Studio takes it from there: a plan, a design, the build and the checks, with your approval at every stage.
          </p>
          <a href="#/new" className={`${primary} mt-4 inline-flex items-center`}>Start with a requirements file</a>
        </div>
      )}

      {projects && projects.length > 0 && (
        <div className="mt-6 space-y-4">
          <Totals projects={projects} />
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-[14rem] flex-1 sm:max-w-xs">
              <Search size={15} aria-hidden="true" className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-haze" />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search projects" aria-label="Search projects" className="h-9 w-full rounded-full border border-control bg-surface pl-9 pr-3 text-body text-ink placeholder:text-haze focus:border-course focus:outline-none focus:ring-[3px] focus:ring-course/20" />
            </div>
            <div role="group" aria-label="Filter projects" className="inline-flex gap-0.5 rounded-full border border-rule bg-raised p-0.5">
              {filters.map((f) => (
                <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)} className={`rounded-full px-3.5 py-1 text-label font-medium transition ${filter === f.id ? 'bg-surface text-ink shadow-sm' : 'text-haze hover:text-ink'}`}>{f.label}</button>
              ))}
            </div>
          </div>
          {ordered.length === 0 && <p role="status" className="m-0 py-10 text-center text-haze">No projects match.</p>}
        </div>
      )}

      {ordered.length > 0 && (
        <table role="table" className="mt-4 block w-full text-left">
          <caption className="sr-only">Projects</caption>
          <thead role="rowgroup" className="sr-only">
            <tr role="row">
              <th role="columnheader" scope="col">Project</th>
              <th role="columnheader" scope="col">Engine</th>
              <th role="columnheader" scope="col">Stage</th>
              <th role="columnheader" scope="col">Progress</th>
              <th role="columnheader" scope="col">Status</th>
              <th role="columnheader" scope="col">Actions</th>
            </tr>
          </thead>
          {/* One card per project; the cards fill the width in as many columns as fit. The table roles stay, so a screen reader still hears a table. */}
          <tbody role="rowgroup" className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(100%,21rem),1fr))]">
            {ordered.map((p) => (
              <tr key={p.slug} role="row" className="relative grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] content-start gap-x-3 gap-y-1.5 rounded-[12px] border border-rule bg-surface p-5 transition-[transform,box-shadow,border-color] duration-300 [transition-timing-function:var(--ease-out)] hover:-translate-y-0.5 hover:border-control hover:shadow-[var(--shadow-pop)] focus-within:border-control">
                <th role="rowheader" scope="row" className="col-start-1 min-w-0 break-words text-left font-display text-[1.125rem] font-semibold leading-snug tracking-tight">
                  {/* The link's own box is stretched over the whole card, so a click anywhere on the card opens the project; the delete button sits above it. */}
                  <a href={`#/p/${p.slug}`} className="underline-offset-4 after:absolute after:inset-0 after:rounded-[12px] after:content-[''] hover:underline focus-visible:after:outline focus-visible:after:outline-2 focus-visible:after:outline-offset-2">{p.name}</a>
                </th>
                <td role="cell" className="relative z-10 col-start-2 row-start-1 -m-2.5 text-right">
                  <NeedsAdmin action="project.delete">
                  <button
                    type="button" onClick={() => ask(p)} aria-label={`Delete ${p.name}`}
                    className="inline-flex size-11 items-center justify-center rounded-full text-haze transition-colors hover:text-reef sm:size-9"
                  >
                    <Trash2 size={16} aria-hidden="true" />
                  </button>
                  </NeedsAdmin>
                </td>
                <td role="cell" className="col-span-2 text-small text-haze">{p.engine ? withVersion(engineName(p.engine), p.engineVersion) : 'Not chosen yet'} · {p.currentStage ?? 'All done'}</td>
                <td role="cell" className="col-span-2 mt-3"><Progress done={p.done} total={p.total} /></td>
                <td role="cell" className="col-span-2 mt-1 text-label font-medium"><Status project={p} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <ConfirmDialog
        open={doomed !== null} title={`Delete ${doomed?.name ?? 'this project'} permanently?`} confirmLabel="Yes, delete permanently" cancelLabel="Cancel"
        alternativeLabel="No, keep a backup" onAlternative={() => void remove(false)}
        working={deleting} workingLabel="Deleting…" error={deleteError} onConfirm={() => void remove(true)} onCancel={() => setDoomed(null)}
      >
        <p className="m-0"><strong>Yes</strong> removes the project and everything saved about it for good. No backup is kept, and it cannot be brought back.</p>
        <p className="m-0 mt-2">
          <strong>No</strong> still removes the project, but its requirements, approvals, documents and chat are kept in a backup folder, so you can ask {agentName} to restore it.
        </p>
      </ConfirmDialog>
    </div>
  );
}
