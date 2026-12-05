import { Check, ChevronDown, ChevronRight, Circle, CircleCheck, CircleX, Minus, Radio, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { EngineChoice, TestRun, TestScenario, TestsReport } from '../../../../shared/types';
import { api } from '../../api/client';
import { fixCheckGroup, fixScenario } from '../../../../shared/fix-prompts';
import type { FixControl } from '../../hooks/useFix';
import { FixButton } from './FixButton';
import type { TestsState } from '../../hooks/useTests';
import { savedMode } from '../../lib/codeTheme';
import { coverageFails, coverageWords } from '../../lib/pegaCoverage';
import { humanizeCheck, joinWords } from '../../lib/plainNames';
import { firstSentence, kindWords, protects, took } from '../../lib/testWords';
import { useStored } from '../../state/store';
import { FileEditor } from './CodeFileViewer';
import { Empty, Skeleton } from './Empty';

/** What "Run the tests" asks the project's own coding agent. Studio never runs a project's commands itself. */
export const RUN_TESTS_MESSAGE = 'Run the tests and update the test results. Report what failed.';

/** Failed first, then not run, then passed. */
const GROUPS: { status: TestScenario['status']; title: string }[] = [
  { status: 'failed', title: 'Needs attention' },
  { status: 'not-run', title: 'Not run yet' },
  { status: 'passed', title: 'Passed' },
];
const SCENARIO_WORD: Record<TestScenario['status'], string> = { passed: 'Passes', failed: 'Failed', 'not-run': 'Not run yet' };
const SCENARIO_ICON = { passed: CircleCheck, failed: CircleX, 'not-run': Circle } as const;
const SCENARIO_TONE: Record<TestScenario['status'], string> = { passed: 'text-buoy', failed: 'text-reef', 'not-run': 'text-plate-haze' };
/** A description longer than this is also written out in full inside the details, since two lines may cut it. */
const LONG_LINE = 140;
/** How many covered steps a scenario names before the rest are counted. */
const MAX_STEPS = 6;

const button = 'inline-flex h-[34px] items-center rounded-full border border-plate-ink px-4 text-label font-semibold text-plate-ink transition-colors hover:bg-plate-rule disabled:cursor-not-allowed disabled:border-plate-rule disabled:text-plate-haze disabled:hover:bg-transparent';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const upperFirst = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** One group of checks as a person names them: suites that read the same are added together. */
interface Check { name: string; passed: number; failed: number; skipped: number }

function groupChecks(suites: TestsReport['suites']): Check[] {
  const groups = new Map<string, Check>();
  for (const s of suites) {
    const name = humanizeCheck(s.name) || 'Other checks';
    const g = groups.get(name) ?? { name, passed: 0, failed: 0, skipped: 0 };
    g.passed += s.passed;
    g.failed += s.failed;
    g.skipped += s.skipped;
    groups.set(name, g);
  }
  return [...groups.values()].sort((a, b) => Number(b.failed > 0) - Number(a.failed > 0));
}

/** "30 checks pass", "2 of 32 checks need attention". */
function checkWords(c: Check): string {
  const skipped = c.skipped > 0 ? `, ${c.skipped} skipped` : '';
  if (c.failed > 0) {
    const total = c.passed + c.failed + c.skipped;
    return `${c.failed} of ${total} ${total === 1 ? 'check needs' : 'checks need'} attention`;
  }
  return `${plural(c.passed, 'check')} ${c.passed === 1 ? 'passes' : 'pass'}${skipped}`;
}

const failedScenarios = (report: TestsReport) => report.scenarios.filter((s) => s.status === 'failed');

type Tone = 'good' | 'bad' | 'quiet';

const countOf = (suites: TestsReport['suites']) =>
  suites.reduce((t, s) => ({ passed: t.passed + s.passed, failed: t.failed + s.failed, skipped: t.skipped + s.skipped }), { passed: 0, failed: 0, skipped: 0 });

/** The business scenarios' part of the headline. Null when the project declares none. */
function scenarioPart(report: TestsReport): { tone: Tone; text: string } | null {
  const n = report.scenarios.length;
  if (n === 0) return null;
  const ran = report.scenarios.filter((s) => s.status !== 'not-run').length;
  if (ran === 0) return { tone: 'quiet', text: n === 1 ? 'The business scenario has not run yet.' : 'The business scenarios have not run yet.' };
  const failed = failedScenarios(report).length;
  if (failed > 0) return { tone: 'bad', text: n === 1 ? 'The business scenario needs attention.' : `${failed} of ${n} business scenarios need attention.` };
  const done = report.scenarios.filter((s) => s.status === 'passed').length;
  if (done === n) return { tone: 'good', text: n === 1 ? 'The business scenario passes.' : `All ${n} business scenarios pass.` };
  return { tone: 'quiet', text: `${done} of ${plural(n, 'business scenario')} pass; ${n - done} not checked yet.` };
}

/** The unit checks' part of the headline; null when none ran. */
function checksPart(suites: TestsReport['suites']): { tone: Tone; text: string } | null {
  const { passed, failed, skipped } = countOf(suites);
  const total = passed + failed + skipped;
  if (total === 0) return null;
  if (failed > 0) return { tone: 'bad', text: `${failed} of ${plural(total, 'automatic check')} need attention.` };
  const cleared = skipped > 0
    ? `${plural(passed, 'automatic check')} ${passed === 1 ? 'passes' : 'pass'}; ${skipped} ${skipped === 1 ? 'was' : 'were'} skipped.`
    : total === 1 ? 'The automatic check passes.' : `All ${total} automatic checks pass.`;
  return { tone: 'good', text: cleared };
}

/**
 * The one sentence the page opens with: the business scenarios first, then a failing process run, then the other checks.
 * Failures are counted before anything else, and passing checks never stand in for scenarios that have not run.
 */
function verdict(report: TestsReport): { tone: Tone; text: string } {
  const processRun = countOf(report.suites.filter((s) => s.process));
  const processTotal = processRun.passed + processRun.failed + processRun.skipped;
  const parts = [
    scenarioPart(report),
    processRun.failed > 0 ? { tone: 'bad' as const, text: `${processRun.failed} of ${plural(processTotal, 'process check')} need attention.` } : null,
    checksPart(report.suites.filter((s) => !s.process)),
    report.pegaCoverage === undefined ? null : { tone: coverageFails(report.pegaCoverage) ? 'bad' as const : report.pegaCoverage.counts.unsupported > 0 ? 'quiet' as const : 'good' as const, text: `${coverageWords(report.pegaCoverage)}.` },
  ].filter((p): p is { tone: Tone; text: string } => p !== null);
  if (parts.length === 0) return { tone: 'quiet', text: 'The checks have not run yet.' };
  const tone: Tone = parts.some((p) => p.tone === 'bad') ? 'bad' : parts.some((p) => p.tone === 'quiet') ? 'quiet' : 'good';
  return { tone, text: parts.map((p) => p.text).join(' ') };
}

/** Names what failed, in words: the checks and the scenarios. Null when nothing failed. */
function failureNotice(report: TestsReport): string | null {
  const items = [
    ...groupChecks(report.suites).filter((g) => g.failed > 0).map((g) => `${g.name} has ${plural(g.failed, 'failing check')}`),
    ...failedScenarios(report).map((s) => `the scenario "${s.name}" failed`),
    ...(report.pegaCoverage !== undefined && coverageFails(report.pegaCoverage) ? [`the Pega migration check found ${plural(Math.max(report.pegaCoverage.counts.failing, report.pegaCoverage.failing.length, report.pegaCoverage.errors.length), 'problem')}`] : []),
  ];
  if (items.length === 0) return report.summary.failed > 0 ? 'Some checks are failing. Ask the agent to explain or fix them.' : null;
  return `${upperFirst(joinWords(items))}. Ask the agent to explain or fix ${items.length === 1 ? 'it' : 'them'}.`;
}

/** "Checked today at 9:30 AM", with the date when the results are not from today. */
function checkedText(iso: string | null): string {
  if (iso === null) return 'Not checked yet';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return 'Checked recently';
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return at.toDateString() === new Date().toDateString() ? `Checked today at ${time}` : `Checked on ${at.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${time}`;
}

/** Says, politely and only for a real change, what the verdict became. Nothing is said for what was there when the tab opened. */
function useAnnouncement(report: TestsReport | null): string {
  const [text, setText] = useState('');
  const previous = useRef<string | null>(null);
  useEffect(() => {
    if (report === null) return;
    const key = JSON.stringify([report.summary, report.scenarios.map((s) => s.status)]);
    if (previous.current !== null && previous.current !== key) {
      const { passed, failed, skipped } = report.summary;
      setText(passed + failed + skipped === 0 && report.scenarios.length === 0 ? 'Checks updated: no results' : `Checks updated: ${verdict(report).text}`);
    }
    previous.current = key;
  }, [report]);
  return text;
}

const VERDICT_ICON = { good: CircleCheck, bad: CircleX, quiet: Circle } as const;
const VERDICT_TONE: Record<Tone, string> = { good: 'text-buoy', bad: 'text-reef', quiet: 'text-plate-haze' };

/** What a person opened, kept for one project in memory while Studio stays open. `sig` ties it to the results it was opened on. */
interface OpenRecord { sig: string; open: Record<string, boolean> }
const NOTHING_OPEN: OpenRecord = { sig: '', open: {} };

/** Changes whenever a new run changes what the page says, so what was opened for older results is forgotten. */
const signature = (report: TestsReport) =>
  JSON.stringify([report.updatedAt, report.scenarios.map((s) => [s.id, s.status]), report.suites.map((s) => [s.name, s.passed, s.failed, s.skipped])]);

interface OpenState {
  isOpen: (key: string, fallback: boolean) => boolean;
  set: (keys: string[], value: boolean) => void;
}

function useOpenState(slug: string, report: TestsReport | null): OpenState {
  const [stored, setStored] = useStored<OpenRecord>(`tests/${slug}/open`, NOTHING_OPEN);
  const sig = report === null ? '' : signature(report);
  const current = stored.sig === sig ? stored.open : NOTHING_OPEN.open;
  return {
    isOpen: (key, fallback) => current[key] ?? fallback,
    set: (keys, value) => setStored((was) => ({ sig, open: { ...(was.sig === sig ? was.open : {}), ...Object.fromEntries(keys.map((k) => [k, value])) } })),
  };
}

const sectionTitle = 'm-0 text-section font-semibold';
const rowSummary = 'flex cursor-pointer list-none flex-wrap items-start gap-x-3 gap-y-1 rounded-[10px] py-2.5 text-body [&::-webkit-details-marker]:hidden';
const subHeading = 'block text-small font-semibold text-plate-haze';

/** The "Show details" / "Hide details" end of a summary row: a chevron that turns, and the words. */
function Affordance({ open }: { open: boolean }) {
  return (
    <span className="order-2 ml-auto inline-flex shrink-0 items-center gap-1 text-label font-semibold text-plate-haze @xl:order-3 @xl:ml-0">
      {open ? 'Hide details' : 'Show details'}
      <ChevronRight size={14} aria-hidden="true" className={`shrink-0 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} />
    </span>
  );
}

/** A native disclosure whose open state is kept outside it, so a whole list can be opened at once. */
function Row({ open, onToggle, summary, children }: { open: boolean; onToggle: (open: boolean) => void; summary: ReactNode; children: ReactNode }) {
  return (
    <details open={open} onToggle={(e) => { if (e.currentTarget.open !== open) onToggle(e.currentTarget.open); }}>
      <summary className={rowSummary}>
        {summary}
        <Affordance open={open} />
      </summary>
      <div className="space-y-3 pb-3 pl-6 text-body">{children}</div>
    </details>
  );
}

function ScenarioRow({ s, open, onToggle, fix }: { s: TestScenario; open: boolean; onToggle: (open: boolean) => void; fix?: FixControl }) {
  const Icon = SCENARIO_ICON[s.status];
  const steps = s.steps ?? [];
  const covered = steps.length > MAX_STEPS ? `${steps.slice(0, MAX_STEPS).join(', ')} and ${steps.length - MAX_STEPS} more` : steps.join(', ');
  const kind = kindWords(s.kind);
  const requirements = (s.requirementIds ?? []).map((id) => ({ id, ...(s.requirements?.find((r) => r.id === id)) }));
  const proves = s.assertions ?? [];
  const full = s.description ?? s.name;
  const line = s.description === undefined ? s.name : firstSentence(s.description);
  const more = line !== full || full.length > LONG_LINE ? full : null;
  const empty = more === null && s.purpose === undefined && requirements.length === 0 && proves.length === 0 && steps.length === 0 && s.durationMs === undefined;
  return (
    <li className="border-b border-plate-rule">
      <Row
        open={open} onToggle={onToggle}
        summary={(
          <>
            <span className={`order-1 inline-flex w-28 shrink-0 items-center gap-1.5 pt-px text-label font-semibold ${SCENARIO_TONE[s.status]}`}>
              <Icon size={15} aria-hidden="true" className="shrink-0" />
              {SCENARIO_WORD[s.status]}
            </span>
            <span className="order-3 min-w-0 basis-full @xl:order-2 @xl:basis-0 @xl:flex-1">
              <span className="line-clamp-2 text-plate-ink">{line}</span>
              {kind !== null && <span className="block text-small text-plate-haze">{kind}</span>}
              {s.failure !== undefined && <span className="line-clamp-2 text-label font-semibold text-reef">{s.failure}</span>}
            </span>
          </>
        )}
      >
        {more !== null && <p className="text-plate-ink">{more}</p>}
        {(s.purpose !== undefined || requirements.length > 0) && (
          <div>
            <span className={subHeading}>Why this test exists</span>
            {s.purpose !== undefined && <span className="block text-plate-ink">{s.purpose}</span>}
            {requirements.length > 0 && (
              <ul className="m-0 mt-0.5 list-none space-y-1 p-0 text-label text-plate-ink">
                {requirements.map((r) => <RequirementLine key={r.id} id={r.id} name={r.name} text={r.text} />)}
              </ul>
            )}
          </div>
        )}
        {proves.length > 0 && (
          <div>
            <span className={subHeading}>{s.status === 'passed' ? 'What it proves' : 'What it should prove'}</span>
            <ul className="m-0 mt-0.5 list-none space-y-0.5 p-0 text-label text-plate-ink">
              {proves.map((a) => (
                <li key={a} className="flex gap-1.5">
                  {s.status === 'passed'
                    ? <Check size={13} aria-hidden="true" className="mt-[3px] shrink-0 text-buoy" />
                    : <Minus size={13} aria-hidden="true" className="mt-[3px] shrink-0 text-plate-haze" />}
                  <span className="min-w-0">{a}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {steps.length > 0 && <span className="block text-label text-plate-haze">Covers: {covered}</span>}
        {s.durationMs !== undefined && <span className="block text-small text-plate-haze">{took(s.durationMs)}</span>}
        {empty && <p className="text-label text-plate-haze">Nothing more was recorded for this scenario.</p>}
      </Row>
      {fix && s.status === 'failed' && <div className="pb-2 pl-1"><FixButton control={fix} id={`s:${s.id}`} message={fixScenario(s)} stillFailing={s.failure} /></div>}
    </li>
  );
}

function Scenarios({ scenarios, state, fix }: { scenarios: TestScenario[]; state: OpenState; fix?: FixControl }) {
  const headingId = useId();
  if (scenarios.length === 0) return null;
  // The default is failing scenarios open, the rest closed; a person's choice wins.
  const opened = (s: TestScenario) => state.isOpen(`s:${s.id}`, s.status === 'failed');
  const allOpen = scenarios.every(opened);
  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 id={headingId} className={sectionTitle}>What the business scenarios prove</h3>
        <button
          type="button" onClick={() => state.set(scenarios.map((s) => `s:${s.id}`), !allOpen)}
          className="rounded-[10px] py-1 text-label font-semibold text-plate-ink hover:underline"
        >
          {allOpen ? 'Hide all details' : 'Show all details'}
        </button>
      </div>
      {GROUPS.map(({ status, title }) => {
        const group = scenarios.filter((s) => s.status === status);
        if (group.length === 0) return null;
        return (
          <div key={status} className="mt-3">
            <h4 className="m-0 text-label font-semibold text-plate-haze">{title} ({group.length})</h4>
            <ul aria-label={title} className="m-0 mt-1 grid list-none items-start gap-x-10 p-0 @3xl:grid-cols-2">
              {group.map((s) => <ScenarioRow key={s.id} s={s} open={opened(s)} onToggle={(o) => state.set([`s:${s.id}`], o)} fix={fix} />)}
            </ul>
          </div>
        );
      })}
    </section>
  );
}

/** One business requirement: its id and name on one line, the BRD's full rule behind "Read the requirement"; a plain note when the id is not in the requirements. */
function RequirementLine({ id, name, text }: { id: string; name?: string; text?: string }) {
  if (name === undefined || text === undefined) return <li>Requirement {id}: not found in the requirements.</li>;
  const title = name.replace(/[.\s]+$/, '');
  if (text === name || title === '') return <li>Requirement {id}: {text}</li>;
  return (
    <li>
      <span>Requirement {id} ({title})</span>
      <div>
        <details>
          <summary className="inline-block cursor-pointer text-small font-semibold text-plate-course hover:underline">Read the requirement</summary>
          <p className="m-0 mt-0.5 text-plate-ink">{text}</p>
        </details>
      </div>
    </li>
  );
}

/** A list of check groups: icon, name, the count in words, and optionally one line saying what it protects. */
function CheckRows({ label, groups, explain, fix, filesOf }: { label: string; groups: Check[]; explain: (g: Check) => string; fix?: FixControl; filesOf?: (name: string) => string[] }) {
  return (
    <ul aria-label={label} className="m-0 mt-2 list-none p-0">
      {groups.map((g) => {
        const Icon = g.failed > 0 ? CircleX : CircleCheck;
        return (
          <li key={g.name} className="border-b border-plate-rule py-1.5 text-body">
            <span className="flex items-baseline gap-3">
              <Icon size={15} aria-hidden="true" className={`shrink-0 self-center ${g.failed > 0 ? 'text-reef' : 'text-buoy'}`} />
              <span className="min-w-0 font-semibold text-plate-ink">{g.name}</span>
              <span className={`text-label ${g.failed > 0 ? 'font-semibold text-reef' : 'text-plate-haze'}`}>{checkWords(g)}</span>
            </span>
            <span className="mt-0.5 block pl-[27px] text-label text-plate-haze">{explain(g)}</span>
            {fix && g.failed > 0 && <span className="mt-1 block pl-[27px]"><FixButton control={fix} id={`c:${g.name}`} message={fixCheckGroup({ ...g, files: filesOf?.(g.name) })} /></span>}
          </li>
        );
      })}
    </ul>
  );
}

/** The unit groups as summary rows (name, count in words, what it protects), the counts inside a closed disclosure unless the group fails. */
function DisclosedCheckRows({ label, groups, state, fix, filesOf }: { label: string; groups: Check[]; state: OpenState; fix?: FixControl; filesOf?: (name: string) => string[] }) {
  return (
    <ul aria-label={label} className="m-0 mt-2 list-none p-0">
      {groups.map((g) => {
        const Icon = g.failed > 0 ? CircleX : CircleCheck;
        const key = `c:${g.name}`;
        return (
          <li key={g.name} className="border-b border-plate-rule">
            <Row
              open={state.isOpen(key, g.failed > 0)} onToggle={(o) => state.set([key], o)}
              summary={(
                <>
                  <span className="order-1 flex min-w-0 flex-1 items-baseline gap-3 @xl:flex-none">
                    <Icon size={15} aria-hidden="true" className={`shrink-0 self-center ${g.failed > 0 ? 'text-reef' : 'text-buoy'}`} />
                    <span className="min-w-0 font-semibold text-plate-ink">{g.name}</span>
                  </span>
                  <span className={`order-3 basis-full text-label @xl:order-2 @xl:basis-auto @xl:flex-1 ${g.failed > 0 ? 'font-semibold text-reef' : 'text-plate-haze'}`}>{checkWords(g)}</span>
                  <span className="order-4 basis-full pl-[27px] text-label text-plate-haze">{protects(g.name)}</span>
                </>
              )}
            >
              <ul className="m-0 list-none space-y-0.5 p-0 text-label text-plate-ink">
                {g.passed > 0 && <li>{plural(g.passed, 'check')} {g.passed === 1 ? 'passes' : 'pass'}</li>}
                {g.failed > 0 && <li className="font-semibold text-reef">{plural(g.failed, 'check')} {g.failed === 1 ? 'needs' : 'need'} attention</li>}
                {g.skipped > 0 && <li>{plural(g.skipped, 'check')} {g.skipped === 1 ? 'was' : 'were'} skipped</li>}
              </ul>
            </Row>
            {fix && g.failed > 0 && <div className="pb-2 pl-[27px]"><FixButton control={fix} id={`c:${g.name}`} message={fixCheckGroup({ ...g, files: filesOf?.(g.name) })} /></div>}
          </li>
        );
      })}
    </ul>
  );
}

/** "Camunda Process Test 8.8", or just the layer when no library is named. */
const libraryName = (r: TestRun) => [r.framework, r.version].filter((v) => v !== undefined).join(' ');

/** "12 passed, 1 failed, 2 skipped": only the counts that are not zero, or "no results" when all are. */
function runCounts(r: TestRun): string {
  const parts = [r.passed > 0 && `${r.passed} passed`, r.failed > 0 && `${r.failed} failed`, r.skipped > 0 && `${r.skipped} skipped`].filter((p): p is string => p !== false);
  return parts.length > 0 ? parts.join(', ') : 'no results recorded';
}

/** Which kinds of test ran and with what, as the run's own record names them. A layer that did not run says why. */
function TestsThatRan({ runs }: { runs: TestRun[] }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <h3 id={headingId} className={sectionTitle}>Tests that ran</h3>
      <ul aria-label="Tests that ran" className="m-0 mt-2 list-none p-0">
        {runs.map((r, i) => {
          const skipped = r.notRun !== undefined;
          const Icon = skipped ? Circle : r.failed > 0 ? CircleX : CircleCheck;
          const library = libraryName(r);
          return (
            <li key={`${r.layer}-${i}`} className="border-b border-plate-rule py-1.5 text-body">
              <span className="flex items-baseline gap-3">
                <Icon size={15} aria-hidden="true" className={`shrink-0 self-center ${skipped ? 'text-plate-haze' : r.failed > 0 ? 'text-reef' : 'text-buoy'}`} />
                <span className="min-w-0 font-semibold text-plate-ink">{r.layer}</span>
                {library !== '' && <span className="text-label text-plate-ink">run with {library}</span>}
                <span className={`text-label ${r.failed > 0 ? 'font-semibold text-reef' : 'text-plate-haze'}`}>{skipped ? 'Not run' : runCounts(r)}</span>
              </span>
              {skipped && <span className="mt-0.5 block pl-[27px] text-label text-plate-haze">Why: {r.notRun}</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The suites that ran the real process end to end, kept apart from the unit checks. */
function ProcessRuns({ suites, fix, filesOf }: { suites: TestsReport['suites']; fix?: FixControl; filesOf?: (name: string) => string[] }) {
  const headingId = useId();
  const groups = groupChecks(suites.filter((s) => s.process));
  if (groups.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <h3 id={headingId} className="m-0 text-section font-semibold">What ran through the real process</h3>
      <CheckRows label="Process checks" groups={groups} explain={() => 'What this protects: the process behaves as designed when it runs from start to finish.'} fix={fix} filesOf={filesOf} />
    </section>
  );
}

/** How completely the Pega application was carried over: migrated against not supported (with each reason), and what fails the check. */
function PegaCoverageSection({ coverage }: { coverage: NonNullable<TestsReport['pegaCoverage']> }) {
  const headingId = useId();
  const fails = coverageFails(coverage);
  const { counts } = coverage;
  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <h3 id={headingId} className="m-0 text-section font-semibold">Pega migration coverage</h3>
      <p className={`m-0 mt-1 text-body ${fails ? 'font-semibold text-reef' : ''}`}>{coverageWords(coverage)}.</p>
      <p className="m-0 mt-0.5 text-label text-plate-haze">
        {plural(counts.workflows, 'workflow')}, {plural(counts.steps, 'step')}, {plural(counts.edges, 'connection')} in the Pega graph. {counts.mapped} migrated as they are, {counts.deviation} with a stated difference, {counts.unsupported} not supported.
        {counts.withoutTest > 0 ? ` ${plural(counts.withoutTest, 'migrated item')} no passing test proves yet.` : ''}
      </p>
      {fails && (
        <ul aria-label="Problems found" className="m-0 mt-2 list-none p-0 text-label text-reef">
          {coverage.errors.map((e) => <li key={e} className="break-words py-0.5">{e}</li>)}
          {coverage.errors.length === 0 && coverage.failing.map((id) => <li key={id} className="break-all py-0.5">{id}: its test failed or does not prove it</li>)}
        </ul>
      )}
      {coverage.unsupported.length > 0 && (
        <div className="mt-3">
          <h4 className="m-0 text-label font-semibold text-plate-haze">Not supported ({coverage.unsupported.length}): needs a decision, nothing is dropped</h4>
          <ul aria-label="Not supported" className="m-0 mt-1 list-none p-0">
            {coverage.unsupported.map((u) => (
              <li key={u.pegaId} className="border-b border-plate-rule py-1.5">
                <span className="block break-all text-label text-plate-ink">{u.pegaId}</span>
                <span className="block break-words text-small text-plate-haze">{u.reason || 'No reason was recorded.'}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function OtherChecks({ suites, state, fix, filesOf }: { suites: TestsReport['suites']; state: OpenState; fix?: FixControl; filesOf?: (name: string) => string[] }) {
  const headingId = useId();
  const groups = groupChecks(suites.filter((s) => !s.process));
  if (groups.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <h3 id={headingId} className="m-0 text-section font-semibold">What else was checked</h3>
      <DisclosedCheckRows label="Other checks" groups={groups} state={state} fix={fix} filesOf={filesOf} />
    </section>
  );
}

function Suites({ suites }: { suites: TestsReport['suites'] }) {
  const headingId = useId();
  if (suites.length === 0) return null;
  const cell = 'py-1.5 pl-3 text-right tabular-nums';
  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <h4 id={headingId} className="m-0 text-label font-semibold text-plate-haze">{plural(suites.length, 'suite')}</h4>
      <table aria-label="Test suites" className="mt-2 w-full border-collapse text-body">
        <thead>
          <tr className="border-b border-plate-rule text-label text-plate-haze">
            <th scope="col" className="py-1.5 pr-3 text-left font-semibold">Suite</th>
            <th scope="col" className={`${cell} font-semibold`}>Passed</th>
            <th scope="col" className={`${cell} font-semibold`}>Failed</th>
            <th scope="col" className={`${cell} font-semibold`}>Skipped</th>
          </tr>
        </thead>
        <tbody>
          {suites.map((s, i) => (
            <tr key={`${s.name}-${i}`} className="border-b border-plate-rule">
              <th scope="row" className="min-w-0 break-words py-1.5 pr-3 text-left font-normal">{s.name}</th>
              <td className={cell}>{s.passed}</td>
              <td className={`${cell} ${s.failed > 0 ? 'font-semibold text-reef' : ''}`}>{s.failed}</td>
              <td className={cell}>{s.skipped}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function TestFiles({ slug, files }: { slug: string; files: TestsReport['files'] }) {
  const [open, setOpen] = useState<string | null>(null);
  const headingId = useId();
  if (files.length === 0) return null;
  return (
    <section aria-labelledby={headingId}>
      <h4 id={headingId} className="m-0 text-label font-semibold text-plate-haze">{plural(files.length, 'test file')}</h4>
      <div className="mt-2 space-y-4">
        <ul aria-label="Test files" className="m-0 max-h-60 list-none overflow-y-auto p-0">
          {files.map((f) => (
            <li key={f.path} className="border-b border-plate-rule">
              <button
                type="button" aria-pressed={open === f.path} onClick={() => setOpen(f.path)} title={f.path}
                className={`block w-full px-2 py-1.5 text-left transition-colors hover:bg-plate-rule ${open === f.path ? 'bg-plate-rule' : ''}`}
              >
                <span className="block break-all text-label text-plate-ink">{f.path}</span>
                <span className="block break-all text-small text-plate-haze">{f.suite}</span>
              </button>
            </li>
          ))}
        </ul>
        {open !== null && (
          <div data-mode={savedMode()} className="code-theme flex h-[26rem] min-w-0 flex-col border border-code-border">
            <div className="flex items-center justify-between border-b border-code-border bg-code-bar px-3 py-1">
              <p className="m-0 text-label font-semibold">Reading a test file</p>
              <button type="button" aria-label="Close file" onClick={() => setOpen(null)} className="code-ease grid size-6 place-items-center rounded-[6px] text-code-muted hover:bg-code-hover hover:text-code-fg">
                <X size={13} aria-hidden="true" />
              </button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col bg-code-bg">
              <FileEditor key={open} slug={slug} path={open} />
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/** Everything a developer would look for: the exact suite names, the test files and where the results were read from. Closed until asked for. */
function TechnicalDetails({ slug, report }: { slug: string; report: TestsReport }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  const commands = (report.runs ?? []).filter((r) => r.command !== undefined);
  if (report.suites.length === 0 && report.files.length === 0 && report.sources.length === 0 && commands.length === 0) return null;
  return (
    <section>
      <button
        type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1.5 rounded-[10px] py-1 text-label font-semibold text-plate-ink hover:underline"
      >
        <Chevron size={15} aria-hidden="true" className="shrink-0" />
        Technical details
      </button>
      {open && (
        <div id={panelId} className="mt-3 space-y-5 border-l border-plate-rule pl-4">
          {commands.length > 0 && (
            <section>
              <h4 className="m-0 text-label font-semibold text-plate-haze">Commands that were run</h4>
              <ul className="m-0 mt-1 list-none p-0 text-label">
                {commands.map((r, i) => <li key={`${r.layer}-${i}`} className="break-all">{r.layer}: <code>{r.command}</code></li>)}
              </ul>
            </section>
          )}
          <Suites suites={report.suites} />
          <TestFiles slug={slug} files={report.files} />
          {report.sources.length > 0 && (
            <section>
              <h4 className="m-0 text-label font-semibold text-plate-haze">Where the results were read from</h4>
              <ul className="m-0 mt-1 list-none p-0 text-label">
                {report.sources.map((source) => <li key={source} className="break-all">{source}</li>)}
              </ul>
            </section>
          )}
        </div>
      )}
    </section>
  );
}

interface Props {
  slug: string;
  state: TestsState;
  /** The project's engine, so the request goes to the same pipeline; `auto` before it has one. */
  engine: EngineChoice;
  /** True while the project's agent is working. */
  running: boolean;
  /** The Fix this buttons; none are shown without it. */
  fix?: FixControl;
}

/**
 * The project's test results on the plate, in words: one verdict, what the business scenarios prove, what else was
 * checked, and the exact names behind a closed "Technical details". Kept live while a run is going.
 * Studio only reads what the tests wrote; the button asks the project's agent to run them.
 */
export function TestsView({ slug, state, engine, running, fix }: Props) {
  const { report, error } = state;
  const announcement = useAnnouncement(report);
  const openState = useOpenState(slug, report);
  const [asked, setAsked] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const helpId = useId();
  const live = running || report?.running === true;

  useEffect(() => {
    if (live) setAsked(false);
  }, [live]);

  async function run() {
    setSending(true);
    setSendError(null);
    try {
      await api.send(slug, RUN_TESTS_MESSAGE, engine);
      setAsked(true);
    } catch (e) {
      setSendError(e instanceof Error ? e.message : 'The request could not be sent. Try again.');
    } finally {
      setSending(false);
    }
  }

  const announcer = <p data-testid="tests-announcer" role="status" aria-live="polite" className="sr-only">{announcement}</p>;
  if (report === null) {
    return (
      <div className="py-2">
        {announcer}
        {error ? <p role="alert" className="m-0 py-4 text-plate-ink">{error}</p> : <Skeleton />}
      </div>
    );
  }

  // The test files that belong to a group of checks, named the way the group is.
  const filesOf = (name: string) => report.files.filter((f) => (humanizeCheck(f.suite) || 'Other checks') === name).map((f) => f.path);
  const notice = failureNotice(report);
  const { tone, text } = verdict(report);
  const VerdictIcon = VERDICT_ICON[tone];
  const empty = report.pegaCoverage === undefined && report.updatedAt === null && report.suites.length === 0 && report.scenarios.length === 0 && report.files.length === 0 && (report.runs?.length ?? 0) === 0;
  const runButton = (
    <div className="flex flex-col items-end gap-1">
      <button type="button" className={button} disabled={live || sending} aria-describedby={live ? helpId : undefined} onClick={() => void run()}>
        Run the tests
      </button>
      {live && <span id={helpId} className="sr-only">A run is already going. Results appear here as they are written.</span>}
    </div>
  );

  return (
    <div className="space-y-6 py-2 text-plate-ink">
      {empty ? (
        <div className="flex flex-wrap items-start justify-between gap-4">
          <Empty title="The checks have not run yet.">Ask the agent to run them with the button, or they run when the build is checked. What they prove appears here.</Empty>
          {runButton}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
            <div className="min-w-0">
              <p className="m-0 flex items-center gap-2 text-section font-semibold">
                <VerdictIcon size={20} aria-hidden="true" className={`shrink-0 ${VERDICT_TONE[tone]}`} />
                <span>{text}</span>
              </p>
              <p className="m-0 mt-0.5 pl-7 text-label text-plate-haze">{checkedText(report.updatedAt)}</p>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {live && (
                <span className="inline-flex items-center gap-1.5 text-label font-semibold text-plate-course">
                  <Radio size={15} aria-hidden="true" />
                  Live
                </span>
              )}
              {runButton}
            </div>
          </div>
          {notice !== null && <p role="alert" className="m-0 text-label font-semibold text-reef">{notice}</p>}
          {report.runs !== undefined && report.runs.length > 0 && <TestsThatRan runs={report.runs} />}
          <Scenarios scenarios={report.scenarios} state={openState} fix={fix} />
          {report.pegaCoverage !== undefined && <PegaCoverageSection coverage={report.pegaCoverage} />}
          <div className="grid gap-x-10 gap-y-6 @3xl:grid-cols-2 @3xl:items-start">
            <ProcessRuns suites={report.suites} fix={fix} filesOf={filesOf} />
            <OtherChecks suites={report.suites} state={openState} fix={fix} filesOf={filesOf} />
          </div>
          <TechnicalDetails slug={slug} report={report} />
        </>
      )}
      {asked && <p className="m-0 text-label text-plate-haze">Asked the agent to run the tests. Results appear here as they are written.</p>}
      {sendError && <p role="alert" className="m-0 text-label text-plate-ink">{sendError}</p>}
      {error && <p className="m-0 text-label text-plate-haze">The latest results could not be read. These are the last ones that were.</p>}
      {report.problems > 0 && <p className="m-0 text-label text-plate-haze">{plural(report.problems, 'result file')} could not be read and {report.problems === 1 ? 'was' : 'were'} left out.</p>}
      {announcer}
    </div>
  );
}
