import { ChevronDown, ChevronRight, Circle, CircleCheck, CircleX, ShieldAlert, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { EngineChoice, SecurityFinding, SecurityReport } from '../../../../shared/types';
import { api } from '../../api/client';
import { fixAllBlocking, fixFinding } from '../../../../shared/fix-prompts';
import type { FixControl } from '../../hooks/useFix';
import { FixButton } from './FixButton';
import type { SecurityState } from '../../hooks/useSecurity';
import { checkedText } from '../../lib/format';
import { Skeleton } from './Empty';

/** What "Run the security review" asks the project's own coding agent. Studio never runs the scan itself. */
export const RUN_SECURITY_MESSAGE = 'Run the security review: run the security check, review every finding, fix what is confirmed and report the result.';

const button = 'inline-flex h-10 items-center gap-2 rounded-full bg-plate-course px-5 text-label font-semibold text-white shadow-[0_1px_0_rgb(255_255_255/0.2)_inset,0_4px_12px_-4px_rgb(168_86_10/0.5)] transition hover:brightness-110 active:scale-[0.97] disabled:cursor-not-allowed disabled:bg-plate-rule disabled:text-plate-haze disabled:shadow-none';

type Tone = 'good' | 'bad' | 'quiet';
const VERDICT_TONE: Record<SecurityReport['state'], Tone> = { 'not-run': 'quiet', untriaged: 'bad', blocked: 'bad', incomplete: 'bad', passed: 'good' };
const VERDICT_ICON = { good: ShieldCheck, bad: ShieldAlert, quiet: Circle } as const;
const TONE_CLASS: Record<Tone, string> = { good: 'text-buoy', bad: 'text-reef', quiet: 'text-plate-haze' };
const SEVERITY_ICON = { Critical: CircleX, High: CircleX, Medium: TriangleAlert, Low: Circle } as const;
const SEVERITY_TONE: Record<SecurityFinding['severity'], string> = { Critical: 'text-reef', High: 'text-reef', Medium: 'text-plate-ink', Low: 'text-plate-haze' };

function Finding({ finding, index, fix }: { finding: SecurityFinding; index: number; fix?: FixControl }) {
  const Icon = SEVERITY_ICON[finding.severity];
  const term = 'm-0 text-small font-semibold text-plate-haze';
  const detail = 'm-0 text-plate-ink';
  return (
    <li className="border-b border-plate-rule py-3">
      <p className={`m-0 inline-flex items-center gap-1.5 text-label font-semibold ${SEVERITY_TONE[finding.severity]}`}>
        <Icon size={15} aria-hidden="true" className="shrink-0" />
        {finding.severity}{finding.blocking ? ', must be fixed before release' : ', worth fixing'}
      </p>
      <p className="m-0 mt-0.5 text-small text-plate-haze">{finding.statusWord}</p>
      <dl className="m-0 mt-2 grid gap-x-4 gap-y-2 sm:grid-cols-[8rem_minmax(0,1fr)]">
        <dt className={term}>What is wrong</dt>
        <dd className={detail}>{finding.title}.</dd>
        <dt className={term}>Where</dt>
        <dd className={detail}>{finding.where}.</dd>
        <dt className={term}>Why it matters</dt>
        <dd className={detail}>{finding.whyItMatters}</dd>
        <dt className={term}>How to fix</dt>
        <dd className={detail}>{finding.howToFix}</dd>
      </dl>
      {fix && <div className="mt-2"><FixButton control={fix} id={`f:${index}`} message={fixFinding(finding)} stillFailing={finding.title} /></div>}
    </li>
  );
}

/** Rule names, files and tool output: closed until asked for, and not rendered at all while closed. */
function TechnicalDetails({ report }: { report: SecurityReport }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const Chevron = open ? ChevronDown : ChevronRight;
  const d = report.details;
  const heading = 'm-0 text-label font-semibold text-plate-haze';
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
          {report.findings.length > 0 && (
            <section>
              <h4 className={heading}>Each finding</h4>
              <ol className="m-0 mt-1 list-decimal space-y-2 pl-5 text-label">
                {report.findings.map((f, i) => (
                  <li key={i} className="break-words">
                    {f.details.rule} {f.details.cwe} at {f.details.file}:{f.details.line} (found by {f.details.detectedBy}, confidence {f.details.confidence})
                    <code className="mt-0.5 block break-all text-small text-plate-haze">{f.details.evidence}</code>
                    {f.details.reviewerNotes.map((n) => <span key={n} className="block text-small">Reviewer note: {n}</span>)}
                  </li>
                ))}
              </ol>
            </section>
          )}
          <section>
            <h4 className={heading}>Tools</h4>
            <p className="m-0 mt-1 text-label">Ran: {d.tools.ran.join(', ') || 'none'}</p>
            {(d.tools.failed ?? []).length > 0 && <p className="m-0 text-label">Stopped with an error: {(d.tools.failed ?? []).map((t) => `${t.tool} (${t.error})`).join(', ')}</p>}
            <p className="m-0 text-label">Did not run: {d.tools.skipped.map((t) => `${t.tool} (${t.reason})`).join(', ') || 'none'}</p>
          </section>
          {d.published.length > 0 && (
            <section>
              <h4 className={heading}>Files the review wrote</h4>
              <ul className="m-0 mt-1 list-none p-0 text-label">{d.published.map((p) => <li key={p} className="break-all">{p}</li>)}</ul>
            </section>
          )}
          {d.mergeNotes.length > 0 && (
            <section>
              <h4 className={heading}>Notes from the scan</h4>
              <ul className="m-0 mt-1 list-none p-0 text-label">{d.mergeNotes.map((n) => <li key={n}>{n}</li>)}</ul>
            </section>
          )}
        </div>
      )}
    </section>
  );
}

