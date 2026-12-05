import { Check, CircleAlert, LoaderCircle, Square } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { WorkCard } from '../lib/timeline';
import { elapsedText } from './AgentCards';

const ms = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};

/** Ticks once a second while something runs, so the "still running" time moves. */
function useNow(active: boolean, now: () => number): number {
  const [value, setValue] = useState(now);
  useEffect(() => {
    if (!active) return;
    setValue(now());
    const timer = setInterval(() => setValue(now()), 1000);
    return () => clearInterval(timer);
  }, [active, now]);
  return value;
}

/** How one piece of work stands, as the end of its line and as one entry of the list of runs. */
const SAYS: Record<WorkCard['status'], { line: string; entry: string }> = {
  running: { line: '… still running', entry: 'Still running' },
  done: { line: ': finished', entry: 'Finished' },
  failed: { line: ': it did not finish well', entry: 'Did not finish well' },
  stopped: { line: ': stopped before it finished', entry: 'Stopped before it finished' },
};

function StatusIcon({ status }: { status: WorkCard['status'] }) {
  if (status === 'running') return <LoaderCircle size={14} aria-hidden="true" className="mt-0.5 shrink-0 animate-spin text-ink motion-reduce:animate-none" />;
  if (status === 'failed') return <CircleAlert size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-reef" />;
  if (status === 'stopped') return <Square size={13} aria-hidden="true" className="mt-0.5 shrink-0 text-haze" />;
  return <Check size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-course" />;
}

/**
 * Long or background work of the agent in plain words (running the tests, starting the application) with a live "still running" time until it ends.
 * The label never holds a command or its output; the server only sends a label it chose itself, one for each kind of work, so work of the same
 * kind is one line that updates: the one still running, else the latest. Every run of it stays in a closed list. The box has its own height
 * limit and scroll, so it never takes the conversation's place.
 */
export function BackgroundWork({ work, now = Date.now }: { work: WorkCard[]; now?: () => number }) {
  const running = work.some((w) => w.status === 'running');
  const tick = useNow(running, now);
  if (work.length === 0) return null;
  const took = (w: WorkCard) => elapsedText((w.endedAt ? ms(w.endedAt) : tick) - ms(w.startedAt));
  const isRunning = (runs: WorkCard[]) => runs.some((r) => r.status === 'running');
  // What is still running comes first, so it is in view when the list has to scroll.
  const kinds = [...new Set(work.map((w) => w.label))].map((label) => work.filter((w) => w.label === label)).sort((a, b) => Number(isRunning(b)) - Number(isRunning(a)));
  return (
    <section aria-label="Work in progress" tabIndex={0} className="mx-4 mb-2 flex max-h-[min(10rem,25dvh)] shrink-0 flex-col gap-1 overflow-y-auto">
      {kinds.map((runs) => {
        const w = runs.find((r) => r.status === 'running') ?? runs[runs.length - 1];
        const failed = runs.filter((r) => r.status === 'failed').length;
        return (
          <div key={w.label} className="text-label">
            <p className="m-0 flex items-start gap-2">
              <StatusIcon status={w.status} />
              <span className="min-w-0 flex-1 break-words text-ink">
                {w.label}
                {SAYS[w.status].line}
                {w.status === 'running' && w.background ? ' in the background' : ''}
              </span>
              <span className="shrink-0 whitespace-nowrap font-mono text-haze">{took(w)}</span>
            </p>
            {runs.length > 1 && (
              <details className="ml-[22px] text-haze">
                <summary className="cursor-pointer select-none">{`Run ${runs.length} times${failed > 0 ? `, ${failed} did not finish well` : ''}`}</summary>
                <ol className="m-0 mt-1 space-y-0.5 pl-5">
                  {runs.map((r) => <li key={r.id}>{`${SAYS[r.status].entry}, ${took(r)}`}</li>)}
                </ol>
              </details>
            )}
          </div>
        );
      })}
    </section>
  );
}
