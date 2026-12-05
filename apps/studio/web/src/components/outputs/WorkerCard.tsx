import { Box, CircleCheck, CircleMinus, CircleX, Circle, Cog, Plug, Table2, User, X } from 'lucide-react';
import { forwardRef, useEffect, useId, useRef, useState } from 'react';
import type { BuildMapElement, TestScenario } from '../../../../shared/types';
import { savedMode } from '../../lib/codeTheme';
import { useText } from '../../hooks/useText';
import { findDecision, readDecisions } from '../../lib/dmn';
import { FileEditor } from './CodeFileViewer';
import { DMN_ACTION, DmnDrawer } from './DmnTable';

type Status = BuildMapElement['tests']['status'];

export const KIND_WORD: Record<BuildMapElement['kind'], string> = {
  worker: 'Worker', connector: 'Connector', decision: 'Decision table', user: 'Person task', other: 'Step',
};
export const KIND_ICON = { worker: Cog, connector: Plug, decision: Table2, user: User, other: Box } as const;
export const STATUS_WORD: Record<Status, string> = { passed: 'Passed', failed: 'Failed', 'not-run': 'Not run', none: 'No tests' };
export const STATUS_ICON = { passed: CircleCheck, failed: CircleX, 'not-run': Circle, none: CircleMinus } as const;
export const STATUS_TONE: Record<Status, string> = { passed: 'text-buoy', failed: 'text-reef', 'not-run': 'text-plate-haze', none: 'text-plate-haze' };

const heading = 'm-0 text-label font-semibold text-plate-haze';

function Chips({ label, values }: { label: string; values: string[] }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h4 id={id} className={heading}>{label}</h4>
      {values.length === 0 ? (
        <p className="m-0 mt-1 text-label text-plate-haze">Nothing recorded.</p>
      ) : (
        <ul className="m-0 mt-1 flex list-none flex-wrap gap-1.5 p-0">
          {values.map((v) => <li key={v} className="rounded-full border border-plate-haze px-2.5 py-0.5 text-label text-plate-ink">{v}</li>)}
        </ul>
      )}
    </section>
  );
}

/** Where the code opens: a drawer from the right that reads the file in the same viewer as the Code tab. */
function CodeDrawer({ slug, file, onClose }: { slug: string; file: string; onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    close.current?.focus();
  }, []);
  return (
    <div
      role="dialog" aria-label={`Code: ${file.split('/').pop()}`} data-mode={savedMode()}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
      className="code-theme fixed inset-y-0 right-0 z-[200] flex w-[min(46rem,100%)] flex-col border-l border-code-border bg-code-bg"
    >
      <div className="flex items-center justify-between border-b border-code-border bg-code-bar px-3 py-1.5">
        <p className="m-0 text-label font-semibold">Reading the code</p>
        <button ref={close} type="button" aria-label="Close code" onClick={onClose} className="code-ease grid size-7 place-items-center rounded-[6px] text-code-muted hover:bg-code-hover hover:text-code-fg">
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col bg-code-bg">
        <FileEditor key={file} slug={slug} path={file} />
      </div>
    </div>
  );
}

const pill = 'mt-2 inline-flex h-[34px] items-center rounded-full border border-plate-ink px-4 text-label font-semibold text-plate-ink transition-colors hover:bg-plate-rule';
const note = 'm-0 mt-2 text-label text-plate-haze';

/**
 * A decision is read as a table, never as code. The file is read once here to know whether it holds a table (Show table)
 * or a single expression (Show decision); with no readable file there is a plain note and no button.
 */
function DecisionAction({ slug, name, file, decision }: { slug: string; name: string; file: string | undefined; decision: string }) {
  if (file === undefined) return <p className={note}>The file for {name} was not found in the project.</p>;
  return <DecisionButton slug={slug} name={name} file={file} decision={decision} />;
}

function DecisionButton({ slug, name, file, decision }: { slug: string; name: string; file: string; decision: string }) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const loaded = useText(slug, file);
  if (loaded.state === 'loading') return null;
  const found = loaded.state === 'ready' ? findDecision(readDecisions(loaded.text), decision) : undefined;
  if (found === undefined || found.kind === 'other') return <p className={note}>The file for {name} could not be read.</p>;
  const mode = found.kind === 'table' ? 'table' : 'expression';
  return (
    <>
      <button ref={opener} type="button" onClick={() => setOpen(true)} className={pill}>{DMN_ACTION[mode]}</button>
      {open && (
        <DmnDrawer
          slug={slug} path={file} decision={decision} mode={mode}
          onClose={() => {
            setOpen(false);
            queueMicrotask(() => opener.current?.focus());
          }}
        />
      )}
    </>
  );
}

interface Props {
  slug: string;
  element: BuildMapElement;
  scenarios: TestScenario[];
  onClose: () => void;
}

