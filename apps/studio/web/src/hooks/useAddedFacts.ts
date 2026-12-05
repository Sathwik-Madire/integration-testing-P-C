import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { FactRow } from '../components/PegaFactsPanel';

/**
 * The facts a person added to a Pega project (deadlines, routing, timers), shared by the graph and the panel where they are added, so a fact saved or
 * removed shows on the graph's cards at once, with no second reading. A project with no Pega graph has none.
 */
const cache = new Map<string, FactRow[]>();
const asked = new Set<string>();
const listeners = new Set<(slug: string) => void>();

/** Tells every graph what the project's added facts are now. */
export function publishAddedFacts(slug: string, facts: FactRow[]): void {
  cache.set(slug, facts);
  listeners.forEach((l) => l(slug));
}

/** The facts added to a project, or none while they are being read or when there is nothing to read. Reads them once unless the panel already published them. */
export function useAddedFacts(slug: string | undefined): FactRow[] | undefined {
  const [facts, setFacts] = useState<FactRow[] | undefined>(() => (slug ? cache.get(slug) : undefined));
  useEffect(() => {
    if (!slug) return;
    setFacts(cache.get(slug));
    const listener = (changed: string) => { if (changed === slug) setFacts(cache.get(slug)); };
    listeners.add(listener);
    if (!cache.has(slug) && !asked.has(slug)) {
      asked.add(slug);
      api.pegaFacts(slug).then((d) => publishAddedFacts(slug, d.facts), () => { asked.delete(slug); });
    }
    return () => { listeners.delete(listener); };
  }, [slug]);
  return facts;
}
