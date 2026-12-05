import { ChevronDown, ChevronRight } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BuildMap as BuildMapData, BuildMapElement } from '../../../../shared/types';
import type { DiagramViewer } from './DiagramCanvas';
import { Skeleton } from './Empty';
import { KIND_ICON, KIND_WORD, STATUS_ICON, STATUS_TONE, STATUS_WORD, WorkerCard } from './WorkerCard';

const DiagramCanvas = lazy(() => import('./DiagramCanvas'));

/** Added to the selected step's shape in the diagram; styled in index.css. */
export const SELECTED_MARKER = 'bm-selected';
const OVERLAY_TYPE = 'build-badge';

const hasBadge = (e: BuildMapElement) => e.implementation !== undefined && e.missingInDiagram !== true;

function Badge({ element, selected, onSelect }: { element: BuildMapElement; selected: boolean; onSelect: (e: HTMLElement) => void }) {
  const Kind = KIND_ICON[element.kind];
  const Status = STATUS_ICON[element.tests.status];
  const label = element.implementation!.label;
  const word = STATUS_WORD[element.tests.status];
  return (
    <button
      type="button" aria-pressed={selected} aria-label={`${element.name}: ${label}. Tests: ${word}`} title={`${label}. Tests: ${word}`}
      onClick={(e) => onSelect(e.currentTarget)}
      className={`relative inline-flex max-w-[12rem] items-center hover:z-10 focus-visible:z-10 gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-small transition-colors ${selected ? 'z-20 border-plate-ink bg-plate-ink text-plate' : 'border-plate-haze bg-plate text-plate-ink hover:bg-plate-rule'}`}
    >
      <Kind size={12} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 truncate">{label}</span>
      <span className={`inline-flex shrink-0 items-center gap-1 font-semibold ${selected ? 'text-plate' : STATUS_TONE[element.tests.status]}`}>
        <Status size={12} aria-hidden="true" />
        {word}
      </span>
    </button>
  );
}

function ListItem({ element, selected, onSelect }: { element: BuildMapElement; selected: boolean; onSelect: (e: HTMLElement) => void }) {
  const Kind = KIND_ICON[element.kind];
  const Status = STATUS_ICON[element.tests.status];
  return (
    <li className="border-b border-plate-rule">
      <button
        type="button" aria-pressed={selected} onClick={(e) => onSelect(e.currentTarget)}
        className={`flex w-full items-center gap-3 px-2 py-1.5 text-left text-body transition-colors hover:bg-plate-rule ${selected ? 'bg-plate-rule font-semibold' : ''}`}
      >
        <Kind size={15} aria-hidden="true" className="shrink-0 text-plate-haze" />
        <span className="min-w-0 flex-1 break-words">
          {element.name}
          {element.implementation && <span className="font-normal text-plate-haze">{`, ${element.implementation.label}`}</span>}
        </span>
        <span className={`inline-flex shrink-0 items-center gap-1 text-label font-semibold ${STATUS_TONE[element.tests.status]}`}>
          <Status size={14} aria-hidden="true" />
          {STATUS_WORD[element.tests.status]}
        </span>
        <span className="sr-only">{KIND_WORD[element.kind]}</span>
      </button>
    </li>
  );
}

/**
 * The process diagram with a badge under every step that has something built for it. A badge or a list entry opens
 * that step's card. The list holds the same steps, so nothing here needs a mouse.
 */
