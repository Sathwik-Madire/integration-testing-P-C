import { Folder, FileText } from 'lucide-react';
import { useId } from 'react';
import type { OrgLibrary } from '../../../shared/types';
import { itemKey } from '../lib/organization';

/** Every item of the library, as `group/name`, in the order the groups are shown. */
export const allOrganizationItems = (library: OrgLibrary): string[] => library.groups.flatMap((g) => g.files.map((f) => itemKey(g.id, f.name)));

/**
 * The New project page's choice of which Organization Artifacts the project follows. With nothing chosen yet every item is ticked
 * (a project follows what it is given); ticking is remembered by the page's draft and recorded in the project when it is created.
 * Renders nothing when the library has no files.
 */
export function OrganizationChoice({ library, selected, onChange }: { library: OrgLibrary; selected: string[]; onChange: (items: string[]) => void }) {
  const headingId = useId();
  const helpId = useId();
  const all = allOrganizationItems(library);
  if (all.length === 0) return null;
  const chosen = new Set(selected);
  const toggle = (key: string, on: boolean) => onChange(all.filter((k) => (k === key ? on : chosen.has(k))));
  return (
    <fieldset aria-describedby={helpId} className="m-0 mt-6 min-w-0 border-0 border-t border-rule p-0 pt-4">
      <legend className="p-0 pr-2 text-label font-semibold" id={headingId}>Organization artifacts for this project</legend>
      <p id={helpId} className="m-0 mt-1 max-w-prose text-label text-haze">Choose which of your company's files this project should follow. They are read as text and never run.</p>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-label">
        <span role="status">{selected.length === 0 ? 'This project follows none of them.' : `${selected.length} of ${all.length} chosen`}</span>
        <button type="button" className="inline-flex min-h-11 items-center px-2 underline underline-offset-2 disabled:no-underline disabled:text-haze sm:min-h-0 sm:px-0" disabled={selected.length === all.length} onClick={() => onChange(all)}>Choose all</button>
        <button type="button" className="inline-flex min-h-11 items-center px-2 underline underline-offset-2 disabled:no-underline disabled:text-haze sm:min-h-0 sm:px-0" disabled={selected.length === 0} onClick={() => onChange([])}>Choose none</button>
      </div>
      <div className="mt-2 space-y-3">
        {library.groups.filter((g) => g.files.length > 0).map((g) => (
          <div key={g.id} role="group" aria-label={g.label}>
            <h3 className="m-0 text-small font-semibold text-haze">{g.label}</h3>
            <ul className="m-0 mt-1 list-none p-0">
              {g.files.map((f) => {
                const key = itemKey(g.id, f.name);
                const Icon = f.kind === 'folder' ? Folder : FileText;
                return (
                  <li key={key}>
                    <label className="flex min-h-11 cursor-pointer items-center gap-2 sm:min-h-8">
                      <input type="checkbox" className="size-4 shrink-0 accent-course" checked={chosen.has(key)} onChange={(e) => toggle(key, e.target.checked)} />
                      <Icon size={15} aria-hidden="true" className="shrink-0 text-haze" />
                      <span className="min-w-0 break-words">{f.name}</span>
                      {f.kind === 'folder' && <span className="text-small text-haze">folder, {f.fileCount} {f.fileCount === 1 ? 'file' : 'files'}</span>}
                    </label>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
      <p className="m-0 mt-2 text-small text-haze">You can change this later in <a href="#/settings" className="underline underline-offset-2">Settings, under Organization Artifacts</a>.</p>
    </fieldset>
  );
}