interface Props {
  slug: string;
  state: SecurityState;
  /** The project's engine, so the request goes to the same pipeline; `auto` before it has one. */
  engine: EngineChoice;
  running: boolean;
  /** The Fix this buttons; none are shown without it. */
  fix?: FixControl;
}

/**
 * The project's security review on the plate, in plain words: one verdict, the counts, each problem as what is wrong, where, why it
 * matters and how to fix it, what was not checked, the risks accepted on purpose, and the exact names behind a closed
 * "Technical details". Studio only reads what the review wrote; the button asks the project's agent to run it.
 */
export function SecurityView({ slug, state, engine, running, fix }: Props) {
  const { report, error } = state;
  const [asked, setAsked] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [previous, setPrevious] = useState<string | null>(null);
  const helpId = useId();

  useEffect(() => {
    if (running) setAsked(false);
  }, [running]);

  // Said politely, and only for a real change: nothing is announced for what was there when the tab opened.
  useEffect(() => {
    if (report === null) return;
    if (previous !== null && previous !== report.verdict) setAnnouncement(`Security review updated: ${report.verdict}`);
    setPrevious(report.verdict);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report?.verdict]);

  async function run() {
    setSending(true);
    setSendError(null);
    try {
      await api.send(slug, RUN_SECURITY_MESSAGE, engine);
      setAsked(true);
    } catch (e) {
      setSendError(e instanceof Error ? e.message : 'The request could not be sent. Try again.');
    } finally {
      setSending(false);
    }
  }

  const announcer = <p data-testid="security-announcer" role="status" aria-live="polite" className="sr-only">{announcement}</p>;
  if (report === null) {
    return (
      <div className="py-2">
        {announcer}
        {error ? <p role="alert" className="m-0 py-4 text-plate-ink">{error}</p> : <Skeleton />}
      </div>
    );
  }

  const runButton = (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      <button type="button" className={button} disabled={running || sending} aria-describedby={running ? helpId : undefined} onClick={() => void run()}>
        <ShieldCheck size={16} aria-hidden="true" />
        Run the security review
      </button>
      {running && <span id={helpId} className="sr-only">A run is already going. The review appears here when it is written.</span>}
    </div>
  );

  if (report.state === 'not-run') {
    return (
      <div className="min-w-0">
        {announcer}
        <div className="my-4 flex max-w-xl flex-col items-start gap-4 rounded-[12px] border border-plate-rule bg-[color-mix(in_srgb,var(--plate-course)_5%,var(--plate))] p-6">
          <span aria-hidden="true" className="grid size-11 place-items-center rounded-full bg-[color-mix(in_srgb,var(--plate-course)_14%,var(--plate))] text-plate-course"><ShieldCheck size={22} /></span>
          <div>
            <p className="m-0 font-display text-section font-semibold text-plate-ink">The security review has not been run yet.</p>
            <p className="m-0 mt-1 text-plate-haze">It runs after the screens are built, and checks the finished application for weaknesses a person could use.</p>
          </div>
          {runButton}
        </div>
        {asked && <p role="status" className="m-0 text-label text-plate-haze">Asked. The review appears here when it is written.</p>}
        {sendError && <p role="alert" className="m-0 mt-2 text-label font-semibold text-plate-ink">{sendError}</p>}
      </div>
    );
  }

  const tone = VERDICT_TONE[report.state];
  const VerdictIcon = VERDICT_ICON[tone];
  const checked = checkedText(report.checkedAt);
  const section = 'min-w-0';
  const h3 = 'm-0 text-section font-semibold';

  return (
    <div className="min-w-0 space-y-6">
      {announcer}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <p className={`m-0 flex items-start gap-2 text-section font-semibold ${TONE_CLASS[tone]}`}>
            <VerdictIcon size={20} aria-hidden="true" className="mt-0.5 shrink-0" />
            <span className="min-w-0 text-plate-ink">{report.verdict}</span>
          </p>
          {report.countsText !== '' && <p className="m-0 mt-1 text-body text-plate-ink">{report.countsText}</p>}
          {checked !== null && <p className="m-0 mt-0.5 text-label text-plate-haze">{checked}</p>}
        </div>
        {runButton}
      </div>
      {asked && <p role="status" className="m-0 text-label text-plate-haze">Asked. The review updates here when it is written.</p>}
      {sendError && <p role="alert" className="m-0 text-label font-semibold text-plate-ink">{sendError}</p>}

      {report.findings.length > 0 && (
        <section aria-label="What was found" className={section}>
          <h3 className={h3}>What was found</h3>
          <ol aria-label="Problems" className="m-0 mt-1 list-none p-0">
            {report.findings.map((f, i) => <Finding key={i} finding={f} index={i} fix={fix} />)}
          </ol>
          {fix && report.findings.filter((f) => f.blocking).length > 1 && (
            <div className="mt-3"><FixButton control={fix} id="f:all" label="Fix all blocking problems" message={fixAllBlocking(report.findings.filter((f) => f.blocking))} /></div>
          )}
        </section>
      )}

      {(report.details.tools.details ?? []).length > 0 && (
        <section aria-label="Checks performed" className={section}>
          <h3 className={h3}>Checks performed</h3>
          <ul className="m-0 mt-2 list-none space-y-2 p-0">
            {(report.details.tools.details ?? []).map((item, i) => (
              <li key={`${item.id}-${i}`} className="flex gap-2 text-body">
                <CircleCheck size={15} aria-hidden="true" className="mt-[4px] shrink-0 text-buoy" />
                <span className="min-w-0 text-plate-ink">{item.what}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {(report.details.tools.details ?? []).length === 0 && (
        <p className="m-0 mt-4 text-small text-haze">This review did not record which checks it ran. Run the security review again to see them listed here.</p>
      )}

      <section aria-label="What was not checked" className={section}>
        <h3 className={h3}>Not performed, and why</h3>
        <ul className="m-0 mt-2 list-none space-y-2 p-0">
          {report.notChecked.map((item) => (
            <li key={item.what} className="flex gap-2 text-body">
              <Circle size={13} aria-hidden="true" className="mt-[5px] shrink-0 text-plate-haze" />
              <span className="min-w-0"><span className="font-semibold text-plate-ink">{item.what}.</span> <span className="text-plate-ink">{item.why}</span></span>
            </li>
          ))}
        </ul>
      </section>

      {report.acceptedRisks.length > 0 && (
        <section aria-label="Accepted risks" className={section}>
          <h3 className={h3}>Accepted risks</h3>
          <ul className="m-0 mt-2 list-none space-y-3 p-0">
            {report.acceptedRisks.map((risk) => (
              <li key={risk.what} className="flex gap-2 text-body">
                <CircleCheck size={15} aria-hidden="true" className="mt-[4px] shrink-0 text-plate-haze" />
                <span className="min-w-0">
                  <span className="block font-semibold text-plate-ink">{risk.what}</span>
                  <span className="block text-plate-ink">{risk.why}</span>
                  {risk.condition !== '' && <span className="block text-label text-plate-haze">{risk.condition}</span>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <TechnicalDetails report={report} />
    </div>
  );
}
