import { useEffect, useId, useRef, type ReactNode } from 'react';
import { primary, secondary } from '../lib/ui';

interface Props {
  open: boolean;
  title: string;
  confirmLabel: string;
  cancelLabel: string;
  working?: boolean;
  /** Keeps the confirm button off until the person has made the choice the dialog asks for. */
  confirmDisabled?: boolean;
  /** The confirm button is the plain forward action, not the warning colour used for something that cannot be undone. */
  affirmative?: boolean;
  /** A dialog with several questions gets more width, and scrolls inside the window when it is taller than the screen. */
  wide?: boolean;
  workingLabel?: string;
  /** A third choice between cancelling and confirming, e.g. "No, keep a backup": Esc and a click outside still only cancel. */
  alternativeLabel?: string;
  onAlternative?: () => void;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}

/** A confirmation the person must answer, on the browser's own modal dialog: focus is held inside it and Esc cancels. */
export function ConfirmDialog({ open, title, confirmLabel, cancelLabel, working = false, confirmDisabled = false, affirmative = false, wide = false, workingLabel = 'Working…', alternativeLabel, onAlternative, error = null, onConfirm, onCancel, children }: Props) {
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
      ref={dialog} aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        if (!working) onCancel();
      }}
      onClick={(e) => {
        if (e.target === dialog.current && !working) onCancel();
      }}
      className={`${wide ? 'w-[min(52rem,calc(100%-2rem))] max-h-[calc(100dvh-2rem)] overflow-y-auto' : (alternativeLabel ? 'w-[min(36rem,calc(100%-2rem))] max-h-[calc(100dvh-2rem)] overflow-y-auto' : 'w-[min(28rem,calc(100%-2rem))] max-h-[calc(100dvh-2rem)] overflow-y-auto')} m-auto rounded-[10px] border border-control bg-ground p-0 text-ink backdrop:bg-ink/40`}
    >
      <div className="p-5">
        <h2 id={titleId} className="m-0 text-section font-semibold">{title}</h2>
        <div className="mt-2 text-haze">{children}</div>
        {error && <p role="alert" className="m-0 mt-3 text-reef">{error}</p>}
        <div className="mt-5 flex flex-wrap justify-end gap-2 [&>button]:whitespace-nowrap">
          <button type="button" className={secondary} onClick={onCancel} disabled={working} autoFocus>{cancelLabel}</button>
          {alternativeLabel && onAlternative && <button type="button" className={secondary} onClick={onAlternative} disabled={working}>{alternativeLabel}</button>}
          <button
            type="button" onClick={onConfirm} disabled={working || confirmDisabled}
            className={affirmative ? primary : 'h-[34px] rounded-full bg-reef px-4 text-label font-semibold text-course-ink transition-colors hover:bg-ink disabled:cursor-not-allowed disabled:opacity-60'}
          >
            {working ? workingLabel : confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}
