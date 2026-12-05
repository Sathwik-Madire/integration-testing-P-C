import { useCallback, useEffect, useId, useRef } from 'react';
import { resetSlice, useStored } from '../state/store';

/**
 * Which one file is being previewed. A second choice switches it, a click on the open file's Preview button, Esc or the Close
 * button closes it (focus returns to the button that opened it), and removing the file closes it. With a `storeKey` the open file is kept
 * with the page's draft, so leaving the page and coming back shows the same preview.
 */
export function usePreview(files: readonly File[], storeKey?: string) {
  const ownKey = `preview-local/${useId()}`;
  useEffect(() => (storeKey ? undefined : () => resetSlice(ownKey)), [storeKey, ownKey]);
  const [open, setOpen] = useStored<File | null>(storeKey ?? ownKey, null);
  const opener = useRef<HTMLElement | null>(null);

  const close = useCallback(() => {
    setOpen(null);
    if (opener.current?.isConnected) opener.current.focus();
  }, []);

  const toggle = useCallback((file: File, button: HTMLElement) => {
    opener.current = button;
    setOpen((current) => (current === file ? null : file));
  }, []);

  useEffect(() => {
    if (open && !files.includes(open)) setOpen(null);
  }, [files, open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);

  return { open, close, toggle };
}
