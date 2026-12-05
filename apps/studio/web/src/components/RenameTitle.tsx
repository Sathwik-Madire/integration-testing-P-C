import { Check, Pencil, X } from 'lucide-react';
import { useId, useState } from 'react';
import { api } from '../api/client';
import { invalidateQuery } from '../state/query';
import { PROJECTS_KEY } from '../hooks/useProjects';
import { field, secondary } from '../lib/ui';

const MAX = 120;

interface Props {
  slug: string;
  name: string;
  /** True while the agent works: the name cannot change then. */
  disabled: boolean;
  onRenamed: () => Promise<void>;
}

/** The project's name as the page title, with a pencil that turns it into a field. The address and folders keep the old name. */
export function RenameTitle({ slug, name, disabled, onRenamed }: Props) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();

  async function save() {
    const next = value.trim();
    if (next === '' || next === name) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.renameProject(slug, next);
      invalidateQuery(PROJECTS_KEY);
      await onRenamed();
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not rename the project.');
    } finally {
      setSaving(false);
    }
  }

  if (!editing) {
    return (
      <span className="inline-flex items-baseline gap-2">
        <h1 className="m-0 text-title font-semibold text-ink">{name}</h1>
        <button
          type="button" disabled={disabled} aria-label="Rename project"
          title={disabled ? 'Stop the agent first to rename the project' : 'Rename project'}
          onClick={() => (setValue(name), setError(null), setEditing(true))}
          className="inline-flex h-7 items-center gap-1.5 self-center rounded-full border border-control px-3 text-label text-ink hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Pencil size={14} aria-hidden="true" /> Rename
        </button>
      </span>
    );
  }

  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label htmlFor={inputId} className="sr-only">Project name</label>
      <input
        id={inputId} value={value} maxLength={MAX} autoFocus autoComplete="off" disabled={saving}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
        className={`${field} !w-72 max-w-full`}
      />
      <button type="submit" disabled={saving || value.trim() === ''} aria-label="Save name" className={`${secondary} inline-flex items-center gap-1`}>
        <Check size={14} aria-hidden="true" /> Save
      </button>
      <button type="button" disabled={saving} aria-label="Cancel rename" onClick={() => setEditing(false)} className={`${secondary} inline-flex items-center gap-1`}>
        <X size={14} aria-hidden="true" /> Cancel
      </button>
      {error && <p role="alert" className="m-0 basis-full text-label text-reef">{error}</p>}
    </form>
  );
}
