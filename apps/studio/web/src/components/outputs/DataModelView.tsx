import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { DataClassFile, DataModel, DataTable, StageStatus } from '../../../../shared/types';
import { useDataModel } from '../../hooks/useDataModel';
import { savedMode } from '../../lib/codeTheme';
import { belongsTo, createsSentence, gapSentences, holds, usedBySentences, variableLine } from '../../lib/dataWords';
import { humanize } from '../../lib/plainNames';
import { FileEditor } from './CodeFileViewer';
import { DocumentView } from './DocumentView';
import { Empty, Skeleton } from './Empty';
import { ErDiagram } from './ErDiagram';

interface Props {
  slug: string;
  /** Data design reads the designed tables; Data build reads the migrations. */
  stage: 'design' | 'build';
  status: StageStatus;
  /** The stage's own note, for example why it was skipped. */
  note: string | null;
  /** The database design document, kept under Technical details in Data design. */
  documentPath: string | null;
  /** Takes the reader to the process diagram; left out when the project has none. Gets the first step that has a diagram element. */
  onShowInProcess?: (elementId: string) => void;
}

const h3 = 'm-0 text-section font-semibold';
const base = (file: string) => file.split('/').pop() ?? file;
const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
const quietLink = 'bg-transparent p-0 text-label text-plate-course underline underline-offset-2 hover:no-underline';

function Gaps({ gaps }: { gaps: DataModel['gaps'] }) {
  const sentences = gapSentences(gaps);
  if (sentences.length === 0) return null;
  return (
    <section aria-labelledby="data-gaps" className="mt-6">
      <h3 id="data-gaps" className={h3}>Differences from the design</h3>
      <ul className="m-0 mt-2 list-none p-0">
        {sentences.map((sentence) => <li key={sentence} className="border-b border-plate-rule py-1.5">{sentence}</li>)}
      </ul>
    </section>
  );
}

function Changes({ model }: { model: DataModel }) {
  return (
    <section aria-labelledby="data-migrations" className="mt-6">
      <h3 id="data-migrations" className={h3}>Database changes, in order</h3>
      <ol aria-label="Database changes in the order they run" className="m-0 mt-2 list-decimal pl-6 marker:tabular-nums marker:text-plate-haze">
        {model.migrations.map((m) => <li key={m.file} className="border-b border-plate-rule py-1.5 pl-1">{createsSentence(m.tables)}</li>)}
      </ol>
    </section>
  );
}

function TableCard({ model, table, selected, onShowInProcess }: { model: DataModel; table: DataTable; selected: boolean; onShowInProcess?: Props['onShowInProcess'] }) {
  const links = model.links.filter((l) => l.table === table.name);
  const target = links.find((l) => l.elementId !== '')?.elementId;
  const held = holds(table.columns);
  const sentences = [...belongsTo(table), ...usedBySentences(links)];
  return (
    <li data-selected={selected ? 'true' : 'false'} className={`rounded-[10px] border p-3 ${selected ? 'border-plate-course bg-plate-rule' : 'border-plate-rule'}`}>
      <h4 className="m-0 text-body font-semibold">{humanize(table.name)}</h4>
      {held !== '' && <p className="m-0 mt-1 text-label">Holds: {held}.</p>}
      {table.partial && <p className="m-0 mt-1 text-label text-plate-haze">Some of what it holds could not be read.</p>}
      {sentences.map((sentence) => <p key={sentence} className="m-0 mt-1 text-label text-plate-haze">{sentence}</p>)}
      {onShowInProcess && target !== undefined && (
        <button type="button" onClick={() => onShowInProcess(target)} className={`mt-2 ${quietLink}`}>Show in the process</button>
      )}
    </li>
  );
}

function Stored({ model, stage, selected, onSelect, onShowInProcess }: { model: DataModel; stage: Props['stage']; selected: string | null; onSelect: (name: string | null) => void; onShowInProcess?: Props['onShowInProcess'] }) {
  const [diagram, setDiagram] = useState(false);
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 id={headingId} className={h3}>What is stored</h3>
        <button type="button" aria-expanded={diagram} onClick={() => setDiagram((d) => !d)} className={quietLink}>{diagram ? 'Hide diagram' : 'Show diagram'}</button>
      </div>
      <p className="m-0 mt-1 text-plate-haze">{summary(model, stage)}</p>
      {diagram && <div className="mt-3"><ErDiagram tables={model.tables} selected={selected} onSelect={(name) => onSelect(name === selected ? null : name)} /></div>}
      <ul aria-label="What is stored" className="m-0 mt-3 grid list-none grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3 p-0">
        {model.tables.map((t) => <TableCard key={t.name} model={model} table={t} selected={t.name === selected} onShowInProcess={onShowInProcess} />)}
      </ul>
    </section>
  );
}

