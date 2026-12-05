import { X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useText } from '../../hooks/useText';
import { findDecision, pickDecision, readDecisions } from '../../lib/dmn';
import { Skeleton } from './Empty';

export type DmnMode = 'table' | 'expression';

/** The words on the button that opens a decision, and on the drawer it opens. */
export const DMN_ACTION: Record<DmnMode, string> = { table: 'Show table', expression: 'Show decision' };

const COULD_NOT_SHOW = 'This decision table could not be shown.';

/** dmn-js and its styles load here, on first use, so they stay out of the main bundle. */
async function loadViewer() {
  const [{ default: Viewer }] = await Promise.all([
    import('dmn-js/lib/Viewer'),
    import('dmn-js/dist/assets/diagram-js.css'),
    import('dmn-js/dist/assets/dmn-js-shared.css'),
    import('dmn-js/dist/assets/dmn-js-drd.css'),
    import('dmn-js/dist/assets/dmn-js-decision-table.css'),
    import('dmn-js/dist/assets/dmn-js-decision-table-controls.css'),
  ]);
  return Viewer;
}

/** The decision table as dmn-js draws it: read-only, with the title, hit policy, columns, rules and annotations from the file. */
export function Table({ xml, decision, onProblem }: { xml: string; decision: string | undefined; onProblem: () => void }) {
  const container = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    let current = true;
    let destroy: (() => void) | null = null;
    setDrawn(false);
    (async () => {
      const Viewer = await loadViewer();
      if (!current || !container.current) return;
      const viewer = new Viewer({ container: container.current });
      destroy = () => viewer.destroy();
      await viewer.importXML(xml, { open: false });
      const views = viewer.getViews().filter((v) => v.type === 'decisionTable' || v.type === 'literalExpression');
      const view = pickDecision(views.map((v) => ({ id: v.element.id, name: v.element.name, view: v })), decision)?.view;
      if (!view) throw new Error('no decision');
      await viewer.open(view);
      if (current) setDrawn(true);
    })().catch(() => current && onProblem());
    return () => {
      current = false;
      destroy?.();
    };
  }, [xml, decision]);
  return (
    <>
      {!drawn && <Skeleton />}
      <div ref={container} className="dmn-viewer" />
    </>
  );
}

/** A decision that is one expression, not a table: its text, as written in the file. */
export function Expression({ name, text }: { name: string; text: string }) {
  return (
    <div>
      <h3 className="m-0 text-section font-semibold">{name}</h3>
      <pre tabIndex={0} aria-label={`Expression of ${name}`} className="m-0 mt-3 whitespace-pre-wrap break-words border border-plate-rule bg-white p-3 font-mono text-small text-plate-ink">{text}</pre>
    </div>
  );
}

/**
 * Where a decision opens: a drawer from the right that reads the project's own .dmn file and draws the decision, as a
 * table in the dmn-js viewer, or as plain text when the decision is a single expression. Behaves like the code drawer.
 */
export function DmnDrawer({ slug, path, decision, mode, onClose }: { slug: string; path: string; decision?: string; mode: DmnMode; onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null);
  const loaded = useText(slug, path);
  const [problem, setProblem] = useState(false);
  const picked = useMemo(() => {
    if (loaded.state !== 'ready') return undefined;
    return findDecision(readDecisions(loaded.text), decision);
  }, [loaded, decision]);
  useEffect(() => {
    close.current?.focus();
  }, []);

  let body;
  if (loaded.state === 'loading') body = <Skeleton />;
  else if (loaded.state === 'error') body = <p role="alert" className="m-0 py-6">{loaded.message}</p>;
  else if (picked === undefined || picked.kind === 'other' || problem) body = <p role="alert" className="m-0 py-6">{COULD_NOT_SHOW}</p>;
  else if (picked.kind === 'expression') body = <Expression name={picked.name} text={picked.text ?? ''} />;
  else body = <Table xml={loaded.text} decision={picked.id || picked.name} onProblem={() => setProblem(true)} />;

  return (
    <div
      role="dialog" aria-label={DMN_ACTION[mode]}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
      className="fixed inset-y-0 right-0 z-[200] flex w-[min(60rem,100%)] flex-col border-l border-plate-rule bg-plate text-plate-ink"
    >
      <div className="flex items-center justify-between border-b border-plate-rule px-3 py-1.5">
        <p className="m-0 text-label font-semibold">{DMN_ACTION[mode]}</p>
        <button ref={close} type="button" aria-label="Close" onClick={onClose} className="grid size-7 place-items-center rounded-[6px] text-plate-haze hover:bg-plate-rule hover:text-plate-ink">
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-4">{body}</div>
    </div>
  );
}
