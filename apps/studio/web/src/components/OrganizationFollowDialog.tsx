import { useEffect, useId, useRef, useState } from 'react';
import { primary, secondary } from '../lib/ui';
import type { OrganizationSummary } from '../hooks/useOrganizationSummary';

/**
 * Says which of the organization's files this project does not follow and offers to make it follow them. A project that does not follow a file
 * gets nothing from it in a run: its rules are not checked, its code patterns are not used and its UI template is not built on.
 */
export function OrganizationFollowDialog({ summary, open, onClose }: { summary: OrganizationSummary; open: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  async function follow() {
    setWorking(true);
    setError(null);
    try {
      await summary.followAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not add the files to this project.');
    } finally {
      setWorking(false);
    }
  }

  const { unfollowed } = summary;
  return (
    <dialog
      ref={dialog} aria-labelledby={titleId} onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === dialog.current) onClose(); }}
      className="m-auto w-[min(40rem,calc(100%-2rem))] rounded-[10px] border border-control bg-ground p-0 text-ink backdrop:bg-ink/40"
    >
      {open && (
        <div className="p-5">
          <div className="mb-3 flex items-start justify-between gap-4">
            <h2 id={titleId} className="m-0 text-section font-semibold">Organization files</h2>
            <button type="button" className={secondary} onClick={onClose}>Close</button>
          </div>
          {unfollowed.length === 0 ? (
            <p className="m-0 text-haze">This project follows all of your organization's files: its rules are checked, its code patterns are used and its UI template is built on.</p>
          ) : (
            <>
              <p className="m-0 max-w-prose text-haze">These files from your organization are not used by this project. Until it follows them, a run does not check its rules, use its code patterns or build screens on its UI template.</p>
              <ul className="m-0 mt-3 list-none p-0">
                {unfollowed.map((i) => <li key={`${i.group}/${i.name}`} className="py-0.5"><span className="text-small text-haze">{i.groupLabel}: </span>{i.name}</li>)}
              </ul>
              {error && <p role="alert" className="m-0 mt-3 text-reef">{error}</p>}
              <div className="mt-4">
                <button type="button" className={primary} disabled={working} onClick={() => void follow()}>
                  {working ? 'Adding…' : `Follow ${unfollowed.length === 1 ? 'this file' : `all ${unfollowed.length} files`}`}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </dialog>
  );
}
