import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api/client';
import { KIND } from '../../lib/flowGraph';
import { buildMigrationFlow, migrationKind } from '../../lib/migrationFlow';
import { FlowGraph } from '../FlowGraph';
import { graphProblem } from '../ReqGraphView';
import type { MigrationGraph } from '../../../../shared/types';

/**
 * The Graph tab of a Camunda 7 to 8 migration: the shape of the Camunda 7 project the migration read, before anything is converted. Each process
 * with its steps in flow order, the code and topics that run them, the forms and the errors. Drawn by Studio itself from the inventory.
 */
export function MigrationGraphView({ slug }: { slug: string }) {
  const [graph, setGraph] = useState<MigrationGraph | null>(null);
  const [problem, setProblem] = useState('');
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    api.migrationGraph(slug).then(
      (g) => current && setGraph(g),
      (e) => current && setProblem(graphProblem(e)),
    );
    return () => { current = false; };
  }, [slug]);

  const flow = useMemo(() => (graph ? buildMigrationFlow(graph) : null), [graph]);
  const summary = useMemo(() => {
    const count = new Map<string, number>();
    for (const n of graph?.nodes ?? []) count.set(n.kind, (count.get(n.kind) ?? 0) + 1);
    const words: [string, string, string][] = [['process', 'process', 'processes'], ['task', 'step', 'steps'], ['person', 'user task', 'user tasks'], ['code', 'piece of code or topic', 'pieces of code and topics'], ['form', 'form', 'forms']];
    return words.filter(([k]) => (count.get(k) ?? 0) > 0).map(([k, one, many]) => `${count.get(k)} ${count.get(k) === 1 ? one : many}`).join(', ');
  }, [graph]);

  if (problem) return <p role="status" className="m-0 text-haze">{problem}</p>;
  if (!graph || !flow) return <p role="status" aria-busy="true" className="m-0 text-haze">Reading the graph…</p>;
  if (graph.nodes.length === 0) return <p className="m-0 text-haze">The Camunda 7 project was read, but no processes were found in it.</p>;
  const node = graph.nodes.find((n) => n.id === selected) ?? null;
  return (
    <div>
      <p className="m-0 mb-3 text-label text-ink">{summary || 'Nothing to draw yet.'}</p>
      <FlowGraph data={flow} selectedId={selected} onSelect={setSelected} height="min(64vh, 620px)" label="Graph of the Camunda 7 project" />
      {node && (
        <p className="m-0 mt-3 text-label text-ink" aria-live="polite">
          <span className="font-semibold">{KIND[migrationKind(node)].word}: </span>{node.label}
        </p>
      )}
    </div>
  );
}
