import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** The place in the app's top bar, beside the logo, where the open page puts its title and details. */
export const PageHeaderSlot = createContext<HTMLElement | null>(null);

/** A page's title and details. Inside the app they sit in the top bar on the logo's line; on their own (a page shown without the bar) they stay at the top of the page. */
export function PageHeader({ children }: { children: ReactNode }) {
  const slot = useContext(PageHeaderSlot);
  return slot ? createPortal(children, slot) : <div className="flex flex-wrap items-center justify-between gap-4 border-b border-rule bg-surface px-4 py-3">{children}</div>;
}

/** A page title with its one-line explanation underneath, for the top bar. */
export function PageTitle({ title, info }: { title: string; info?: string }) {
  return (
    <div className="min-w-0">
      <h1 className="m-0 text-title font-semibold leading-tight">{title}</h1>
      {info && <p title={info} className="m-0 hidden truncate text-label text-haze md:block">{info}</p>}
    </div>
  );
}
