import { CircleUser, LogOut } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useAccess } from '../hooks/useAccess';

/** Who is signed in, in plain words, and the way to sign out. Shown only inside the sign-in gate. */
export function UserMenu() {
  const { user, roleLabel, signOut } = useAccess();
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useId();

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', key);
    };
  }, [open]);

  if (!user) return null;
  const who = user.name?.trim() || user.username;

  return (
    <div ref={root} className="relative shrink-0">
      <button
        ref={button} type="button" aria-expanded={open} aria-controls={panel} aria-label={`${who}, ${roleLabel}. Account menu`}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex h-9 max-w-[14rem] items-center gap-2 rounded-full px-2 text-label font-medium text-haze transition-colors hover:bg-raised hover:text-ink sm:px-3"
      >
        <CircleUser size={18} aria-hidden="true" className="shrink-0" />
        <span className="hidden min-w-0 truncate md:inline">{who}</span>
        <span className="hidden shrink-0 rounded-full border border-rule px-2 py-0.5 text-[0.6875rem] leading-none text-ink lg:inline">{roleLabel}</span>
      </button>
      {open && (
        <div id={panel} role="group" aria-label="Account" className="absolute right-0 top-full z-50 mt-2 w-64 max-w-[calc(100vw-1.5rem)] rounded-[12px] border border-rule bg-surface p-3 shadow-lg">
          <p className="m-0 text-body font-semibold text-ink [overflow-wrap:anywhere]">{who}</p>
          {user.email && <p className="m-0 text-label text-haze [overflow-wrap:anywhere]">{user.email}</p>}
          <p className="m-0 mt-1 text-label text-ink">Role: {roleLabel}</p>
          <button
            type="button" disabled={leaving}
            onClick={() => {
              setLeaving(true);
              void signOut();
            }}
            className="mt-3 inline-flex h-11 w-full items-center justify-center gap-2 rounded-full border border-control px-4 text-label text-ink transition hover:border-ink hover:bg-raised disabled:cursor-not-allowed disabled:text-haze sm:h-[34px]"
          >
            <LogOut size={15} aria-hidden="true" /> {leaving ? 'Signing out…' : 'Sign out'}
          </button>
        </div>
      )}
    </div>
  );
}
