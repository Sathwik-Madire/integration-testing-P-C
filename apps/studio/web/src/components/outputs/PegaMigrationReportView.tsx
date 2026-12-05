import { ChevronDown, ChevronRight, Circle, CircleCheck, CircleHelp, CircleX, PlayCircle, RefreshCw, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';
import type { EngineChoice } from '../../../../shared/types';
import type { CamundaElement, CaseLevelDeadline, MigrationStatus, PegaMigrationReport, ScenarioItem, ServiceLevelEntry } from '../../../../shared/pega-migration-report';
import { api } from '../../api/client';
import { Skeleton } from './Empty';
import { camundaSide, catalogueNames, catalogueSentence, CHIP_WORD, COUNT_WORDS, itemsOf, modelBuilt, movedExplanation, movedTitle, pegaKind, pegaStepName, plainReason, plainSummary, reportNames, RESULT_MEANING,resultSentence, connectionName, tileSentence, type Listed } from './pegaMigrationPlain';

/** What "Run the checks" asks the project's own coding agent. Studio never runs the checks itself. */
export const runChecksMessage = (label: string): string =>
  `Run the migration checks on ${label}: start the local ${label} runtime, run every business scenario against the migrated workflow and the automatic tests, and report which pass and which fail.`;

const button = 'inline-flex h-10 items-center gap-2 rounded-full bg-plate-course px-5 text-label font-semibold text-white shadow-[0_1px_0_rgb(255_255_255/0.2)_inset,0_4px_12px_-4px_rgb(168_86_10/0.5)] transition hover:brightness-110 active:scale-[0.97] disabled:cursor-not-allowed disabled:bg-plate-rule disabled:text-plate-haze disabled:shadow-none';
const quietButton = 'inline-flex h-9 items-center gap-1.5 rounded-full border border-plate-rule px-4 text-label font-semibold text-plate-ink transition hover:bg-[color-mix(in_srgb,var(--plate-rule)_40%,transparent)] disabled:opacity-60';

const CHIP: Record<MigrationStatus, { icon: typeof Circle; cls: string; bar: string }> = {
  migrated: { icon: CircleCheck, cls: 'text-plate-haze', bar: 'bg-buoy' },
  difference: { icon: TriangleAlert, cls: 'text-plate-course', bar: 'bg-plate-course' },
  yet_to_migrate: { icon: Circle, cls: 'text-plate-haze', bar: 'bg-plate-haze' },
  not_migrated: { icon: CircleX, cls: 'text-reef', bar: 'bg-reef' },
  decision: { icon: CircleHelp, cls: 'text-plate-ink', bar: 'bg-plate-haze' },
};

/** A short, muted result mark. A result that carries its own labelled line (what is different, why not carried over, what to decide) shows no mark: that line says it. */
function Chip({ status, word }: { status: MigrationStatus; word?: string }) {
  const c = CHIP[status];
  const Icon = c.icon;
  const text = word ?? CHIP_WORD[status];
  if (text === '') return null;
  return <span className={`inline-flex items-center gap-1 whitespace-nowrap text-label ${c.cls}`}><Icon size={14} aria-hidden="true" className="shrink-0" />{text}</span>;
}

function Camunda({ el, status, built }: { el: CamundaElement | null; status: MigrationStatus; built: boolean }) {
  const side = camundaSide(el, status, built);
  return <span className={side.built ? 'min-w-0 font-semibold text-plate-ink' : 'min-w-0 text-plate-haze'}>{side.text}</span>;
}

/** A button that opens a plain list; the label says what is inside. */
function Expand({ label, items, defaultOpen = false }: { label: string; items: Listed[]; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  if (items.length === 0) return null;
  return (
    <div>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)} className="inline-flex items-center gap-1 rounded-[10px] py-0.5 text-label font-semibold text-plate-ink underline-offset-2 hover:underline">
        <Chevron size={14} aria-hidden="true" className="shrink-0" />{label}
      </button>
      {open && (
        <ul id={id} className="m-0 mt-1 list-none space-y-1 border-l border-plate-rule p-0 pl-3">
          {items.map((l, i) => (
            <li key={i} className="text-body text-plate-ink"><span className="font-semibold">{l.name}</span>{l.workflow !== l.name && <span className="text-plate-haze">, in {l.workflow}</span>}{l.sentence !== '' && <span className="block text-label text-plate-haze">{l.sentence}</span>}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Legend() {
  return (
    <section aria-label="What the results mean" className="min-w-0">
      <h3 className="m-0 text-section font-semibold">What the results mean</h3>
      <ul className="m-0 mt-1 list-none space-y-0.5 p-0">
        {(['migrated', 'difference', 'yet_to_migrate', 'not_migrated', 'decision'] as MigrationStatus[]).map((k) => <li key={k} className="flex items-start gap-1.5 text-label text-plate-ink"><span aria-hidden="true" className={`mt-1.5 size-2 shrink-0 rounded-full ${CHIP[k].bar}`} />{RESULT_MEANING[k]}</li>)}
      </ul>
    </section>
  );
}

function InShort({ report }: { report: PegaMigrationReport }) {
  const { unchanged, changed, todo } = plainSummary(report);
  const block = (title: string, hint: string, list: Listed[], open: boolean) => (
    <div className="min-w-0">
      <h4 className="m-0 text-body font-semibold text-plate-ink">{title} <span className="font-normal text-plate-haze">({list.length})</span></h4>
      <p className="m-0 text-label text-plate-haze">{list.length === 0 ? 'Nothing here.' : hint}</p>
      <Expand label={`Show the ${list.length} ${list.length === 1 ? 'item' : 'items'}`} items={list} defaultOpen={open && list.length <= 8} />
    </div>
  );
  return (
    <section aria-label="In short" className="min-w-0 space-y-3">
      <h3 className="m-0 text-section font-semibold">In short</h3>
      {block('Carried over unchanged', 'These work in Camunda the way they did in Pega.', unchanged, false)}
      {block('Carried over with changes', 'These are in Camunda, but they work differently. Each one says exactly what is different.', changed, true)}
      {block('Not carried over, or still to do', 'These are not in the Camunda process yet, or are deliberately left out.', todo, true)}
    </section>
  );
}

function Bar({ report }: { report: PegaMigrationReport }) {
  const s = report.summary.steps;
  const parts = (['migrated', 'difference', 'yet_to_migrate', 'not_migrated', 'decision'] as MigrationStatus[]).map((k) => ({ k, n: s[k] })).filter((p) => p.n > 0);
  const label = `${(['migrated', 'difference', 'yet_to_migrate', 'not_migrated', 'decision'] as MigrationStatus[]).map((k) => `${s[k]} ${COUNT_WORDS[k]}`).join(', ')}, out of ${s.found} Pega steps`;
  return (
    <div>
      <div role="img" aria-label={label} className="flex h-3 w-full overflow-hidden rounded-full bg-plate-rule">
        {parts.map((p) => <span key={p.k} data-segment={p.k} className={CHIP[p.k].bar} style={{ width: `${(p.n / Math.max(s.found, 1)) * 100}%` }} />)}
      </div>
      <ul className="m-0 mt-2 flex list-none flex-wrap gap-x-5 gap-y-1 p-0 text-label text-plate-ink">
        {(['migrated', 'difference', 'yet_to_migrate', 'not_migrated', 'decision'] as MigrationStatus[]).filter((k) => s[k] > 0 || k === 'migrated').map((k) => (
          <li key={k} className="inline-flex items-center gap-1.5"><span aria-hidden="true" className={`size-2.5 rounded-full ${CHIP[k].bar}`} />{s[k]} {COUNT_WORDS[k]}</li>
        ))}
      </ul>
    </div>
  );
}

function Counts({ report }: { report: PegaMigrationReport }) {
  const tiles: { noun: string; meaning: string; what: 'workflows' | 'steps' | 'decisions' | 'conditions'; c: PegaMigrationReport['summary']['steps'] }[] = [
    { noun: 'Workflows', meaning: 'the separate processes in Pega.', what: 'workflows', c: report.summary.workflows },
    { noun: 'Steps', meaning: 'the individual things that happen in a workflow.', what: 'steps', c: report.summary.steps },
    { noun: 'Decisions', meaning: 'Pega steps that choose a path using a rule.', what: 'decisions', c: report.summary.decisions },
    { noun: 'Conditions between steps', meaning: 'rules that say when the flow takes one path rather than another.', what: 'conditions', c: report.summary.conditions },
  ];
  return (
    <section aria-label="What was found in Pega" className="min-w-0 space-y-3">
      <h3 className="m-0 text-section font-semibold">What was found in Pega, and what happens to it</h3>
      {tiles.map((t) => {
        const changed = itemsOf(report, t.what, 'difference');
        const left = itemsOf(report, t.what).filter((l) => l.status !== 'migrated' && l.status !== 'difference');
        return (
          <div key={t.noun} data-tile={t.what}>
            <p className="m-0 text-body text-plate-ink">{tileSentence(t.noun, t.meaning, t.c)}</p>
            {t.what === 'decisions' && t.c.found > 0 && <Expand label={`Show the ${t.c.found} ${t.c.found === 1 ? 'decision' : 'decisions'}`} items={itemsOf(report, 'decisions')} />}
            {t.what !== 'decisions' && <Expand label={`${changed.length} changed: show what is different`} items={changed} />}
            {t.what !== 'decisions' && <Expand label={`${left.length} not carried over or still to do: show which`} items={left} />}
          </div>
        );
      })}
    </section>
  );
}

function Workflow({ w, first, built, shared, names }: { w: PegaMigrationReport['workflows'][number]; first: boolean; built: boolean; shared: boolean; names: Record<string, string> }) {
  const [open, setOpen] = useState(first);
  const id = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section className="border-b border-plate-rule py-2">
      <h4 className="m-0">
        <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-[10px] py-1 text-left">
          <Chevron size={16} aria-hidden="true" className="shrink-0 text-plate-haze" />
          <span className="text-body font-semibold text-plate-ink">{w.name}</span>
          <Chip status={w.status} />
          <span className="text-label text-plate-haze">{w.steps.length} {w.steps.length === 1 ? 'step' : 'steps'}</span>
        </button>
      </h4>
      {open && (
        <div id={id} className="pb-3 pl-6">
          <p className="m-0 text-label text-plate-haze">
            {w.camunda ? <>Becomes the Camunda process <span className="font-semibold text-plate-ink">{w.camunda.name || w.camunda.plain || w.camunda.type}</span>.</> : camundaSide(null, w.status, built).text + '.'}{(w.reason !== '' || w.status === 'difference') && ` ${resultSentence(w.status, w.reason, { pegaType: 'workflow', name: w.name, camundaName: w.camunda?.name || undefined, shared, names })}`}
          </p>
          {w.steps.length > 0 && (
            <ul aria-label={`Steps of ${w.name}`} className="m-0 mt-2 list-none p-0">
              <li aria-hidden="true" className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1fr)_11rem] gap-3 pb-1 text-small font-semibold text-plate-haze md:grid"><span>In Pega</span><span>In Camunda</span><span>Result</span></li>
              {w.steps.map((s) => (
                <li key={s.pegaId} className="grid gap-x-3 gap-y-0.5 border-t border-plate-rule py-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_11rem]">
                  <span className="min-w-0 text-body text-plate-ink">{(() => { const n = pegaStepName(s.name, s.pegaType); return <><span className="font-semibold">{n.text}</span>{!n.kindIncluded && s.pegaType !== 'start' && s.pegaType !== 'end' && <span className="text-plate-haze">, {pegaKind(s.pegaType).toLowerCase()}</span>}</>; })()}</span>
                  <span className="min-w-0 text-body"><span className="text-plate-haze md:hidden">Becomes: </span><Camunda el={s.camunda} status={s.status} built={built} /></span>
                  <span><Chip status={s.status} /></span>
                  {(s.reason !== '' || s.status === 'difference' || s.scenario || s.implementationNote) && (
                    <span className="min-w-0 text-label text-plate-haze md:col-span-3">
                      {resultSentence(s.status, s.reason, { pegaType: s.pegaType, camundaPlain: s.camunda?.plain, names })}{s.implementationNote ? ` ${s.implementationNote}` : ''}{s.status !== 'migrated' && s.scenario ? ' ' : ''}{s.scenario && `Checked by scenario ${s.scenario.id}: ${{ passed: 'passed', failed: 'failed', not_run: 'not run yet' }[s.scenario.status] ?? s.scenario.status}.`}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {w.connections.length > 0 && (
            <>
              <p className="m-0 mt-3 text-label font-semibold text-plate-haze">Conditions between steps</p>
              <ul className="m-0 mt-1 list-none p-0">
                {w.connections.map((c) => (
                  <li key={c.pegaId} className="border-t border-plate-rule py-1.5 text-body text-plate-ink">
                    <span className="mr-3">{connectionName(w, c, names)}</span>
                    <Chip status={c.status} />
                    {(c.reason !== '' || c.status === 'difference') && <span className="block text-label text-plate-haze">{resultSentence(c.status, c.reason, { pegaType: 'condition', camundaPlain: c.camunda?.plain, names })}</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </section>
  );
}

function CaseLevel({ c }: { c: CaseLevelDeadline }) {
  return (
    <div data-testid="case-level" className="mt-2 rounded-[12px] border border-plate-rule p-3">
      <p className="m-0 text-body font-semibold text-plate-ink">{c.plain}</p>
      {c.followText !== '' && <p className="m-0 mt-1 text-body text-plate-ink">{c.followText}</p>}
      <p className="m-0 mt-1 text-body text-plate-ink">{c.camunda.text}</p>
      <p className="m-0 mt-1 text-label text-plate-haze">
        {c.confirmed
          ? <><span className="font-semibold text-plate-ink">Confirmed by you</span>{c.confirmed.quote !== '' && <>: “{c.confirmed.quote}” ({c.confirmed.source}).</>}{c.confirmed.differs.length > 0 && ' What you gave differs from the export, so please say which is right.'}</>
          : 'Read from the export. Please confirm that this applies to the whole case.'}
      </p>
    </div>
  );
}

const LEVEL_GROUPS: { level: ServiceLevelEntry['level']; title: string }[] = [
  { level: 'case', title: 'Whole case' }, { level: 'stage', title: 'Stages' }, { level: 'process', title: 'Process' }, { level: 'assignment', title: 'Individual steps' },
];

/** Every level found, grouped. The whole case is shown by CaseLevel when that exists, so it is not shown a second time here. */
function ServiceLevelGroups({ report }: { report: PegaMigrationReport }) {
  const sl = report.operational.serviceLevels;
  const caseShown = (report.operational.caseLevel ?? []).length > 0;
  const levels = (sl?.levels ?? []).filter((l) => !(l.level === 'case' && caseShown));
  const total = levels.length + (caseShown ? report.operational.caseLevel!.length : 0);
  if (levels.length === 0 && !(sl?.precedence && total > 1)) return null;
  return (
    <div data-testid="service-levels" className="mt-2">
      {LEVEL_GROUPS.map(({ level, title }) => {
        const rows = levels.filter((l) => l.level === level);
        if (rows.length === 0) return null;
        return (
          <div key={level} className="mt-2">
            <p className="m-0 text-label font-semibold text-plate-haze">{title}</p>
            <ul aria-label={title} className="m-0 mt-1 list-none p-0">
              {rows.map((l, i) => (
                <li key={`${l.level}-${l.name}-${i}`} className="border-t border-plate-rule py-2 text-body text-plate-ink">
                  <span className="block">{l.plain}</span>
                  {l.camundaPlan !== '' && <span className="block text-label text-plate-haze">In Camunda this becomes: {l.camundaPlan}.</span>}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      {sl?.precedence && total > 1 && <p data-testid="service-level-precedence" className="m-0 mt-2 text-body font-semibold text-plate-ink">{sl.precedence}</p>}
    </div>
  );
}

function Operational({ report }: { report: PegaMigrationReport }) {
  const { items, statement } = report.operational;
  const caseLevel = report.operational.caseLevel ?? [];
  const rules = report.operational.serviceLevelRules ?? [];
  return (
    <section aria-label="Deadlines, urgency, who does the work and timers" className="min-w-0">
      <h3 className="m-0 text-section font-semibold">Deadlines, urgency, who does the work and timers</h3>
      {caseLevel.map((c) => <CaseLevel key={c.ruleName} c={c} />)}
      <ServiceLevelGroups report={report} />
      <p className="m-0 mt-1 text-body text-plate-ink">{statement !== '' ? plainReason(statement, reportNames(report)) :'No step of this Pega project carries this kind of information.'}</p>
      {rules.length > 0 && (
        <div className="mt-2">
          <p className="m-0 text-label font-semibold text-plate-haze">Service-level rules in the Pega export (the times Pega allows for work)</p>
          <ul aria-label="Service-level rules" className="m-0 mt-1 list-none p-0">
            {rules.map((r) => (
              <li key={`${r.source}-${r.name}`} className="border-t border-plate-rule py-2 text-body text-plate-ink">
                <span className="font-semibold">{r.name}</span>{r.source === 'supplied' && <span className="text-plate-haze"> (supplied by a person or document)</span>}
                <span className="block">{r.plain}</span>
                <span className="block text-label text-plate-haze">{r.usage}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {items.length > 0 && (
        <ul aria-label="Deadlines per step" className="m-0 mt-2 list-none p-0">
          {items.map((i) => (
            <li key={i.pegaId} className="border-t border-plate-rule py-2">
              <p className="m-0 flex flex-wrap items-center gap-x-3 text-body"><span className="font-semibold text-plate-ink">{i.step}</span><span className="text-label text-plate-haze">in {i.workflow}</span>{i.sla.status === 'follows_case' ? <span className="text-label font-semibold text-plate-haze">Follows the case deadline</span> : i.sla.status !== 'none_configured' ? <Chip status={i.statusKey} word={i.statusKey === 'difference' ? '' : i.status} /> : <span className="text-label font-semibold text-plate-haze">No deadline on this step in Pega</span>}</p>
              <dl className="m-0 mt-1 grid gap-x-4 gap-y-1 text-body sm:grid-cols-[9rem_minmax(0,1fr)]">
                <dt className="text-small font-semibold text-plate-haze">Deadline in Pega</dt><dd className="m-0 text-plate-ink">{i.sla.text}</dd>
                <dt className="text-small font-semibold text-plate-haze">Who does the work in Pega</dt><dd className="m-0 text-plate-ink">{i.routing.text}</dd>
                <dt className="text-small font-semibold text-plate-haze">Timer in Pega</dt><dd className="m-0 text-plate-ink">{i.timer.text}</dd>
                <dt className="text-small font-semibold text-plate-haze">In Camunda</dt><dd className="m-0 text-plate-ink">{i.camundaCarries}{i.camundaAssignedTo && ` It is for ${i.camundaAssignedTo}.`}</dd>
                {i.supplied.length > 0 && (<><dt className="text-small font-semibold text-plate-haze">You supplied</dt><dd className="m-0 text-plate-ink">{i.supplied.map((s) => `“${s.quote}” (${s.source}, from ${s.provenance === 'person' ? 'you' : `a ${s.provenance}`}, still to be reviewed)`).join('; ')}</dd></>)}
              </dl>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** What the export holds that is not carried over by itself. */
function Catalogue({ report }: { report: PegaMigrationReport }) {
  const groups = report.exportCatalogue?.groups ?? [];
  if (groups.length === 0) return null;
  const title = 'Found in the export, needs a person';
  return (
    <section aria-label={title} className="min-w-0">
      <h3 className="m-0 text-section font-semibold">{title}</h3>
      <p className="m-0 mt-1 text-label text-plate-haze">These are read from the export. Nothing here is carried over by itself; each line says what it becomes in Camunda.</p>
      {groups.length > 0 && (
        <ul aria-label="Found in the export" className="m-0 mt-2 list-none p-0">
          {groups.map((g) => (
            <li key={g.key} data-group={g.key} className="border-t border-plate-rule py-2">
              <p className="m-0 text-body text-plate-ink"><span className="font-semibold">{g.title}</span> <span className="text-plate-haze">{catalogueSentence(g)}</span></p>
              {catalogueNames(g) !== '' && <p className="m-0 text-label text-plate-ink">{catalogueNames(g)}</p>}
              {g.status !== 'unknown' && (g.count > 0 || g.key === 'jobs') && <p className="m-0 text-label text-plate-haze">In Camunda: {g.becomes}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const SC_ICON = { passed: { icon: CircleCheck, cls: 'text-buoy', word: 'Passed' }, failed: { icon: CircleX, cls: 'text-reef', word: 'Failed' }, not_run: { icon: Circle, cls: 'text-plate-haze', word: 'Not run' } } as const;

function Scenario({ s, hideWhy }: { s: ScenarioItem; hideWhy: boolean }) {
  const c = SC_ICON[s.status];
  const Icon = c.icon;
  const path = s.executedCount !== null ? `Followed ${s.executedCount} of ${s.expectedCount} expected steps.` : '';
  return (
    <li className="border-t border-plate-rule py-2">
      <p className="m-0 flex flex-wrap items-center gap-x-3 text-body">
        <span className={`inline-flex items-center gap-1 text-label font-semibold ${c.cls}`}><Icon size={14} aria-hidden="true" />{c.word}</span>
        <span className="min-w-0 text-plate-ink">{s.description}</span>
        {s.seconds !== null && <span className="text-label text-plate-haze">{s.seconds} seconds</span>}
      </p>
      {(path !== '' || (s.why !== '' && !hideWhy)) && <p className="m-0 mt-0.5 text-label text-plate-haze">{path || s.why}</p>}
      {s.problems.map((p) => <p key={p} className="m-0 mt-0.5 text-label text-plate-ink">Problem: {p}</p>)}
      {s.incidents.map((p) => <p key={p} className="m-0 mt-0.5 text-label text-plate-ink">The workflow stopped with an error: {p}</p>)}
    </li>
  );
}

function Performance({ report, label, runButton }: { report: PegaMigrationReport; label: string; runButton: React.ReactNode }) {
  const { scenarios: sc, unitTests: ut, runtime } = report.performance;
  const ranOn = runtime.ranOnVersion ? `Ran on the local ${label} Run ${runtime.ranOnVersion}.` : '';
  const anyMissing = sc.state !== 'ran' || ut.state !== 'ran';
  return (
    <section aria-label={`How it performs on ${label}`} className="min-w-0">
      <h3 className="m-0 text-section font-semibold">How it performs on {label}</h3>
      {sc.state === 'ran' ? (
        <p className="m-0 mt-1 text-body text-plate-ink">{sc.counts.passed} of {sc.counts.total} business scenarios pass.{sc.counts.failed > 0 && ` ${sc.counts.failed} fail.`}{sc.counts.not_run > 0 && ` ${sc.counts.not_run} could not be run.`} {ranOn}</p>
      ) : (
        <p className="m-0 mt-1 text-body text-plate-ink">{sc.reason !== '' ? sc.reason : `The business scenarios have not been run on ${label} yet.`} Nothing is shown here until they have run.</p>
      )}
      <p className="m-0 mt-1 text-body text-plate-ink">
        {ut.state === 'not_run' ? 'The automatic tests have not been run yet.' : `Automatic tests: ${ut.passed} passed${ut.failed > 0 ? `, ${ut.failed} failed` : ''}${ut.skipped > 0 ? `, ${ut.skipped} skipped` : ''} of ${ut.total}.${ut.state === 'stale' ? ' The workflow changed after they ran, so run them again.' : ''}`}
      </p>
      {sc.items.length > 0 && <ul aria-label="Business scenarios" className="m-0 mt-2 list-none p-0">{sc.items.map((s) => <Scenario key={s.id} s={s} hideWhy={s.why === sc.reason} />)}</ul>}
      {anyMissing && <div className="mt-3">{runButton}</div>}
    </section>
  );
}

function Technical({ report }: { report: PegaMigrationReport }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  const t = report.technical;
  return (
    <section>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)} className="inline-flex items-center gap-1.5 rounded-[10px] py-1 text-label font-semibold text-plate-ink hover:underline">
        <Chevron size={15} aria-hidden="true" className="shrink-0" />Technical details
      </button>
      {open && (
        <div id={id} className="mt-3 space-y-4 border-l border-plate-rule pl-4 text-label">
          <p className="m-0 break-words">Made by {t.generator}. Engine {t.engine ?? 'unknown'}, version {t.camundaVersion ?? 'not recorded'}.</p>
          <div><p className="m-0 font-semibold text-plate-haze">Files read (SHA-256)</p>
            <ul className="m-0 mt-1 list-none space-y-1 p-0">{Object.entries(report.inputs).map(([k, v]) => <li key={k} className="break-all">{k}: {v.path ?? 'n/a'} <code className="text-small text-plate-haze">{v.sha256 ?? 'missing'}</code></li>)}</ul></div>
          <p className="m-0 break-all">Processes: {t.processes.join(', ') || 'none'}. Model files: {t.modelFiles.join(', ') || 'none'}.</p>
          <div><p className="m-0 font-semibold text-plate-haze">Each Pega step and its Camunda element</p>
            <ul className="m-0 mt-1 list-none space-y-1 p-0">{report.workflows.flatMap((w) => w.steps.map((s) => <li key={s.pegaId} className="break-all">{s.pegaId} to {s.camunda ? `${s.camunda.id} (${s.camunda.file}${s.camunda.detail ? `, ${s.camunda.detail}` : ''})` : 'no element'}{s.how ? `; built as ${s.how}` : ''}{s.evidence ? `; evidence ${s.evidence}` : ''}</li>))}</ul></div>
          {(() => {
            const originals = report.workflows.flatMap((w) => [{ k: w.pegaId, o: w.reasonOriginal }, ...w.steps.map((s) => ({ k: s.pegaId, o: s.reasonOriginal })), ...w.connections.map((c) => ({ k: c.pegaId, o: c.reasonOriginal }))]).filter((x) => x.o);
            return originals.length > 0 && <div><p className="m-0 font-semibold text-plate-haze">Reasons as the mapping and plan word them</p>
              <ul className="m-0 mt-1 list-none space-y-1 p-0">{originals.map((x) => <li key={x.k} className="break-all">{x.k}: {x.o}</li>)}</ul></div>;
          })()}
          {report.operational.statementOriginal && <p className="m-0">Service-level summary as the export states it: {report.operational.statementOriginal}</p>}
          {t.notes.length > 0 && <p className="m-0">Notes: {t.notes.join(' ')}</p>}
        </div>
      )}
    </section>
  );
}

export function PegaMigrationReportView({ slug, engine, running = false }: { slug: string; engine: EngineChoice; running?: boolean }) {
  const [report, setReport] = useState<PegaMigrationReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [asked, setAsked] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setReport(await api.pegaMigrationReport(slug));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The migration report is not available right now.');
    } finally {
      setLoading(false);
    }
  }, [slug]);

  useEffect(() => { setReport(null); void load(); }, [load]);
  // A run that has just ended may have written new results.
  useEffect(() => { if (!running) { setAsked(false); void load(); } }, [running, load]);

  if (report === null) {
    return <div className="py-2">{error ? <p role="alert" className="m-0 py-4 text-plate-ink">{error}</p> : <Skeleton />}</div>;
  }
  const label = report.title.replace('Migration to ', '');
  async function run() {
    setSending(true);
    setSendError(null);
    try {
      await api.send(slug, runChecksMessage(label), engine);
      setAsked(true);
    } catch (e) {
      setSendError(e instanceof Error ? e.message : 'The request could not be sent. Try again.');
    } finally {
      setSending(false);
    }
  }
  const runButton = (
    <div className="flex flex-col items-start gap-1">
      <button type="button" className={button} disabled={running || sending} onClick={() => void run()}><PlayCircle size={16} aria-hidden="true" />Run the checks</button>
      {asked && <span role="status" className="text-label text-plate-haze">Asked. The results appear here when they are written.</span>}
      {sendError && <span role="alert" className="text-label font-semibold text-plate-ink">{sendError}</span>}
    </div>
  );
  const ready = report.state === 'ready';

  return (
    <div className="min-w-0 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="m-0 font-display text-section font-semibold text-plate-ink">{movedTitle(report)}</h2>
          <p className="m-0 mt-1 max-w-prose text-label text-plate-haze">{movedExplanation(report)}</p>
          <p data-testid="verdict" role="status" className="m-0 mt-1 max-w-prose text-body text-plate-ink">{report.verdict}</p>
        </div>
        <button type="button" className={quietButton} disabled={loading} onClick={() => void load()}><RefreshCw size={14} aria-hidden="true" />Refresh</button>
      </div>
      {error && <p role="alert" className="m-0 text-label font-semibold text-plate-ink">{error}</p>}

      {report.state !== 'no-graph' && <Bar report={report} />}
      {report.state !== 'no-graph' && <Legend />}
      {report.state !== 'no-graph' && report.workflows.length > 0 && <InShort report={report} />}
      {report.state !== 'no-graph' && <Counts report={report} />}

      {report.workflows.length > 0 && (
        <section aria-label="What was migrated" className="min-w-0">
          <h3 className="m-0 text-section font-semibold">What was migrated, step by step</h3>
          <div className="mt-1">{report.workflows.map((w, i) => <Workflow key={w.pegaId} w={w} first={i === 0} built={modelBuilt(report)} shared={report.workflows.length > 1} names={reportNames(report)} />)}</div>
        </section>
      )}

      {report.state !== 'no-graph' && <Operational report={report} />}
      {report.state !== 'no-graph' && <Catalogue report={report} />}
      <Performance report={report} label={label} runButton={runButton} />

      <section aria-label="What we still need from you" className="min-w-0">
        <h3 className="m-0 text-section font-semibold">What we still need from you</h3>
        {report.needs.length === 0 ? <p className="m-0 mt-1 text-body text-plate-ink">Nothing is waiting on you.</p> : (
          <ul className="m-0 mt-2 list-none space-y-2 p-0">
            {report.needs.map((n, i) => <li key={i} className="flex gap-2 text-body"><Circle size={13} aria-hidden="true" className="mt-[5px] shrink-0 text-plate-haze" /><span className="min-w-0 text-plate-ink">{n.text}</span></li>)}
          </ul>
        )}
        {(report.needsTruncated ?? 0) > 0 && <p className="m-0 mt-1 text-label text-plate-haze">And {report.needsTruncated} more.</p>}
      </section>
      {!ready && report.state === 'no-matrix' && <p className="m-0 text-label text-plate-haze">Counts above show what was found in the Pega project; nothing is claimed as migrated until the mapping exists.</p>}
      <Technical report={report} />
    </div>
  );
}
