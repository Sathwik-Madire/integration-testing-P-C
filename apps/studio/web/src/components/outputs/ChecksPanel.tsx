import { ChevronDown, ChevronRight, Circle, CircleAlert, CircleCheck, CircleX, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { CheckGroup, CheckOutcome, CheckProblem, ChecksReport, ChecksSeverity } from '../../../../shared/types';
import { useCopy } from '../../hooks/useCopy';
import { checkRowsInOrder, fixPrompt, groupCount, phaseText, plainList, resultText, SEVERITY_WORD, verdictOf, type VerdictTone } from '../../lib/checkWords';
import { checkedText } from '../../lib/format';
import { plainText } from '../../lib/plainNames';
import { composerKey } from '../../state/pages';
import type { QueryState } from '../../state/query';
import { useStored } from '../../state/store';
import { Skeleton } from './Empty';

/** Problems shown per group before "Show all". */
export const GROUP_LIMIT = 5;

const button = 'inline-flex h-11 items-center rounded-full border border-plate-ink px-4 text-label font-semibold text-plate-ink transition-colors hover:bg-plate-rule sm:h-[34px]';
const TONE_ICON = { good: CircleCheck, bad: CircleX, quiet: Circle } as const;
const TONE_CLASS: Record<VerdictTone, string> = { good: 'text-buoy', bad: 'text-reef', quiet: 'text-plate-haze' };
const SEVERITY_ICON = { serious: CircleX, fix: TriangleAlert, look: Circle } as const;
const SEVERITY_CLASS: Record<ChecksSeverity, string> = { serious: 'text-reef', fix: 'text-plate-ink', look: 'text-plate-haze' };
const OUTCOME_ICON: Record<CheckOutcome, typeof Circle> = { passed: CircleCheck, problems: CircleX, 'could-not-run': CircleAlert };
const OUTCOME_CLASS: Record<CheckOutcome, string> = { passed: 'text-buoy', problems: 'text-reef', 'could-not-run': 'text-plate-haze' };

const NONE: string[] = [];

/** The exact names behind one problem: closed until asked for, and not rendered at all while closed. */
function TechnicalDetails({ problem }: { problem: CheckProblem }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  const d = problem.details;
  const rows: [string, string][] = [['Check', d.check], ['Rule', d.rule], ['File', d.file], ['Element', d.element], ['Level', d.level], ['Original message', d.message], ['Detail', d.detail]];
  return (
    <div className="mt-2">
      <button
        type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center gap-1.5 rounded-[10px] py-1 text-label font-semibold text-plate-ink hover:underline"
      >
        <Chevron size={15} aria-hidden="true" className="shrink-0" />
        Technical details
      </button>
      {open && (
        <dl id={panelId} className="m-0 mt-1 grid gap-x-3 gap-y-1 border-l border-plate-rule pl-3 text-small sm:grid-cols-[8rem_minmax(0,1fr)]">
          {rows.filter(([, value]) => value !== '').map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="font-semibold text-plate-haze">{label}</dt>
              <dd className="m-0 break-words text-plate-ink">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function Problem({ problem }: { problem: CheckProblem }) {
  const Icon = SEVERITY_ICON[problem.severity];
  const term = 'm-0 text-small font-semibold text-plate-haze';
  const wrong = plainText(problem.whatIsWrong);
  const title = plainText(problem.title);
  return (
    <li className="min-w-0 rounded-[10px] border border-plate-rule px-3 py-2.5">
      <p className={`m-0 inline-flex items-center gap-1.5 text-label font-semibold ${SEVERITY_CLASS[problem.severity]}`}>
        <Icon size={15} aria-hidden="true" className="shrink-0" />
        {SEVERITY_WORD[problem.severity]}
      </p>
      <p className="m-0 mt-0.5 break-words text-body font-semibold text-plate-ink">{title}</p>
      <dl className="m-0 mt-1.5 grid gap-x-3 gap-y-1 sm:grid-cols-[6.5rem_minmax(0,1fr)]">
        {problem.where !== '' && (<><dt className={term}>Where</dt><dd className="m-0 break-words text-label text-plate-ink">{problem.where}</dd></>)}
        {wrong !== '' && wrong !== title && (<><dt className={term}>What is wrong</dt><dd className="m-0 break-words text-label text-plate-ink">{wrong}</dd></>)}
        {problem.howToFix !== '' && (<><dt className={term}>How to fix</dt><dd className="m-0 break-words text-label text-plate-ink">{plainText(problem.howToFix)}</dd></>)}
      </dl>
      <TechnicalDetails problem={problem} />
    </li>
  );
}

function Group({ slug, group }: { slug: string; group: CheckGroup }) {
  const [expanded, setExpanded] = useStored<string[]>(`checks/${slug}/expanded`, NONE);
  const all = expanded.includes(group.key);
  const shown = all ? group.problems : group.problems.slice(0, GROUP_LIMIT);
  const hidden = group.problems.length > GROUP_LIMIT;
  const toggle = () => setExpanded((current) => (current.includes(group.key) ? current.filter((k) => k !== group.key) : [...current, group.key]));
  return (
    <section aria-label={group.title} className="min-w-0">
      <h5 className="m-0 text-body font-semibold text-plate-ink">
        {group.title} <span className="font-normal text-plate-haze">{groupCount(group)}</span>
      </h5>
      {group.checkName !== group.title && <p className="m-0 text-small text-plate-haze">{group.checkName}</p>}
      <ol className="m-0 mt-2 grid list-none gap-2 p-0 @3xl:grid-cols-2">
        {shown.map((p, i) => <Problem key={i} problem={p} />)}
      </ol>
      {hidden && (
        <button type="button" onClick={toggle} className="mt-2 rounded-[10px] py-1 text-label font-semibold text-plate-ink underline-offset-4 hover:underline">
          {all ? 'Show fewer' : `Show all ${group.problems.length}`}
        </button>
      )}
    </section>
  );
}

interface Props {
  slug: string;
  state: Pick<QueryState<ChecksReport>, 'data' | 'error'>;
  /** The coding agent's name, for the button that asks it to fix the problems. */
  agentName: string;
}

/**
 * The Code stage's automatic checks in plain words: one verdict, what was checked, each problem as what is wrong, where and how to
 * fix it, and what could not be checked. Studio only reads the reports; the buttons write a sentence into the message box (never
 * sending it) or copy the list.
 */
export function ChecksPanel({ slug, state, agentName }: Props) {
  const { data: report, error } = state;
  const [, setDraft] = useStored<string>(composerKey(slug, 'text'), '', { persist: true });
  const [added, setAdded] = useState(false);
  const verdict = report ? verdictOf(report) : null;
  const [copied, copy] = useCopy(report && verdict ? plainList(report, verdict.text) : '');
  const [announcement, setAnnouncement] = useState('');
  const [previous, setPrevious] = useState<string | null>(null);

  // Said politely, and only for a real change: nothing is announced for what was there when the tab opened.
  useEffect(() => {
    if (verdict === null) return;
    if (previous !== null && previous !== verdict.text) setAnnouncement(`Automatic checks updated: ${verdict.text}`);
    setPrevious(verdict.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verdict?.text]);

  const h3 = 'm-0 text-section font-semibold text-plate-ink';
  const h4 = 'm-0 text-label font-semibold text-plate-haze';
  const shell = 'min-w-0 border-t border-plate-rule pt-5';

  if (report === undefined || verdict === null) {
    return (
      <section aria-label="Automatic checks" className={shell}>
        <h3 className={h3}>Automatic checks</h3>
        {error ? <p role="alert" className="m-0 py-3 text-plate-ink">{error}</p> : <Skeleton />}
      </section>
    );
  }

  function addToMessage() {
    const sentence = fixPrompt(report!);
    setDraft((current) => (current.includes(sentence) ? current : current.trim() === '' ? sentence : `${current.trimEnd()}\n\n${sentence}`));
    setAdded(true);
  }

  const Icon = TONE_ICON[verdict.tone];
  const checked = checkedText(report.checkedAt);
  const hasProblems = report.groups.length > 0;
  const meta = [checked, report.state === 'not-run' ? null : phaseText(report)].filter((x): x is string => x !== null);

  return (
    <section aria-label="Automatic checks" className={`${shell} space-y-6`}>
      <p data-testid="checks-announcer" role="status" aria-live="polite" className="sr-only">{announcement}</p>
      <div>
        <h3 className={h3}>Automatic checks</h3>
        <p className="m-0 mt-2 flex items-start gap-2 text-body font-semibold text-plate-ink">
          <Icon size={20} aria-hidden="true" className={`mt-px shrink-0 ${TONE_CLASS[verdict.tone]}`} />
          <span className="min-w-0">{verdict.text}</span>
        </p>
        {report.state === 'not-run' ? (
          <p className="m-0 mt-1 max-w-prose text-label text-plate-haze">They run once the code is built, and the results appear here as soon as they are written.</p>
        ) : (
          meta.length > 0 && <p className="m-0 mt-0.5 text-label text-plate-haze">{meta.length === 2 ? `${meta[0]}, ${meta[1].charAt(0).toLowerCase()}${meta[1].slice(1)}` : meta[0]}</p>
        )}
        {error && <p role="alert" className="m-0 mt-1 text-label text-plate-ink">The latest results could not be read, so these may be out of date.</p>}
      </div>

      {report.state !== 'not-run' && (
        <section>
          <h4 className={h4}>What was checked</h4>
          <ul aria-label="Checks" className="m-0 mt-1 grid list-none p-0 @3xl:grid-cols-2 @3xl:gap-x-8">
            {checkRowsInOrder(report).map((row) => {
              const RowIcon = OUTCOME_ICON[row.outcome];
              return (
                <li key={`${row.phase}-${row.id}`} className="flex items-start justify-between gap-3 border-b border-plate-rule py-1.5 text-label">
                  <span className="flex min-w-0 items-start gap-2">
                    <RowIcon size={15} aria-hidden="true" className={`mt-[3px] shrink-0 ${OUTCOME_CLASS[row.outcome]}`} />
                    <span className="min-w-0 text-plate-ink">{row.name}</span>
                  </span>
                  <span className="shrink-0 text-right font-semibold text-plate-ink">{resultText(row)}</span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {hasProblems && (
        <section>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h4 className={h4}>Problems found</h4>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={button} onClick={addToMessage}>Ask {agentName} to fix these</button>
              <button type="button" className={button} onClick={copy}>{copied ? 'Copied' : 'Copy problem list'}</button>
            </div>
          </div>
          {added && <p role="status" className="m-0 mt-2 text-label text-plate-haze">Added to your message box. Nothing has been sent.</p>}
          {report.truncated && <p className="m-0 mt-2 text-label text-plate-haze">The report holds more problems than are listed here.</p>}
          <div className="mt-3 space-y-6">
            {report.groups.map((g) => <Group key={g.key} slug={slug} group={g} />)}
          </div>
        </section>
      )}

      {report.notChecked.length > 0 && (
        <section>
          <h4 className={h4}>Could not be checked</h4>
          <ul className="m-0 mt-2 list-none space-y-2 p-0">
            {report.notChecked.map((item, i) => (
              <li key={i} className="flex gap-2 text-body">
                <CircleAlert size={15} aria-hidden="true" className="mt-[4px] shrink-0 text-plate-haze" />
                <span className="min-w-0 text-plate-ink"><span className="font-semibold">{item.what}.</span> {item.why}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
