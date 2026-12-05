import { CircleAlert, CircleCheck } from 'lucide-react';
import type { KeyState } from '../../../shared/types';

/** The badge: where a key's name stands. Shape and words, never colour alone. */
export function KeyBadge({ state }: { state: KeyState | undefined }) {
  if (state === undefined) return null;
  if (state === 'found') return <span className="inline-flex items-center gap-1.5 text-label text-buoy"><CircleCheck size={15} aria-hidden="true" /> Key found on this computer</span>;
  if (state === 'restart') return <span className="inline-flex items-center gap-1.5 text-label text-lantern"><CircleAlert size={15} aria-hidden="true" /> Key set, restart needed</span>;
  return <span className="inline-flex items-center gap-1.5 text-label text-lantern"><CircleAlert size={15} aria-hidden="true" /> Key not found on this computer</span>;
}
