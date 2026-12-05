import { useState } from "react";
import { LIST_STEP } from "../config.js";

export function ErrorNote({ error, retry }) {
  if (!error) return null;
  return (
    <div className="note note-error" role="alert">
      <p>{error.message}</p>
      {retry && <button type="button" className="secondary" onClick={retry}>Try again</button>}
    </div>
  );
}

export const Loading = ({ what = "Loading" }) => <p className="loading" role="status">{what}...</p>;

const STATE_LABELS = { idle: "Not run", queued: "Waiting", running: "Running", done: "Done", failed: "Failed", cancelled: "Cancelled" };

export const StateBadge = ({ state }) => <span className={`badge state-${state}`}>{STATE_LABELS[state] ?? state}</span>;

/** Term and description pairs; empty values are left out. */
export function Facts({ items }) {
  const shown = items.filter(([, value]) => value !== null && value !== undefined && value !== "" && value !== false);
  if (!shown.length) return null;
  return (
    <dl className="facts">
      {shown.map(([term, value]) => (
        <div key={term}>
          <dt>{term}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A long list drawn a part at a time. */
export function useMore(items, step = LIST_STEP) {
  const [count, setCount] = useState(step);
  const rest = items.length - count;
  const button = rest > 0 && (
    <button type="button" className="secondary more" onClick={() => setCount(count + step)}>
      Show {Math.min(step, rest)} more ({rest} not shown)
    </button>
  );
  return [items.slice(0, count), button];
}

/** A wide table scrolls on its own, and can be scrolled with the keyboard. */
export const Scroll = ({ label, children }) => (
  <div className="scroll" role="region" aria-label={label} tabIndex={0}>{children}</div>
);

/** A disclosure whose content is only built once it is opened. */
export function Disclosure({ summary, initiallyOpen = false, className, children }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details className={className} open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{summary}</summary>
      {open && <div className="details-body">{children()}</div>}
    </details>
  );
}