export function BuildMap({ slug, map, initialSelectedId, onInitialSelectedHandled }: {
  slug: string;
  map: BuildMapData;
  /** A step to open once, for example when the reader came from a table that the step uses. */
  initialSelectedId?: string | null;
  /** Called after the pending step was taken up (or found missing), so the caller can forget it. */
  onInitialSelectedHandled?: () => void;
}) {
  const [viewer, setViewer] = useState<DiagramViewer | null>(null);
  const [hosts, setHosts] = useState<{ id: string; host: HTMLElement }[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // The step's details sit below the list, behind an arrow; picking a step opens them.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const card = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const listId = useId();
  const missingId = useId();
  const detailsId = useId();
  const detailsPanelId = useId();

  const implemented = useMemo(() => map.elements.filter((e) => e.implementation !== undefined && e.missingInDiagram !== true), [map.elements]);
  const missing = useMemo(() => map.elements.filter((e) => e.missingInDiagram === true), [map.elements]);
  const selected = map.elements.find((e) => e.id === selectedId) ?? null;

  const select = useCallback((id: string, from: HTMLElement) => {
    opener.current = from;
    setSelectedId(id);
    setDetailsOpen(true);
  }, []);
  const close = () => {
    setSelectedId(null);
    setDetailsOpen(false);
    const back = opener.current;
    queueMicrotask(() => back?.isConnected && back.focus());
  };

  // A step asked for from outside opens once; an id the map does not know is dropped.
  useEffect(() => {
    if (!initialSelectedId) return;
    if (map.elements.some((e) => e.id === initialSelectedId)) {
      setSelectedId(initialSelectedId);
      setDetailsOpen(true);
    }
    onInitialSelectedHandled?.();
  }, [initialSelectedId, map.elements, onInitialSelectedHandled]);

  // A badge is an HTML overlay anchored under its task; React draws into it through a portal.
  useEffect(() => {
    if (viewer === null) return;
    const overlays = viewer.get('overlays');
    const registry = viewer.get('elementRegistry');
    const added: string[] = [];
    const made: { id: string; host: HTMLElement }[] = [];
    for (const element of map.elements.filter(hasBadge)) {
      if (!registry.get(element.id)) continue;
      const host = document.createElement('div');
      added.push(overlays.add(element.id, OVERLAY_TYPE, { position: { bottom: -26, left: 0 }, html: host, scale: { min: 0.85, max: 1.25 } }));
      made.push({ id: element.id, host });
    }
    setHosts(made);
    return () => {
      for (const id of added) overlays.remove(id);
      setHosts([]);
    };
  }, [viewer, map.elements]);

  useEffect(() => {
    if (viewer === null || selectedId === null) return;
    const canvas = viewer.get('canvas');
    if (!viewer.get('elementRegistry').get(selectedId)) return;
    canvas.addMarker(selectedId, SELECTED_MARKER);
    return () => canvas.removeMarker(selectedId, SELECTED_MARKER);
  }, [viewer, selectedId]);

  useEffect(() => {
    if (selectedId !== null && detailsOpen) card.current?.focus();
  }, [selectedId, detailsOpen]);

  const byId = new Map(map.elements.map((e) => [e.id, e]));
  return (
    <div className="bm-frame space-y-5">
      {map.notes.length > 0 && (
        <div role="status" className="space-y-1">
          {map.notes.map((note) => <p key={note} className="m-0 text-label text-plate-haze">{note}</p>)}
        </div>
      )}
      <div className="min-w-0">
        <Suspense fallback={<Skeleton />}>
          <DiagramCanvas slug={slug} path={map.diagramPath!} onReady={setViewer} badges={false} />
        </Suspense>
        {hosts.map(({ id, host }) => {
          const element = byId.get(id)!;
          return createPortal(<Badge element={element} selected={selectedId === id} onSelect={(from) => select(id, from)} />, host, id);
        })}
      </div>

      {implemented.length > 0 && (
        <section aria-labelledby={listId}>
          <h3 id={listId} className="m-0 text-section font-semibold">Steps with something built <span className="font-normal text-plate-haze">({implemented.length})</span></h3>
          <ul aria-label="Steps with something built" className="m-0 mt-2 grid list-none gap-x-6 p-0 md:grid-cols-2">
            {implemented.map((e) => <ListItem key={e.id} element={e} selected={selectedId === e.id} onSelect={(from) => select(e.id, from)} />)}
          </ul>
        </section>
      )}
      {missing.length > 0 && (
        <section aria-labelledby={missingId}>
          <h3 id={missingId} className="m-0 text-section font-semibold">Not in the diagram <span className="font-normal text-plate-haze">({missing.length})</span></h3>
          <p className="m-0 mt-1 text-label text-plate-haze">The design names these steps, but the diagram no longer has them.</p>
          <ul aria-label="Steps not in the diagram" className="m-0 mt-2 grid list-none gap-x-6 p-0 md:grid-cols-2">
            {missing.map((e) => <ListItem key={e.id} element={e} selected={selectedId === e.id} onSelect={(from) => select(e.id, from)} />)}
          </ul>
        </section>
      )}

      <section aria-labelledby={detailsId} className="border-t border-plate-rule pt-3">
        <h3 id={detailsId} className="m-0">
          <button
            type="button" aria-expanded={detailsOpen} aria-controls={detailsPanelId} onClick={() => setDetailsOpen((open) => !open)}
            className="flex w-full items-center gap-2 rounded-[6px] py-1.5 text-left text-section font-semibold hover:bg-plate-rule"
          >
            {detailsOpen ? <ChevronDown size={18} aria-hidden="true" /> : <ChevronRight size={18} aria-hidden="true" />}
            <span>{selected ? `Details: ${selected.name}` : 'Step details'}</span>
          </button>
        </h3>
        <div id={detailsPanelId} hidden={!detailsOpen} className="mt-2">
          {selected ? (
            <WorkerCard ref={card} key={selected.id} slug={slug} element={selected} scenarios={map.scenarios} onClose={close} />
          ) : (
            <p className="m-0 text-label text-plate-haze">
              {implemented.length > 0 ? 'Select a step to see what was built for it: how it works, what it reads and writes, and how it was tested.' : 'Nothing is linked to a step in the diagram yet.'}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
