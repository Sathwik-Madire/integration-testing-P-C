import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { secondary } from '../lib/ui';

export interface StudioMenuItem {
  id: string;
  label: string;
  /** How many things in this item still need the person (a choice, a setting); shown as a badge, and as text in the menu. */
  waiting?: number;
  /** What the waiting count means, read out with the number ("choices waiting", "still needed"). */
  waitingNote?: string;
  onSelect: () => void;
}

const badge = 'flex h-5 min-w-5 items-center justify-center rounded-full bg-lantern px-1 text-label font-semibold leading-none text-course-ink';

/**
 * One "Studio requirements" button that holds everything Studio itself needs from the person for this project: the database,
 * the environment variables and the connector choices. What is still missing shows as a count on the button and beside each item,
 * so nothing Studio needs is buried in the chat.
 */
export function StudioMenu({ items }: { items: StudioMenuItem[] }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const total = items.reduce((sum, i) => sum + (i.waiting ?? 0), 0);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (root.current && !root.current.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', escape); };
  }, [open]);

  return (
    <div ref={root} className="relative">
      <button
        type="button" className={`${secondary} relative inline-flex items-center gap-1.5`}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
        aria-label={total > 0 ? `Studio requirements, ${total} still needed` : 'Studio requirements'}
        onClick={() => setOpen((o) => !o)}
      >
        Studio requirements
        <ChevronDown size={14} aria-hidden="true" />
        {total > 0 && <span data-testid="studio-badge" aria-hidden="true" className={`${badge} absolute -right-2 -top-2`}>{total}</span>}
      </button>
      {open && (
        <div id={menuId} role="menu" aria-label="Studio requirements" className="absolute right-0 z-50 mt-2 min-w-64 rounded-xl border border-rule bg-surface p-1 shadow-lg">
          {items.map((item) => (
            <button
              key={item.id} type="button" role="menuitem"
              className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-label text-ink hover:bg-raised"
              onClick={() => { setOpen(false); item.onSelect(); }}
            >
              <span>{item.label}</span>
              {(item.waiting ?? 0) > 0 && <span data-testid={`${item.id}-badge`} aria-label={`${item.waiting} ${item.waitingNote ?? 'waiting'}`} className={badge}>{item.waiting}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
