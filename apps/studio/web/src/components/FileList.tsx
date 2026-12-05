import { Ban, ChevronDown, ChevronRight, CircleCheck, Eye, FileText, Image as ImageIcon, LoaderCircle, TriangleAlert, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { BundleEntry, BundleSummary, DocumentReport } from '../../../shared/types';
import type { CheckView } from '../hooks/useDocumentChecks';
import { formatSize } from '../lib/format';
import { canPreview } from '../lib/preview';
import { SecretChanges } from './SecretChanges';

const WORDS = { ok: 'Looks fine', warn: 'Check this', block: 'Blocked' } as const;
const TONES = { ok: 'text-buoy', warn: 'text-lantern', block: 'text-reef' } as const;
const ICONS = { ok: CircleCheck, warn: TriangleAlert, block: Ban } as const;

const small = 'inline-flex h-7 items-center rounded-full border border-control px-3 text-label text-ink transition-colors hover:bg-ground active:bg-ground';

/** What a screen reader hears when results change: one sentence per file that has an answer, and how many are still being checked. */
function announcement(files: File[], view: (file: File) => CheckView | undefined): string {
  const views = files.map((f) => [f, view(f)] as const);
  const waiting = views.filter(([, v]) => v?.state === 'checking').length;
  const done = views.flatMap(([f, v]) =>
    v?.state === 'done' ? [`${f.name}: ${WORDS[v.report.verdict]}.${v.report.bundle ? ` ${addedLine(v.report)}.` : ''}`] : []);
  return [waiting > 0 ? `Checking ${waiting} ${waiting === 1 ? 'file' : 'files'}.` : '', ...done].filter(Boolean).join(' ');
}

/** A zip's own findings, without the ones its files already show under themselves. */
function withOwnFindings(report: DocumentReport): DocumentReport {
  if (!report.bundle) return report;
  const shownBelow = new Set(report.bundle.entries.flatMap((e) => e.findings.map((f) => f.message)));
  return { ...report, findings: report.findings.filter((f) => f.id !== 'entry-blocked' && !shownBelow.has(f.message)) };
}

function Findings({ report, id }: { report: DocumentReport; id: string }) {
  const missing = report.findings.some((f) => f.id === 'not-a-brd') ? (report.looksLikeBrd?.missing ?? []) : [];
  return (
    <ul id={id} className="m-0 list-none space-y-1 p-0 pb-2 pl-[23px] pr-1 text-label text-ink">
      {report.findings.map((f, i) => (
        <li key={`${f.id}-${i}`} className={f.severity === 'note' ? 'text-haze' : undefined}>
          {/* The checker's message for a file that is not a BRD ends with a short "Not found:" sentence; the full list is shown once, below. */}
          {f.id === 'not-a-brd' ? f.message.split(' Not found:')[0] : f.message}
          {f.excerpt && !f.changes && <> <code className="rounded-[6px] bg-raised px-1 font-mono text-small">{f.excerpt}</code></>}
          <SecretChanges finding={f} />
        </li>
      ))}
      {missing.length > 0 && <li className="text-haze">Not found: {missing.join(', ')}.</li>}
    </ul>
  );
}

/** The result under one file: an icon and a word, the reasons on request, and Use anyway for a warning only. */
function Result({ file, view, onAcknowledge }: { file: File; view: CheckView; onAcknowledge: (file: File, on: boolean) => void }) {
  const detailsId = useId();
  const verdict = view.state === 'done' ? view.report.verdict : null;
  // A blocked file's reasons are open straight away; the others open on request.
  const [open, setOpen] = useState(verdict === 'block');
  if (view.state === 'checking') {
    return (
      <p className="m-0 inline-flex items-center gap-1.5 pb-2 pl-[23px] text-label text-haze">
        <LoaderCircle size={14} aria-hidden="true" className="motion-safe:animate-spin" /> Checking…
      </p>
    );
  }
  const { acknowledged } = view;
  const report = withOwnFindings(view.report);
  const Icon = ICONS[report.verdict];
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-2 pl-[23px] text-label">
        <span className={`inline-flex items-center gap-1.5 font-semibold ${TONES[report.verdict]}`}>
          <Icon size={14} aria-hidden="true" /> {WORDS[report.verdict]}
        </span>
        {report.findings.length > 0 && (
          <button
            type="button" aria-expanded={open} aria-controls={detailsId} aria-label={`Details for ${file.name}`}
            className="inline-flex items-center gap-0.5 text-ink underline underline-offset-2 hover:text-course" onClick={() => setOpen((o) => !o)}
          >
            {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />} Details
          </button>
        )}
        {report.verdict === 'warn' && (!report.bundle || report.findings.some((f) => f.severity === 'warn')) && (acknowledged ? (
          <>
            <span className="text-haze">You chose to use it.</span>
            <button type="button" aria-label={`Do not use: ${file.name}`} className={small} onClick={() => onAcknowledge(file, false)}>Do not use</button>
          </>
        ) : (
          <button type="button" aria-label={`Use anyway: ${file.name}`} className={small} onClick={() => onAcknowledge(file, true)}>Use anyway</button>
        ))}
      </div>
      {open && report.findings.length > 0 && <Findings report={report} id={detailsId} />}
    </>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What a zip contributes, in plain words: "12 files will be added", or that nothing will be. */
function addedLine(report: DocumentReport): string {
  const bundle = report.bundle as BundleSummary;
  if (report.verdict === 'block') {
    const blocked = bundle.entries.filter((e) => e.verdict === 'block').length;
    return `Nothing from this zip will be added${blocked > 0 ? `: ${plural(blocked, 'file is', 'files are')} blocked` : ''}`;
  }
  return `${plural(bundle.keptCount, 'file', 'files')} will be added`;
}

function kindsLine(bundle: BundleSummary, project: boolean): string {
  const { documents, text, images } = bundle.counts;
  const parts = project
    // A Camunda 7 project zip keeps models, code and settings; the checker counts them all as documents.
    ? [documents + text + images > 0 ? plural(documents + text + images, 'project file', 'project files') : '']
    : [
        images > 0 ? plural(images, 'image', 'images') : '',
        text > 0 ? plural(text, 'text or Markdown file', 'text or Markdown files') : '',
        documents > 0 ? plural(documents, 'PDF or Word document', 'PDF or Word documents') : '',
      ].filter(Boolean);
  return [parts.join(', '), formatSize(bundle.totalBytes), bundle.ignoredCount > 0 ? `${bundle.ignoredCount} left out` : ''].filter(Boolean).join(' · ');
}

/** Files shown before "Show all": the first few, and always every file that is blocked or needs a look. */
const FIRST_FILES = 8;

function EntryRow({ zip, entry, acknowledged, onAcknowledgeEntry }: { zip: File; entry: BundleEntry; acknowledged: boolean; onAcknowledgeEntry?: Props['onAcknowledgeEntry'] }) {
  const isImage = entry.type === 'image' && entry.verdict === 'ok';
  const Icon = isImage ? ImageIcon : ICONS[entry.verdict];
  const tone = isImage ? 'text-haze' : TONES[entry.verdict];
  const word = isImage ? 'Image, read by the AI' : WORDS[entry.verdict];
  const reasons = entry.findings.filter((f) => f.severity !== 'note');
  return (
    <li className="py-1">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className="min-w-0 break-all text-ink">{entry.path}</span>
        <span className="text-haze">{formatSize(entry.size)}</span>
        <span className={`inline-flex items-center gap-1.5 font-semibold ${tone}`}><Icon size={14} aria-hidden="true" /> {word}</span>
        {entry.verdict === 'warn' && onAcknowledgeEntry && (acknowledged ? (
          <>
            <span className="text-haze">You chose to use it.</span>
            <button type="button" aria-label={`Do not use: ${entry.path}`} className={small} onClick={() => onAcknowledgeEntry(zip, entry.path, false)}>Do not use</button>
          </>
        ) : (
          <button type="button" aria-label={`Use anyway: ${entry.path}`} className={small} onClick={() => onAcknowledgeEntry(zip, entry.path, true)}>Use anyway</button>
        ))}
      </div>
      {reasons.length > 0 && (
        <ul className="m-0 mt-0.5 list-none space-y-0.5 p-0 pl-4 text-haze">
          {reasons.map((f, i) => (
            <li key={`${f.id}-${i}`}>{f.message}{f.excerpt && !f.changes && <> <code className="rounded-[6px] bg-raised px-1 font-mono text-small">{f.excerpt}</code></>}<SecretChanges finding={f} /></li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** What a zip holds (a BRD folder, or a Camunda 7 project): what will be added, each file with its own result, and what is left out and why. */
function Inside({ file, bundle, blocked, acknowledged, onAcknowledgeEntry, project }: { file: File; bundle: BundleSummary; blocked: boolean; acknowledged: ReadonlySet<string>; onAcknowledgeEntry?: Props['onAcknowledgeEntry']; project: boolean }) {
  const [all, setAll] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const ignoredId = useId();
  const shown = bundle.entries.filter((e, i) => all || i < FIRST_FILES || e.verdict !== 'ok');
  const summary = { verdict: blocked ? 'block' : 'ok', bundle } as DocumentReport;
  return (
    <section aria-label={`Inside ${file.name}`} className="pb-3 pl-[23px] pr-1 text-label">
      <p className="m-0 font-semibold text-ink">{addedLine(summary)}</p>
      {!blocked && <p className="m-0 mt-0.5 text-haze">{kindsLine(bundle, project)}</p>}
      {!project && bundle.counts.images > 0 && (
        <p className="m-0 mt-0.5 max-w-prose text-haze">Images are read by the AI when the plan starts, so Studio cannot check what they say for hidden instructions, secrets or personal data.</p>
      )}
      {bundle.entries.length > 0 && (
        <ul aria-label={`Files in ${file.name}`} className="m-0 mt-2 list-none divide-y divide-rule p-0">
          {shown.map((e) => <EntryRow key={e.path} zip={file} entry={e} acknowledged={acknowledged.has(e.path)} onAcknowledgeEntry={onAcknowledgeEntry} />)}
        </ul>
      )}
      {shown.length < bundle.entries.length && (
        <button type="button" className={`${small} mt-2`} onClick={() => setAll(true)}>Show all {bundle.entries.length} files</button>
      )}
      {bundle.ignoredCount > 0 && (
        <div className="mt-2">
          <button
            type="button" aria-expanded={showIgnored} aria-controls={ignoredId}
            className="inline-flex items-center gap-0.5 text-ink underline underline-offset-2 hover:text-course" onClick={() => setShowIgnored((o) => !o)}
          >
            {showIgnored ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />} Left out: {plural(bundle.ignoredCount, 'file', 'files')}
          </button>
          {showIgnored && (
            <ul id={ignoredId} className="m-0 mt-1 list-none space-y-0.5 p-0 text-haze">
              {bundle.ignored.map((i) => <li key={i.path}><span className="break-all text-ink">{i.path}</span>: {i.reason}</li>)}
              {bundle.ignoredCount > bundle.ignored.length && <li>and {bundle.ignoredCount - bundle.ignored.length} more.</li>}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

interface Props {
  files: File[];
  listLabel: string;
  view: (file: File) => CheckView | undefined;
  onAcknowledge: (file: File, on: boolean) => void;
  /** "Use anyway" for one file inside a zip; the zip's list of files shows that button only when this is given. */
  onAcknowledgeEntry?: (file: File, entryPath: string, on: boolean) => void;
  onRemove: (file: File) => void;
  /** Gives each file that can be shown a Preview button; the button is passed back so focus can return to it. */
  onPreview?: (file: File, button: HTMLButtonElement) => void;
  /** The file being previewed now, if any. */
  previewing?: File | null;
  /** Called when the last file was removed, to put focus somewhere sensible. */
  onEmptied: () => void;
  /** The files are a Camunda 7 project (the migration), so a zip is described as project files and not as documents. */
  project?: boolean;
}

/** The files a person chose, each with its check result. Focus moves to the next file, or to `onEmptied`, after Remove. */
export function FileList({ files, listLabel, view, onAcknowledge, onAcknowledgeEntry, onRemove, onPreview, previewing = null, onEmptied, project = false }: Props) {
  const list = useRef<HTMLUListElement>(null);
  const removedAt = useRef<number | null>(null);

  useEffect(() => {
    if (removedAt.current === null) return;
    const index = removedAt.current;
    removedAt.current = null;
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('[data-remove]');
    if (buttons && buttons.length > 0) buttons[Math.min(index, buttons.length - 1)].focus();
    else onEmptied();
  }, [files, onEmptied]);

  return (
    <>
      <p aria-live="polite" className="sr-only">{announcement(files, view)}</p>
      {files.length > 0 && (
        <ul ref={list} className="m-0 mt-4 list-none space-y-1 p-0" aria-label={listLabel}>
          {files.map((f, index) => {
            const v = view(f);
            return (
              <li key={`${f.name}-${f.size}`} className="bg-surface px-3">
                <div className="flex h-[34px] items-center gap-2">
                  <FileText size={15} aria-hidden="true" className="shrink-0 text-haze" />
                  <span className="min-w-0 flex-1 truncate">{f.name}</span>
                  <span className="text-label text-haze">{formatSize(f.size)}</span>
                  {onPreview && canPreview(f.name) && (!v || (v.state === 'done' && v.report.verdict !== 'block')) && (
                    <button
                      type="button" aria-label={`Preview ${f.name}`} aria-pressed={previewing === f} className={`${small} gap-1 aria-pressed:bg-raised`}
                      onClick={(e) => onPreview(f, e.currentTarget)}
                    >
                      <Eye size={14} aria-hidden="true" /> Preview
                    </button>
                  )}
                  <button
                    type="button" data-remove aria-label={`Remove ${f.name}`} className="text-haze hover:text-ink"
                    onClick={() => {
                      removedAt.current = index;
                      onRemove(f);
                    }}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                </div>
                {v && <Result key={v.state === 'done' ? v.report.verdict : 'checking'} file={f} view={v} onAcknowledge={onAcknowledge} />}
                {v?.state === 'done' && v.report.bundle && (
                  <Inside file={f} bundle={v.report.bundle} blocked={v.report.verdict === 'block'} acknowledged={v.acknowledgedEntries} onAcknowledgeEntry={onAcknowledgeEntry} project={project} />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
