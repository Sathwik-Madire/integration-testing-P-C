import { Check, LoaderCircle } from 'lucide-react';
import type { StepEntry } from '../lib/timeline';

const VISIBLE = 3;

function Line({ step, working }: { step: StepEntry; working: boolean }) {
  return (
    <li className="flex items-center gap-2 text-haze">
      {working ? (
        <LoaderCircle size={14} aria-hidden="true" className="shrink-0 animate-spin text-ink motion-reduce:animate-none" />
      ) : (
        <Check size={14} aria-hidden="true" className="shrink-0" />
      )}
      <span className={working ? 'text-ink' : undefined}>
        {step.label}
        {step.times !== undefined && <span className="text-haze">, {step.times} times</span>}
      </span>
    </li>
  );
}

/** A run of plain-language steps. Only the latest few show; earlier ones fold away. `live` marks the newest as in progress. */
export function StepGroup({ steps, live }: { steps: StepEntry[]; live: boolean }) {
  const earlier = steps.slice(0, Math.max(0, steps.length - VISIBLE));
  const recent = steps.slice(-VISIBLE);
  return (
    <div className="text-label">
      {earlier.length > 0 && (
        <details className="mb-1 text-haze">
          <summary className="cursor-pointer select-none">{earlier.length} earlier {earlier.length === 1 ? 'step' : 'steps'}</summary>
          <ul className="m-0 mt-1 list-none space-y-1 p-0">
            {earlier.map((step) => <Line key={step.id} step={step} working={false} />)}
          </ul>
        </details>
      )}
      <ul className="m-0 list-none space-y-1 p-0">
        {recent.map((step, i) => <Line key={step.id} step={step} working={live && i === recent.length - 1} />)}
      </ul>
    </div>
  );
}
