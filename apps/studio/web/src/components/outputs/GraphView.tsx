import { ExternalLink } from 'lucide-react';
import { useGraphSource } from '../../hooks/useGraphSource';
import { secondary } from '../../lib/ui';
import { GraphCanvas } from '../PegaPage';
import { PegaFactsPanel } from '../PegaFactsPanel';
import { ReqGraphView } from '../ReqGraphView';

/** The graph tab: what the Pega application does when the project came from Pega, otherwise what the uploaded documents say. Drawn by Studio itself. */
export function GraphView({ slug, files = [] }: { slug: string; files?: string[] }) {
  const source = useGraphSource(slug);
  if (source.kind === 'loading') return <p role="status" aria-busy="true" className="m-0 text-haze">Reading the graph…</p>;
  if (source.kind === 'requirements') return <ReqGraphView slug={slug} />;
  return (
    <div>
      <div className="mb-3 flex justify-end">
        <a href={`#/graph/${encodeURIComponent(slug)}`} target="_blank" rel="noopener noreferrer" className={`${secondary} inline-flex items-center gap-2`}>
          <ExternalLink size={15} aria-hidden="true" /> Open in a new page
        </a>
      </div>
      <GraphCanvas graph={source.graph} slug={slug} height="min(60vh, 600px)" sideDetails={false} />
      <PegaFactsPanel slug={slug} files={files} />
    </div>
  );
}
