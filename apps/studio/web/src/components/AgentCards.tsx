import { Check, LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AgentCard } from '../lib/timeline';

/** "8 s", "1 min 05 s", "1 h 02 min". Never negative, whatever the clocks say. */
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

const ms = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};

/** Ticks once a second while `active`, so a running card's time moves; a finished card never ticks. */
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

/**
 * The helper agents of this run, one card each (a helper asked several times keeps one card, which shows the one working now, else the latest):
 * name, role, what it is doing in plain words and how long. Only what Studio lets through is shown (a name, a role, a plain label, times); what a helper says, runs or touches never reaches this page.
 */
export function AgentCards({ cards, now = Date.now }: { cards: AgentCard[]; now?: () => number }) {
  const working = cards.some((c) => c.status === 'working');
  const tick = useNow(working, now);
  if (cards.length === 0) return null;
  const helpers = [...new Set(cards.map((c) => c.name))].map((name) => {
    const asked = cards.filter((c) => c.name === name);
    return { card: asked.find((c) => c.status === 'working') ?? asked[asked.length - 1], times: asked.length };
  });
  return (
    <section aria-label="Helper agents" className="mx-4 mb-2 flex shrink-0 flex-col gap-1">
      {helpers.map(({ card, times }) => {
        const done = card.status !== 'working';
        const time = elapsedText((card.endedAt ? ms(card.endedAt) : tick) - ms(card.startedAt));
        return (
          <article
            key={card.name} aria-label={`${card.name}, ${card.role}`}
            className="flex items-center gap-2 rounded-[10px] border border-rule bg-surface px-2.5 py-1.5 text-label"
          >
            {done ? (
              <Check size={14} aria-hidden="true" className="shrink-0 text-course" />
            ) : (
              <LoaderCircle size={14} aria-hidden="true" className="shrink-0 animate-spin text-ink motion-reduce:animate-none" />
            )}
            <span className="shrink-0 font-semibold text-ink">{card.name}</span>
            <span className="min-w-0 flex-1 truncate text-haze" title={card.role}>{card.status === 'done' ? 'Finished' : done ? 'Stopped before it finished' : (card.activity ?? card.role)}</span>
            {times > 1 && <span className="shrink-0 whitespace-nowrap text-haze">{times} times</span>}
            <span className="shrink-0 whitespace-nowrap font-mono text-haze">{time}</span>
          </article>
        );
      })}
    </section>
  );
}
