import { cloneElement, useId, type MouseEvent, type ReactElement } from 'react';
import { ADMIN_ONLY_REASON, useAccess, type AccessAction } from '../hooks/useAccess';

interface Props {
  action: AccessAction;
  /** The one button (or link-like control) to hold back. */
  children: ReactElement<{ className?: string; onClick?: (e: MouseEvent<HTMLElement>) => void }>;
  /** What to say instead of the usual reason. */
  reason?: string;
}

/**
 * Lets an administrator use a control as it is. For anyone else the control stays where it is, marked unavailable (aria-disabled, so the keyboard still reaches it),
 * does nothing when used, and says why on hover and on keyboard focus. The page only shows this; Studio's server refuses the request itself.
 */
export function NeedsAdmin({ action, children, reason = ADMIN_ONLY_REASON }: Props) {
  const { can } = useAccess();
  const tip = useId();
  if (can(action)) return children;
  const held = cloneElement(children, {
    'aria-disabled': true,
    'aria-describedby': tip,
    className: `${children.props.className ?? ''} cursor-not-allowed opacity-60`,
    onClick: (e: MouseEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
    },
  } as Record<string, unknown>);
  return (
    <span className="group relative inline-flex">
      {held}
      <span id={tip} role="tooltip" className="pointer-events-none absolute left-0 top-full z-30 mt-1 hidden w-max max-w-[16rem] rounded-[8px] border border-rule bg-surface px-3 py-1.5 text-label text-ink shadow-md group-focus-within:block group-hover:block">
        {reason}
      </span>
    </span>
  );
}
