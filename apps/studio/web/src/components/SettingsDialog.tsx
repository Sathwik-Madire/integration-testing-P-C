import { useEffect, useId, useRef } from 'react';
import { secondary } from '../lib/ui';
import { RequiredEnvPanel } from './RequiredEnvPanel';

/** The settings this project needs from the person, as a side drawer over the project, on the browser's own modal dialog: focus is held inside and Esc closes it. */
export function SettingsDialog({ slug, open, onClose, refreshKey }: { slug: string; open: boolean; onClose: () => void; refreshKey?: unknown }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  return (
    <dialog
      ref={dialog} aria-labelledby={titleId} onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === dialog.current) onClose(); }}
      className="m-0 ml-auto h-dvh max-h-dvh w-[min(46rem,100%)] overflow-y-auto border-l border-control bg-ground p-0 text-ink backdrop:bg-ink/40"
    >
      {open && (
        <div className="p-5">
          <div className="mb-4 flex items-center justify-between gap-4">
            <h2 id={titleId} className="m-0 text-section font-semibold">Environment variables</h2>
            <button type="button" className={secondary} onClick={onClose}>Close</button>
          </div>
          <RequiredEnvPanel slug={slug} refreshKey={refreshKey} embedded />
        </div>
      )}
    </dialog>
  );
}
