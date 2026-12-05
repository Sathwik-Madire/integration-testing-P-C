import { CircleAlert, CircleCheck, CircleX, Info, LoaderCircle, RefreshCw } from 'lucide-react';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import type { DoctorCheck, EngineOption } from '../../../shared/types';
import { api } from '../api/client';
import { useConfig } from '../hooks/useConfig';
import { useCachedQuery } from '../state/query';
import { useStored } from '../state/store';
import { field, secondary } from '../lib/ui';

type Status = DoctorCheck['status'];

/** One shape and one word per state, so colour is never the only signal. */
const MARK: Record<Status, { word: string; tone: string; icon: ReactNode }> = {
  ok: { word: 'Works', tone: 'text-buoy', icon: <CircleCheck size={16} aria-hidden="true" /> },
  warn: { word: 'Needs a look', tone: 'text-lantern', icon: <CircleAlert size={16} aria-hidden="true" /> },
  fail: { word: 'Needs fixing', tone: 'text-reef', icon: <CircleX size={16} aria-hidden="true" /> },
  info: { word: 'Optional', tone: 'text-haze', icon: <Info size={16} aria-hidden="true" /> },
};

/** What needs the person first: fixes, then looks, then what works, then what is only optional. The order inside a group stays as reported. */
const ORDER: Status[] = ['fail', 'warn', 'ok', 'info'];
export const sortChecks = (checks: DoctorCheck[]): DoctorCheck[] =>
  [...checks].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));

/** A command that sits in quotes in a sentence is shown as selectable code, so it can be copied exactly. */
function WithCommands({ text }: { text: string }) {
  return (
    <>
      {text.split(/("[^"]+")/).map((part, index) =>
        part.startsWith('"') && part.endsWith('"') && part.length > 2
          ? <code key={index} className="select-all rounded-[6px] bg-surface px-1.5 py-0.5 font-mono text-[0.85em]">{part.slice(1, -1)}</code>
          : <span key={index}>{part}</span>)}
    </>
  );
}

/**
 * The engines grouped by what starts them, so two that share a name (Camunda 8 built from documents, Camunda 8 reached from a Pega export) are told apart.
 * Every engine falls in exactly one group; the order is the order of the groups, then the registry's.
 */
const ENGINE_GROUPS: { label: string; has: (e: EngineOption) => boolean; name: (label: string) => string }[] = [
  { label: 'Build from requirements documents', has: (e) => !e.ownPage && !e.startsFrom, name: (label) => label },
  { label: 'Start from a Pega export', has: (e) => !e.ownPage && !!e.startsFrom, name: (label) => `Pega → ${label}` },
  { label: 'Move an existing project', has: (e) => e.ownPage, name: (label) => label },
];

const DOCTOR_MAX_AGE_MS = 2 * 60 * 1000;

const HEADLINE_TONE = { ready: 'text-buoy', attention: 'text-lantern', blocked: 'text-reef' } as const;

/** Settings: looks at this computer and says, row by row, what works and what to do about what does not. Changes nothing. */
export function ComputerCheck() {
  const [engine, setEngine] = useStored('settings/doctorEngine', '');
  const { engines, selectedAgent } = useConfig();
  const engineId = useId();
  // The last result is shown at once and looked at again; one older than a couple of minutes is not shown as current.
  const { data: report, refreshing: checking, error, refresh } = useCachedQuery(`doctor/${engine}`, () => api.doctor(engine || undefined), { maxAgeMs: DOCTOR_MAX_AGE_MS });
  const failed = error !== null;
  const look = () => void refresh();
  // The checks follow the coding agent: choosing another one looks at this computer again, with no press on "Check again". The first render only shows what was found.
  const agentSeen = useRef(selectedAgent);
  useEffect(() => {
    const before = agentSeen.current;
    if (before === selectedAgent) return;
    agentSeen.current = selectedAgent;
    if (before !== undefined) void refresh(); // undefined is the configuration still loading, not a choice
  }, [selectedAgent, refresh]);

  const HeadIcon = report?.verdict === 'ready' ? CircleCheck : report?.verdict === 'blocked' ? CircleX : CircleAlert;

  return (
    <div>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <div>
          <label htmlFor={engineId} className="block text-label">I am building with</label>
          <select id={engineId} value={engine} onChange={(e) => setEngine(e.target.value)} className={`${field} mt-1 min-w-[11rem]`}>
            <option value="">Not sure yet</option>
            {ENGINE_GROUPS.map((group) => {
              const members = engines.filter(group.has);
              return members.length === 0 ? null : (
                <optgroup key={group.label} label={group.label}>
                  {members.map((e) => <option key={e.id} value={e.id}>{group.name(e.label)}</option>)}
                </optgroup>
              );
            })}
          </select>
        </div>
        <button type="button" className={`${secondary} inline-flex items-center gap-2`} onClick={look} disabled={checking}>
          {checking ? <LoaderCircle size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : <RefreshCw size={15} aria-hidden="true" />}
          {checking ? 'Checking…' : 'Check again'}
        </button>
      </div>

      <div aria-live="polite" className="mt-4 min-h-6">
        {checking && !report && <p className="m-0 text-label text-haze">Looking at this computer…</p>}
        {failed && <p role="alert" className="m-0 text-label text-reef">Studio could not check this computer. Check again in a moment.</p>}
        {report && !failed && (
          <p className={`m-0 inline-flex items-center gap-2 text-section font-semibold ${HEADLINE_TONE[report.verdict]}`}>
            <HeadIcon size={20} aria-hidden="true" /> {report.headline}
          </p>
        )}
        {report && !failed && report.note && <p className="m-0 mt-1 max-w-prose text-body text-haze">{report.note}</p>}
      </div>

      {report && (
        <ul className={`m-0 mt-3 grid list-none grid-cols-1 border-t border-rule p-0 lg:grid-cols-2 lg:gap-x-12 ${checking ? 'opacity-60' : ''}`} aria-label="What was checked">
          {sortChecks(report.checks).map((check) => {
            const mark = MARK[check.status];
            return (
              <li key={check.id} className="grid grid-cols-[6.5rem_1fr] gap-x-3 border-b border-rule py-2.5 max-sm:grid-cols-1 max-sm:gap-y-0.5">
                <span className={`inline-flex items-start gap-1.5 text-label font-semibold ${mark.tone}`}>
                  <span className="mt-0.5">{mark.icon}</span>
                  {mark.word}
                </span>
                <div className="min-w-0">
                  <p className="m-0 text-body font-semibold">{check.label}</p>
                  <p className="m-0 max-w-prose text-body text-haze">{check.detail}</p>
                  {check.fix && (
                    <p className="m-0 mt-1 max-w-prose text-body">
                      <span className="font-semibold">What to do: </span>
                      <WithCommands text={check.fix} />
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
