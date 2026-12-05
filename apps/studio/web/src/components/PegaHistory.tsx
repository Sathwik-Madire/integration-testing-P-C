import { usePegaPlan } from '../hooks/usePegaProject';
import { Markdown } from './Markdown';
import { PegaGraphPanel } from './PegaPage';

/**
 * What the Pega part of a handed-over project produced, kept readable inside the Camunda build: the graph built from the Pega export and the
 * implementation plan that was approved before the hand-over. Read only: the build continues in the Camunda stages.
 */
export function PegaHistory({ slug, kind }: { slug: string; kind: 'graph' | 'plan' }) {
  const { plan, error } = usePegaPlan(slug, false);
  if (kind === 'graph') return <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5"><PegaGraphPanel slug={slug} readOnly /></div>;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      {plan?.text ? <Markdown variant="plate">{plan.text}</Markdown> : <p className="text-haze">{error || (plan ? 'The Pega plan has no text.' : 'Reading the plan…')}</p>}
    </div>
  );
}
