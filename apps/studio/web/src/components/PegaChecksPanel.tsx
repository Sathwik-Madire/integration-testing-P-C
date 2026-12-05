import { useCallback, useEffect, useId, useState } from 'react';
import type { PegaChecks, PegaNameComparison } from '../../../shared/types';
import { api, ApiError } from '../api/client';
import { secondary } from '../lib/ui';
import { RecordsNotRead, RecordsRead } from './PegaRecordLists';

const NEEDS = 'Needs your decision';
/** How many kinds of record the plain card shows before "Show all". Names are never shown in the plain card. */
const GROUPS_SHOWN = 12;
const names = (list: string[]) => (list.length === 0 ? 'none' : list.join(', '));

function Card({ title, needs, children }: { title: string; needs: boolean; children: React.ReactNode }) {
  return (
    <section aria-label={title} className={`min-w-0 break-words rounded-[10px] border p-4 ${needs ? 'border-amber-500 bg-surface' : 'border-rule bg-surface'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="m-0 text-label font-semibold text-ink">{title}</h4>
        {needs && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-small font-medium text-amber-900">{NEEDS}</span>}
      </div>
      {children}
    </section>
  );
}

/** A scrollable region for a long block, so one card never makes the whole page thousands of pixels tall. Focusable so the keyboard can scroll it. */
function Scroll({ label, children }: { label: string; children: React.ReactNode }) {
  return <div role="group" aria-label={label} tabIndex={0} className="mt-2 max-h-64 min-w-0 overflow-y-auto rounded-[6px] border border-rule p-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">{children}</div>;
}

function Compare({ label, c, onlyExportNote }: { label: string; c: PegaNameComparison; /** Added after "only in the export" when that difference is information, not a disagreement. */ onlyExportNote?: string }) {
  if (c.both.length + c.onlyExport.length + c.onlyDocument.length === 0) return null;
  return (
    <ul className="m-0 mt-2 list-none p-0 text-label text-haze">
      <li>{label} in both: {names(c.both)}</li>
      <li>{`${label} only in the export${onlyExportNote ? ` ${onlyExportNote}` : ''}: ${names(c.onlyExport)}`}</li>
      <li>{label} only in the document: {names(c.onlyDocument)}</li>
    </ul>
  );
}

/**
 * "Checks on your export": what Orkest found out about the Pega export that a person should know before the plan is written, in plain words.
 * Computed again each time the panel opens and whenever the uploaded files change, so a document added later is compared too.
 * A check that needs a decision is marked, and the planning interview asks about it.
 */
export function PegaChecksPanel({ slug, files }: { slug: string; /** The names of the files uploaded to this project: a change asks for the checks again. */ files: string[] }) {
  const [checks, setChecks] = useState<PegaChecks | null>(null);
  const [problem, setProblem] = useState('');
  const load = useCallback(() => {
    api.pegaChecks(slug).then((c) => { setChecks(c); setProblem(''); }, (e) => setProblem(e instanceof ApiError ? e.message : 'The checks could not be read.'));
  }, [slug]);
  useEffect(() => { load(); }, [load, files.join('|')]); // eslint-disable-line react-hooks/exhaustive-deps
  if (checks === null) return problem ? <p role="alert" className="text-label text-red-700">{problem}</p> : null;
  return <Loaded checks={checks} problem={problem} load={load} />;
}

function Loaded({ checks, problem, load }: { checks: PegaChecks; problem: string; load: () => void }) {
  const { version, records, contents, sources } = checks;
  const [showAll, setShowAll] = useState(false);
  const listId = useId();
  const visible = showAll ? contents.groups : contents.groups.slice(0, GROUPS_SHOWN);
  const hidden = contents.groups.length - visible.length;
  return (
    <section aria-label="Checks on your export" className="mt-6 min-w-0">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="m-0 text-body font-semibold">Checks on your export</h3>
        <button type="button" className={secondary} onClick={load}>Check again</button>
      </div>
      <p className="m-0 mt-1 text-label text-haze">{checks.needsDecision.length > 0 ? `${checks.needsDecision.length} of these need your decision. The planning interview asks about each one.` : 'Nothing here needs a decision from you.'}</p>
      {problem && <p role="alert" className="mt-2 text-label text-red-700">{problem}</p>}
      <div className="mt-3 grid min-w-0 gap-3 lg:grid-cols-2">
        <Card title="Pega version" needs={version.needsDecision}>
          <p className="m-0 mt-2 text-label">{version.statement}</p>
          {version.evidence && (
            <p className="m-0 mt-1 text-small text-haze">
              {version.evidence.level === 'verified' ? `Verified on ${version.evidence.runs} real ${version.evidence.runs === 1 ? 'export' : 'exports'}` : 'Not yet verified on a real export'}
            </p>
          )}
        </Card>
        <Card title="Records read" needs={records.needsDecision}>
          <p className="m-0 mt-2 text-label">{records.statement}</p>
          {records.unread === undefined && records.real.length > 0 && (
            <details className="mt-3">
              <summary className="cursor-pointer text-haze">Technical details: the {records.real.length} {records.real.length === 1 ? 'rule' : 'rules'} not read</summary>
              <Scroll label="Rules that could not be read"><ul className="m-0 list-disc pl-5 text-label">{records.real.map((r) => <li key={`${r.type}-${r.name}`} className="[overflow-wrap:anywhere]">{r.typeTitle}: {r.name}</li>)}</ul></Scroll>
            </details>
          )}
        </Card>
        <Card title="Do the sources agree?" needs={sources.needsDecision}>
          <p className="m-0 mt-2 text-label">{sources.statement}</p>
          <Compare label="Stages" c={sources.stages} />
          <Compare label="Statuses" c={sources.statuses} onlyExportNote="(for information)" />
        </Card>
        <Card title="What the export contains" needs={false}>
          <p className="m-0 mt-2 text-label">{contents.statement}</p>
          <ul id={listId} className="m-0 mt-2 list-none p-0 text-label">
            <li>{contents.historyTitle ?? 'History records'}: {contents.history}</li>
            {contents.dataRows > 0 && <li>{contents.dataRowsTitle ?? 'Data rows'}: {contents.dataRows}</li>}
            {visible.map((g) => (
              <li key={g.type}><span className="font-medium">{g.title}</span>: {g.count}{g.countedOnly ? ' (counted, not listed)' : ''}</li>
            ))}
          </ul>
          {(hidden > 0 || showAll) && contents.groups.length > GROUPS_SHOWN && (
            <button type="button" className={`${secondary} mt-2`} aria-expanded={showAll} aria-controls={listId} onClick={() => setShowAll((v) => !v)}>
              {showAll ? 'Show fewer kinds' : `Show all ${contents.groups.length} kinds (${hidden} more)`}
            </button>
          )}
          <details className="mt-3">
            <summary className="cursor-pointer text-haze">Technical details</summary>
            <Scroll label="Names by kind of record">
              <dl className="m-0 min-w-0 text-label">
                {contents.groups.map((g) => (
                  <div key={g.type} className="mb-2 min-w-0 last:mb-0">
                    <dt className="break-all text-haze">{g.type}</dt>
                    <dd className="m-0 [overflow-wrap:anywhere]">{g.countedOnly ? `${g.count} (counted, not listed)` : g.names.length === 0 ? `${g.count}` : g.names.join(', ')}</dd>
                  </div>
                ))}
              </dl>
            </Scroll>
          </details>
        </Card>
      </div>
      <RecordsNotRead records={records} />
      <RecordsRead records={records} contents={contents} />
    </section>
  );
}
