import { useEffect, useState } from 'react';

/** Copies `text` to the clipboard on demand. `copied` is true for a moment afterwards so a button can say so. */
export function useCopy(text: string): [copied: boolean, copy: () => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return [copied, () => void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => undefined)];
}
