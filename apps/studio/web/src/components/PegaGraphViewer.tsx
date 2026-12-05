import { useState } from 'react';
import { useGraphSource } from '../hooks/useGraphSource';
import { GraphCanvas } from './PegaPage';
import { PegaItemPanel } from './PegaItemPanel';
import { PegaMindMap } from './PegaMindMap';
import { ReqGraphView } from './ReqGraphView';

/** The graph of one project on a page of its own (opened in a new tab), with no navigation bar and the room of the whole window. */
export function PegaGraphViewer({ slug }: { slug: string }) {
  const source = useGraphSource(slug, true);
  const [openItem, setOpenItem] = useState<string | null>(null);
  const [steps, setSteps] = useState(false);
  return (
    <div className="flex h-dvh flex-col overflow-y-auto bg-ground p-4">
      <h1 className="m-0 mb-3 text-title font-semibold">Graph · {slug}</h1>
      {source.kind === 'loading' ? <p role="status" aria-busy="true" className="text-haze">Reading the graph…</p>
        : source.kind === 'pega' ? (
          <>
            <div role="group" aria-label="Graph style" className="mb-2 flex gap-1">
              {([[false, 'Mind map'], [true, 'Steps view']] as const).map(([v, label]) => <button key={label} type="button" aria-pressed={steps === v} onClick={() => setSteps(v)} className={`h-8 rounded-full px-3 text-label font-medium ${steps === v ? 'bg-surface text-ink shadow-[inset_0_0_0_1px_var(--rule)]' : 'text-haze hover:bg-raised hover:text-ink'}`}>{label}</button>)}
            </div>
            {steps ? <GraphCanvas graph={source.graph} slug={slug} height="calc(100dvh - 190px)" onOpenItem={setOpenItem} /> : <PegaMindMap slug={slug} graph={source.graph} height="calc(100dvh - 130px)" onOpenItem={setOpenItem} />}
          </>
        )
        : <ReqGraphView slug={slug} height="calc(100dvh - 300px)" pageLink={false} sideDetails />}
      {openItem && <PegaItemPanel slug={slug} itemId={openItem} onClose={() => setOpenItem(null)} />}
    </div>
  );
}