/** The verdict line: what the design or the build holds, in numbers a person can check against the cards. */
function summary(model: DataModel, stage: Props['stage']): string {
  const tables = plural(model.tables.length, 'table');
  if (stage === 'design') return `The design stores information in ${tables}.`;
  if (model.source === 'design') return `Nothing has been built yet. The design stores information in ${tables}.`;
  return model.migrations.length > 0 ? `The build creates ${tables} in ${plural(model.migrations.length, 'database change')}.` : `The build creates ${tables}.`;
}

/** A repository or entity class opens in the same code viewer the Code stage uses. */
function Classes({ classes, onOpen }: { classes: DataClassFile[]; onOpen: (c: DataClassFile) => void }) {
  if (classes.length === 0) return null;
  return (
    <section aria-labelledby="data-classes">
      <h4 id="data-classes" className="m-0 text-label font-semibold text-plate-haze">Repository and entity classes</h4>
      <ul className="m-0 mt-1 grid list-none grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-x-6 gap-y-1 p-0">
        {classes.map((c) => (
          <li key={c.file} className="border-b border-plate-rule">
            <button type="button" onClick={() => onOpen(c)} className="flex w-full items-baseline justify-between gap-2 py-1.5 text-left text-label hover:bg-plate-rule">
              <span className="min-w-0 truncate font-semibold">{base(c.file)}<span className="sr-only"> for {c.table}</span></span>
              <span aria-hidden="true" className="shrink-0 text-small text-plate-haze">{c.table}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Drawer({ slug, file, onClose }: { slug: string; file: DataClassFile; onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    close.current?.focus();
    root.current?.scrollIntoView?.({ block: 'nearest' });
  }, [file.file]);
  return (
    <aside ref={root} aria-label={`Code for ${file.table}`} onKeyDown={(e) => e.key === 'Escape' && onClose()} data-mode={savedMode()} className="code-theme flex h-[26rem] min-w-0 flex-col border border-code-border">
      <div className="flex items-center justify-between border-b border-code-border bg-code-bar px-3 py-1">
        <p className="m-0 text-label font-semibold">Code for {file.table}</p>
        <button ref={close} type="button" aria-label="Close file" onClick={onClose} className="code-ease grid size-6 place-items-center rounded-[6px] text-code-muted hover:bg-code-hover hover:text-code-fg">
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col bg-code-bg"><FileEditor key={file.file} slug={slug} path={file.file} /></div>
    </aside>
  );
}

function TableTechnical({ table }: { table: DataTable }) {
  return (
    <section aria-label={`Table ${table.name}`}>
      <h5 className="m-0 text-label font-semibold">{table.name}</h5>
      {table.file && <p className="m-0 text-small text-plate-haze">Defined in {base(table.file)}</p>}
      {table.partial && <p className="m-0 text-small text-plate-haze">Columns not fully read: the definition uses something Studio does not understand.</p>}
      <table aria-label={`Columns of ${table.name}`} className="mt-1 w-full border-collapse text-label">
        <thead>
          <tr className="border-b border-plate-rule text-left text-plate-haze">
            <th scope="col" className="py-1 pr-3 font-normal">Column</th>
            <th scope="col" className="py-1 pr-3 font-normal">Type</th>
            <th scope="col" className="py-1 font-normal">Notes</th>
          </tr>
        </thead>
        <tbody>
          {table.columns.map((c) => (
            <tr key={c.name} className="border-b border-plate-rule align-top">
              <td className="py-1 pr-3 font-semibold">{c.name}</td>
              <td className="py-1 pr-3">{c.type}</td>
              <td className="py-1">
                {[c.primaryKey ? 'Primary key' : '', c.references ? `Foreign key to ${c.references.table}${c.references.column ? `.${c.references.column}` : ''}` : '', c.nullable ? '' : 'Required'].filter(Boolean).join(', ')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {table.indexes.length > 0 && <p className="m-0 mt-1 text-label"><span className="text-plate-haze">Indexes: </span>{table.indexes.join('; ')}</p>}
    </section>
  );
}

/** Table, column and file names, the migration files, the classes and the design document. Closed until asked for. */
function TechnicalDetails({ slug, model, stage, documentPath }: { slug: string; model: DataModel; stage: Props['stage']; documentPath: string | null }) {
  const [open, setOpen] = useState(false);
  const [openClass, setOpenClass] = useState<DataClassFile | null>(null);
  const panelId = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section className="mt-6">
      <button
        type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1.5 rounded-[10px] py-1 text-label font-semibold text-plate-ink hover:underline"
      >
        <Chevron size={15} aria-hidden="true" className="shrink-0" />
        Technical details
      </button>
      {open && (
        <div id={panelId} className="mt-3 space-y-5 border-l border-plate-rule pl-4">
          {model.truncated && <p role="status" className="m-0 text-label text-plate-haze">Some tables, migrations or large files were left out to keep this view fast.</p>}
          <div className="space-y-4">{model.tables.map((t) => <TableTechnical key={t.name} table={t} />)}</div>
          {model.migrations.length > 0 && (
            <section>
              <h4 className="m-0 text-label font-semibold text-plate-haze">Database change files</h4>
              <ol aria-label="Database change files" className="m-0 mt-1 list-none p-0 text-label">
                {model.migrations.map((m) => (
                  <li key={m.file} className="flex flex-wrap items-baseline gap-x-3 border-b border-plate-rule py-1">
                    <span className="tabular-nums text-plate-haze">{m.order}.</span>
                    <span className="font-semibold">{base(m.file)}</span>
                    <span className="text-plate-haze">{m.tables.length > 0 ? m.tables.join(', ') : 'Changes existing tables'}</span>
                  </li>
                ))}
              </ol>
            </section>
          )}
          {stage === 'build' && <Classes classes={model.classes} onOpen={setOpenClass} />}
          {openClass && <Drawer slug={slug} file={openClass} onClose={() => setOpenClass(null)} />}
          {stage === 'design' && documentPath && (
            <section aria-label="Database design document"><DocumentView slug={slug} path={documentPath} /></section>
          )}
        </div>
      )}
    </section>
  );
}

/** No database: why, and what information the process handles instead, from the plan's own account of each step. */
function NoDatabase({ model, note }: { model: DataModel; note: string | null }) {
  const reason = note !== null && note.trim().toLowerCase().replace(/\.$/, '') !== 'no database needed' ? note.trim() : null;
  const sentence = reason !== null ? (/[.!?]$/.test(reason) ? reason : `${reason}.`) : 'Information is kept only while the process is running.';
  return (
    <div>
      <h3 className={h3}>No database needed</h3>
      <p className="m-0 mt-1 max-w-prose">This project does not need a database. {sentence}</p>
      <h3 className={`${h3} mt-6`}>What information the process handles</h3>
      {model.variables.length === 0 ? (
        <p className="m-0 mt-1 max-w-prose text-plate-haze">The information the process handles could not be read from the build plan yet. It appears here once the plan lists what each step reads and writes.</p>
      ) : (
        <ul aria-label="Information the process handles" className="m-0 mt-3 grid list-none grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3 p-0">
          {model.variables.map((v) => {
            const line = variableLine(v);
            return (
              <li key={v.name} className="rounded-[10px] border border-plate-rule p-3">
                <span className="block text-body font-semibold">{humanize(v.name)}</span>
                {line !== null && <span className="mt-1 block text-label text-plate-haze">{line}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * The Data design and Data build stages in words: what is stored (a card per table), the database changes in order and
 * the differences between design and build. Names, columns, files and SQL stay under a closed "Technical details".
 * A project with no database says so and shows what information the process handles instead.
 */
export function DataModelView({ slug, stage, status, note, documentPath, onShowInProcess }: Props) {
  const loaded = useDataModel(slug, stage === 'design' ? 'design' : undefined);
  const [selected, setSelected] = useState<string | null>(null);
  if (loaded.state === 'loading') return <Skeleton />;
  if (loaded.state === 'error') return <p role="alert" className="m-0 py-6 text-plate-ink">{loaded.message}</p>;
  const { model } = loaded;

  if (model.source === 'none') {
    if (status === 'skipped') return <div className="py-2 text-plate-ink"><NoDatabase model={model} note={note} /></div>;
    return (
      <div className="text-plate-ink">
        <Empty title="The data model appears here.">{stage === 'design' ? 'The data model appears here once the database design has been written.' : 'The data model appears here once the database changes have been written.'}</Empty>
        {stage === 'design' && documentPath && <TechnicalDetails slug={slug} model={model} stage={stage} documentPath={documentPath} />}
      </div>
    );
  }

  return (
    <div className="py-2 text-plate-ink">
      <Stored model={model} stage={stage} selected={selected} onSelect={setSelected} onShowInProcess={onShowInProcess} />
      {stage === 'build' && model.migrations.length > 0 && <Changes model={model} />}
      {stage === 'build' && <Gaps gaps={model.gaps} />}
      <TechnicalDetails slug={slug} model={model} stage={stage} documentPath={documentPath} />
    </div>
  );
}
