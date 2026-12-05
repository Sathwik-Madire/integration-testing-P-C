import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { PegaGraph } from '../lib/pegaGraph';

export type GraphSource = { kind: 'loading' } | { kind: 'pega'; graph: PegaGraph } | { kind: 'requirements' };

/**
 * Which graph a project shows: the Pega graph it was handed over with (and, for a project still in its Pega steps, the one the Pega service built),
 * otherwise the requirements graph. Decided by asking Studio, never from a path.
 */
export function useGraphSource(slug: string, alsoService = false): GraphSource {
  const [source, setSource] = useState<GraphSource>({ kind: 'loading' });
  useEffect(() => {
    let current = true;
    const done = (s: GraphSource) => current && setSource(s);
    api.handedOverPegaGraph(slug).then(
      (graph) => done({ kind: 'pega', graph }),
      () => (alsoService
        ? api.pegaGraph(slug).then((graph) => done({ kind: 'pega', graph }), () => done({ kind: 'requirements' }))
        : done({ kind: 'requirements' })),
    );
    return () => { current = false; };
  }, [slug, alsoService]);
  return source;
}
