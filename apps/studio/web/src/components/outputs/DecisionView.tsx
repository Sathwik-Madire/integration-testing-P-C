import { useMemo, useState } from 'react';
import { useText } from '../../hooks/useText';
import { readDecisions } from '../../lib/dmn';
import { Skeleton } from './Empty';
import { Expression, Table } from './DmnTable';

/** Every decision a project's .dmn file declares, each drawn the way DMN draws it: a decision table with its hit policy, columns and rules, or the expression as written. */
export function DecisionView({ slug, path }: { slug: string; path: string }) {
  const loaded = useText(slug, path);
  const [problem, setProblem] = useState(false);
  const decisions = useMemo(() => (loaded.state === 'ready' ? readDecisions(loaded.text) : []), [loaded]);

  if (loaded.state === 'loading') return <Skeleton />;
  if (loaded.state === 'error') return <p role="alert" className="m-0 py-6">{loaded.message}</p>;
  const shown = decisions.filter((d) => d.kind !== 'other');
  if (problem || shown.length === 0) return <p role="alert" className="m-0 py-6">This decision table could not be shown.</p>;
  return (
    <div className="flex flex-col gap-8">
      {shown.map((d) =>
        d.kind === 'expression' ? (
          <Expression key={d.id || d.name} name={d.name} text={d.text ?? ''} />
        ) : (
          <section key={d.id || d.name} aria-label={`Decision table ${d.name}`}>
            <h3 className="m-0 mb-3 text-section font-semibold">{d.name || d.id}</h3>
            <Table xml={loaded.text} decision={d.id || d.name} onProblem={() => setProblem(true)} />
          </section>
        ),
      )}
    </div>
  );
}