/** What was built for one step of the process: how, what it reads and writes, what it can raise, and how it was tested. */
export const WorkerCard = forwardRef<HTMLElement, Props>(function WorkerCard({ slug, element, scenarios, onClose }, ref) {
  const [codeOpen, setCodeOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const impl = element.implementation;
  const Icon = KIND_ICON[element.kind];
  const covering = element.tests.scenarioIds.map((id) => scenarios.find((s) => s.id === id) ?? { id, name: id, status: 'not-run' as const });
  const StatusIcon = STATUS_ICON[element.tests.status];
  const facts: [string, string][] = [];
  if (impl?.className) facts.push(['Class', impl.className]);
  if (impl?.workerType) facts.push(['Job type', impl.workerType]);
  if (impl?.templateId) facts.push(['Connector template', impl.templateVersion ? `${impl.templateId}, version ${impl.templateVersion}` : impl.templateId]);
  if (impl?.decision) facts.push(['Decision table', impl.decision]);
  const closeCode = () => {
    setCodeOpen(false);
    queueMicrotask(() => opener.current?.focus());
  };

  return (
    <section ref={ref} tabIndex={-1} aria-labelledby={titleId} className="min-w-0 border border-plate-rule p-4 outline-offset-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id={titleId} className="m-0 break-words text-section font-semibold">{element.name}</h3>
          <p className="m-0 mt-0.5 inline-flex items-center gap-1.5 text-label text-plate-haze">
            <Icon size={14} aria-hidden="true" />
            {KIND_WORD[element.kind]}
          </p>
        </div>
        <button type="button" aria-label="Close details" onClick={onClose} className="grid size-7 shrink-0 place-items-center rounded-[6px] text-plate-haze hover:bg-plate-rule hover:text-plate-ink">
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      {element.missingInDiagram && <p className="m-0 mt-3 text-label font-semibold text-plate-ink">This step is in the design but is no longer in the diagram.</p>}

      <div className="mt-4 space-y-4">
        <section aria-label="How it is built">
          <h4 className={heading}>{impl?.label.startsWith('Connector + worker') ? 'Built as a connector and a worker' : 'How it is built'}</h4>
          {facts.length > 0 ? (
            <dl className="m-0 mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-body">
              {facts.map(([term, value]) => (
                <div key={term} className="contents">
                  <dt className="text-plate-haze">{term}</dt>
                  <dd className="m-0 break-words">{value}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="m-0 mt-1 text-body">{impl?.label ?? 'Nothing was recorded for this step.'}</p>
          )}
          {impl?.reason && <p className="m-0 mt-2 text-body">{impl.reason}</p>}
          {element.kind === 'decision' && impl?.decision !== undefined ? (
            <DecisionAction slug={slug} name={impl.decision} file={impl.file} decision={impl.decision} />
          ) : impl?.file ? (
            <button ref={opener} type="button" onClick={() => setCodeOpen(true)} className={pill}>Open code</button>
          ) : impl?.className ? (
            <p className={note}>The file for {impl.className} was not found in the project.</p>
          ) : null}
        </section>

        <Chips label="Reads" values={element.reads} />
        <Chips label="Writes" values={element.writes} />

        <section aria-labelledby={`${titleId}-errors`}>
          <h4 id={`${titleId}-errors`} className={heading}>Errors it can raise</h4>
          {element.errors.length === 0 ? (
            <p className="m-0 mt-1 text-label text-plate-haze">None recorded.</p>
          ) : (
            <ul className="m-0 mt-1 list-none space-y-1 p-0 text-body">{element.errors.map((e) => <li key={e} className="break-words">{e}</li>)}</ul>
          )}
        </section>

        <section aria-labelledby={`${titleId}-tests`}>
          <h4 id={`${titleId}-tests`} className={heading}>Tests</h4>
          {covering.length === 0 ? (
            <p className={`m-0 mt-1 inline-flex items-center gap-1.5 text-label ${STATUS_TONE.none}`}>
              <StatusIcon size={14} aria-hidden="true" />
              No test scenario covers this step.
            </p>
          ) : (
            <ul aria-label="Test scenarios for this step" className="m-0 mt-1 list-none p-0">
              {covering.map((s) => {
                const Mark = STATUS_ICON[s.status];
                return (
                  <li key={s.id} className="flex items-center gap-3 border-b border-plate-rule py-1.5 text-body">
                    <span className={`inline-flex w-20 shrink-0 items-center gap-1.5 text-label font-semibold ${STATUS_TONE[s.status]}`}>
                      <Mark size={14} aria-hidden="true" className="shrink-0" />
                      {STATUS_WORD[s.status]}
                    </span>
                    <span className="min-w-0 break-words">{s.name}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
      {codeOpen && impl?.file && <CodeDrawer slug={slug} file={impl.file} onClose={closeCode} />}
    </section>
  );
});
