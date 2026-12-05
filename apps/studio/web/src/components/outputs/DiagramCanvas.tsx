import NavigatedViewer from 'bpmn-js/lib/NavigatedViewer';
import 'bpmn-js/dist/assets/diagram-js.css';
import 'bpmn-js/dist/assets/bpmn-js.css';
import { useEffect, useRef, useState } from 'react';
import { addBadges } from '../../../../../../.claude/skills/view-process/scripts/viewer/implementation-badges.mjs';
import { api } from '../../api/client';
import { useText } from '../../hooks/useText';
import { hasDrawing } from '../../lib/bpmnDrawing';
import TemplateIconRenderer from '../../lib/templateIcons';
import { Skeleton } from './Empty';

/** What a caller may draw on top of the diagram once it is shown: bpmn-js's own overlays, canvas markers and element lookup. */
export type DiagramViewer = NavigatedViewer;

/**
 * The BPMN diagram, drawn by bpmn-js. Loaded on demand because it is large. `badges` (on by default) draws the small "how it runs" label under each Camunda 7 step;
 * the build map turns it off because it draws its own badge there. `onReady` gets the viewer once the diagram
 * is drawn (and null when it goes away), so a view can add overlays and markers without a second diagram component.
 */
export default function DiagramCanvas({ slug, path, onReady, tall = false, badges = true }: { slug: string; path: string; onReady?: (viewer: DiagramViewer | null) => void; tall?: boolean; badges?: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<NavigatedViewer | null>(null);
  const loaded = useText(slug, path);
  const [problem, setProblem] = useState<string | null>(null);
  // How each Camunda 7 step runs (connector, delegate, external task): a small badge under it, and the kinds that occur named below the buttons.
  const [legend, setLegend] = useState<string[]>([]);

  // A process whose steps are written but which has no diagram has nothing to draw: say so instead of showing an empty page.
  const drawable = loaded.state !== 'ready' || hasDrawing(loaded.text);
  useEffect(() => {
    if (loaded.state !== 'ready' || !drawable || !container.current) return;
    const viewer = new NavigatedViewer({ container: container.current, additionalModules: [TemplateIconRenderer] });
    viewerRef.current = viewer;
    let current = true;
    setProblem(null);
    viewer
      .importXML(loaded.text)
      .then(() => {
        if (!current) return;
        viewer.get('canvas').zoom('fit-viewport');
        onReady?.(viewer);
        // The badges are an extra: a diagram without them is still drawn.
        if (badges) api.implementationBadges().then((vocabulary) => {
          if (!current) return;
          setLegend(addBadges(viewer, loaded.text, vocabulary, (item) => {
            const badge = document.createElement('span');
            badge.className = 'impl-badge';
            // The glyph is the option's own SVG from configuration/connector-options.json; the words go in as text, never as markup.
            const glyph = item.icon ? new DOMParser().parseFromString(item.icon, 'image/svg+xml').documentElement : null;
            if (glyph?.localName === 'svg') badge.append(document.importNode(glyph, true));
            badge.append(item.label);
            badge.title = item.name ? `${item.name}: ${item.label}` : item.label;
            return badge;
          }));
        }).catch(() => undefined);
      })
      .catch(() => current && setProblem('This diagram could not be drawn. Ask your coding agent to check it.'));
    return () => {
      current = false;
      onReady?.(null);
      viewerRef.current = null;
      viewer.destroy();
    };
  }, [loaded]);

  if (loaded.state === 'loading') return <Skeleton />;
  if (loaded.state === 'error') return <p role="alert" className="m-0 py-6 text-plate-ink">{loaded.message}</p>;
  if (!drawable) return <p role="status" className="m-0 py-6 text-plate-ink">This process has no diagram yet. Its steps are written, but not where they sit on the page, so there is nothing to draw. The process design is not finished: ask your coding agent to finish the process design.</p>;
  const zoom = (by: 1 | -1 | 'fit') => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    if (by === 'fit') viewer.get('canvas').zoom('fit-viewport');
    else viewer.get('zoomScroll').stepZoom(by);
  };
  const button = 'h-[34px] shrink-0 whitespace-nowrap rounded-[10px] border border-plate-haze px-3 text-label text-plate-ink hover:bg-plate-rule';
  return (
    <>
      <div className="mb-2 flex flex-wrap gap-2">
        <button type="button" className={button} onClick={() => zoom(1)}>Zoom in</button>
        <button type="button" className={button} onClick={() => zoom(-1)}>Zoom out</button>
        <button type="button" className={button} onClick={() => zoom('fit')}>Fit to view</button>
      </div>
      {legend.length > 0 && <p className="m-0 mb-2 text-label text-plate-haze">{`The small label under a step shows how it runs: ${legend.join(', ')}.`}</p>}
      {problem && <p role="alert" className="m-0 py-3 text-plate-ink">{problem}</p>}
      <div ref={container} role="img" aria-label="Process diagram. Use the buttons above to zoom, or drag to move around." className={`${tall ? 'h-[calc(100dvh-11rem)]' : 'h-[max(22rem,calc(100dvh-20rem))]'} w-full`} />
    </>
  );
}
