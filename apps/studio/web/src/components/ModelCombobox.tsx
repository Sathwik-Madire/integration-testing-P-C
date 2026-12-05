import { ChevronDown } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type { ModelInfo } from '../../../shared/types';
import { field } from '../lib/ui';
import { inputTokensText, ORDER_NOTE, outputTokensText } from '../lib/tokens';

interface Props {
  id: string;
  value: string;
  onChange: (model: string) => void;
  /** The models the provider offers, cheapest first; empty until they are listed. Any other text can still be typed. */
  models: ModelInfo[];
  loading: boolean;
  error: string | null;
  /** Said under the field when there is nothing to list yet, for example why. */
  hint?: string;
  className?: string;
}

/**
 * The model field: a text box that is also a searchable list of the models the provider offers. Typing narrows the list
 * (any part of a name, any case), the arrow keys and Enter or a click choose, Escape closes it, and a model that is not
 * listed can still be typed.
 */
export function ModelCombobox({ id, value, onChange, models, loading, error, hint, className = '' }: Props) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // The list is whole when it opens, whatever the field already holds, and narrows only as the person types.
  const [narrowing, setNarrowing] = useState(false);

  const shown = useMemo(() => {
    const query = value.trim().toLowerCase();
    return narrowing && query !== '' ? models.filter((m) => m.id.toLowerCase().includes(query)) : models;
  }, [models, value, narrowing]);
  const expanded = open && shown.length > 0;

  function choose(model: string) {
    onChange(model);
    setOpen(false);
    setActive(-1);
    setNarrowing(false);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (shown.length === 0) return;
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setOpen(true);
      setActive(open ? (active + step + shown.length) % shown.length : step === 1 ? 0 : shown.length - 1);
    } else if (e.key === 'Enter' && expanded && active >= 0) {
      e.preventDefault();
      choose(shown[active].id);
    } else if (e.key === 'Escape' && expanded) {
      // Closing the list is all Escape does here; a dialog around it stays open.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setActive(-1);
    }
  }

  const status = loading ? 'Loading models…' : error ?? (models.length > 0 ? `${models.length} ${models.length === 1 ? 'model' : 'models'} available. ${ORDER_NOTE}` : hint ?? null);

  return (
    <div className="relative">
      <div className="relative">
        <input
          id={id} type="text" role="combobox" aria-autocomplete="list" aria-expanded={expanded} aria-controls={listId}
          aria-activedescendant={expanded && active >= 0 ? `${listId}-${active}` : undefined} aria-describedby={`${id}-status`}
          value={value} spellCheck={false} autoComplete="off"
          onChange={(e) => { onChange(e.target.value); setOpen(true); setActive(-1); setNarrowing(true); }}
          onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onBlur={() => { setOpen(false); setActive(-1); setNarrowing(false); }} onKeyDown={onKeyDown}
          className={`${field} ${models.length > 0 ? 'pr-9' : ''} ${className}`}
        />
        {models.length > 0 && (
          <ChevronDown size={16} aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-haze" />
        )}
      </div>
      {expanded && (
        <ul id={listId} role="listbox" aria-label="Models" className="absolute left-0 z-20 m-0 mt-1 max-h-60 w-full min-w-[16rem] list-none overflow-y-auto rounded-[10px] border border-control bg-surface p-0 shadow-lg">
          {shown.map((m, i) => (
            <li
              key={m.id} id={`${listId}-${i}`} role="option" aria-selected={m.id === value}
              // The field must keep focus, so the list reacts to the press, before a blur could close it.
              onMouseDown={(e) => { e.preventDefault(); choose(m.id); }} onMouseEnter={() => setActive(i)}
              className={`cursor-pointer px-3 py-2 ${i === active ? 'bg-raised' : ''} ${m.id === value ? 'font-semibold' : ''}`}
            >
              <span className="block break-all font-mono text-[0.85em] text-ink">{m.id}</span>
              <span className="flex flex-wrap gap-x-4 text-small font-normal text-haze">
                <span>{inputTokensText(m)}</span>
                <span>{outputTokensText(m)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <p id={`${id}-status`} role={error ? 'alert' : 'status'} aria-live="polite" className={`m-0 mt-1 text-small ${error ? 'text-reef' : 'text-haze'} ${status ? '' : 'sr-only'}`}>{status}</p>
    </div>
  );
}
