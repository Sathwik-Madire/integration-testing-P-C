import { ExternalLink, Maximize2, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import { formatSize } from '../lib/format';
import { NO_PREVIEW, PREVIEW_TEXT_CAP, type PreviewKind, typeWord } from '../lib/preview';
import { secondary } from '../lib/ui';

/** Each zoom step, and how far in and out the picture can go. */
const ZOOM_STEP = 1.25;
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 8;
const clampZoom = (zoom: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));

/** The page behind a modal window must not scroll. The scrolling parts are the page itself and Studio's main area. */
function useScrollLock() {
  useEffect(() => {
    const targets = [document.body, document.getElementById('main')].filter((el): el is HTMLElement => el !== null);
    const before = targets.map((el) => el.style.overflow);
    targets.forEach((el) => { el.style.overflow = 'hidden'; });
    return () => targets.forEach((el, i) => { el.style.overflow = before[i]; });
  }, []);
}

interface Props {
  file: File;
  kind: PreviewKind;
  /** The object URL of the picture or PDF; null for text and for a file that cannot be shown. */
  url: string | null;
  text: { text: string; cut: boolean } | null;
  onClose: () => void;
}

const control = `${secondary} inline-flex items-center gap-1.5`;

/** The same preview as the small panel, in a large window of its own, with zoom and a way to move around for a picture. */
export function PreviewDialog({ file, kind, url, text, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const titleId = useId();
  // 'fit' shows the whole picture in the window; a number is a share of its real size.
  const [zoom, setZoom] = useState<'fit' | number>('fit');
  const [natural, setNatural] = useState(0);
  useScrollLock();

  useEffect(() => {
    const el = dialog.current;
    if (el && !el.open) el.showModal();
    close.current?.focus();
  }, []);

  const loaded = natural > 0;
  /** From "fit" the next step starts at the size the picture is shown at now. */
  const current = () => (zoom !== 'fit' ? zoom : image.current && loaded && image.current.clientWidth > 0 ? image.current.clientWidth / natural : 1);
  const step = (factor: number) => setZoom(clampZoom(current() * factor));
  const readout = zoom === 'fit' ? 'Fit' : `${Math.round(zoom * 100)}%`;

  const startDrag = (e: PointerEvent<HTMLDivElement>) => {
    const el = pane.current;
    if (zoom === 'fit' || !el || e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
    el.setPointerCapture?.(e.pointerId);
  };
  const moveDrag = (e: PointerEvent<HTMLDivElement>) => {
    const el = pane.current;
    if (!drag.current || !el) return;
    el.scrollLeft = drag.current.left - (e.clientX - drag.current.x);
    el.scrollTop = drag.current.top - (e.clientY - drag.current.y);
  };
  const endDrag = () => {
    drag.current = null;
  };

  const openInNewWindow = () => {
    if (url) window.open(url, '_blank', 'noopener');
  };

  return (
    <dialog
      ref={dialog} aria-label={`Preview of ${file.name}`}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialog.current) onClose();
      }}
      className="m-auto h-[90dvh] max-h-none w-[92vw] max-w-none flex-col overflow-hidden rounded-[10px] border border-control bg-ground p-0 text-ink backdrop:bg-ink/50 open:flex max-sm:h-[100dvh] max-sm:w-[100vw] max-sm:rounded-none max-sm:border-0"
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3 max-sm:gap-x-2 max-sm:pb-2 sm:p-4">
        <div className="min-w-0 flex-1 basis-40">
          <h2 id={titleId} className="m-0 break-all text-section font-semibold max-sm:truncate">{file.name}</h2>
          <p className="m-0 mt-0.5 text-label text-haze">{typeWord(file.name)} · {formatSize(file.size)}</p>
        </div>
        {kind === 'image' && (
          <div role="group" aria-label="Zoom" className="flex flex-wrap items-center gap-2 max-sm:order-3 max-sm:basis-full">
            <button type="button" className={control} onClick={() => step(1 / ZOOM_STEP)} disabled={!loaded || (zoom !== 'fit' && zoom <= ZOOM_MIN)} aria-label="Zoom out">
              <ZoomOut size={15} aria-hidden="true" />
            </button>
            <span data-testid="zoom-readout" aria-live="polite" className="min-w-[3.25rem] text-center text-label tabular-nums">{readout}</span>
            <button type="button" className={control} onClick={() => step(ZOOM_STEP)} disabled={!loaded || (zoom !== 'fit' && zoom >= ZOOM_MAX)} aria-label="Zoom in">
              <ZoomIn size={15} aria-hidden="true" />
            </button>
            <button type="button" className={control} onClick={() => setZoom('fit')} disabled={!loaded} aria-pressed={zoom === 'fit'}>
              <Maximize2 size={14} aria-hidden="true" /> <span className="max-sm:sr-only">Fit to window</span>
            </button>
            <button type="button" className={secondary} onClick={() => setZoom(1)} disabled={!loaded} aria-pressed={zoom === 1}>Actual size</button>
          </div>
        )}
        {url && (kind === 'image' || kind === 'pdf') && (
          <button type="button" className={`${control} max-sm:order-1`} onClick={openInNewWindow}>
            <ExternalLink size={14} aria-hidden="true" /> <span className="max-sm:sr-only">Open in a new window</span>
          </button>
        )}
        <button ref={close} type="button" autoFocus className={`${control} max-sm:order-2`} onClick={onClose}>
          <X size={14} aria-hidden="true" /> Close
        </button>
      </header>

      <div className="min-h-0 flex-1 px-3 pb-3 sm:px-4 sm:pb-4">
        {kind === 'image' && url && (
          <div
            ref={pane} role="region" aria-label="Image, scroll to move around" tabIndex={0}
            onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}
            className={`h-full overflow-auto overscroll-contain rounded-[6px] bg-surface ${zoom === 'fit' ? '' : 'cursor-grab touch-none active:cursor-grabbing'}`}
          >
            {/* One picture element for every zoom, so changing the zoom never reloads it. */}
            <div className={zoom === 'fit' ? 'flex h-full w-full items-center justify-center' : 'flex min-h-full w-max min-w-full items-center justify-center'}>
              <img
                ref={image} src={url} alt={file.name} draggable={false} onLoad={(e) => setNatural(e.currentTarget.naturalWidth)}
                style={zoom === 'fit' ? undefined : { width: `${natural * zoom}px` }}
                className={zoom === 'fit' ? 'block max-h-full max-w-full select-none object-contain' : 'block max-w-none select-none'}
              />
            </div>
          </div>
        )}
        {kind === 'pdf' && url && <iframe src={url} title={file.name} className="block h-full w-full rounded-[6px] border-0 bg-surface" />}
        {kind === 'text' && (
          <div className="flex h-full min-h-0 flex-col">
            <pre
              tabIndex={0} aria-label={`Contents of ${file.name}`}
              className="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-[6px] bg-surface p-4 font-mono text-small text-ink"
            >{text?.text ?? ''}</pre>
            {text?.cut && <p className="m-0 mt-2 text-label text-haze">Showing the first {PREVIEW_TEXT_CAP / 1024} KB. The whole file is still checked and used.</p>}
          </div>
        )}
        {kind === 'unsupported' && <p className="m-0 max-w-prose text-haze">{NO_PREVIEW}</p>}
      </div>
    </dialog>
  );
}
