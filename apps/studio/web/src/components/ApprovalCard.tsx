import { useId, useState } from 'react';
import type { ApprovalRequest, ModelStageVersions } from '../../../shared/types';
import { viewHref } from '../hooks/useRoute';
import { partialLabel, savedVersion } from '../lib/modelVersions';
import { primary } from '../lib/ui';

interface Props {
  slug?: string;
  approval: ApprovalRequest;
  /** The saved model versions: the card links the files of the version it is about to approve. */
  modelVersions?: ModelStageVersions[];
  nextLabel: string | null;
  busy: boolean;
  onApprove: (version: number) => void;
}

/** The same button, lower, so the card takes little room above the message box. */
const approve = primary.replace('h-11 sm:h-[34px]', 'h-9 sm:h-7');

/** The approval moment: says exactly what is being approved, which version, and what happens next. */
export function ApprovalCard({ slug, approval, modelVersions, nextLabel, busy, onApprove }: Props) {
  const [chosen, setChosen] = useState(approval.version);
  const headingId = useId();
  const versionId = useId();
  const versions = approval.versions;
  const isCurrent = chosen === approval.version;
  const files = slug === undefined ? undefined : savedVersion(modelVersions, approval.stageId, chosen);

  return (
    <section aria-labelledby={headingId} className="mx-3 mb-3 rounded-[12px] border border-[color-mix(in_srgb,var(--course)_35%,var(--surface))] bg-[color-mix(in_srgb,var(--course)_8%,var(--surface))] p-3 shadow-[0_6px_18px_-12px_rgb(37_31_25/0.35)]">
      <h2 id={headingId} className="m-0 text-body font-semibold text-ink">
        {approval.documentTitle} <span className="font-mono text-label font-normal text-haze">v{approval.version}</span> is ready to review
      </h2>
      <p className="m-0 mt-0.5 max-w-prose text-label text-haze" title="Nothing continues until you decide.">
        {nextLabel ? `Approving moves on to ${nextLabel.toLowerCase()}.` : 'Approving finishes this stage.'}
      </p>

      {versions.length > 1 && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <label htmlFor={versionId} className="text-label text-ink">Version to approve</label>
          <select
            id={versionId} value={chosen} onChange={(e) => setChosen(Number(e.target.value))}
            className="h-9 rounded-[10px] border border-control bg-surface px-2 text-body text-ink sm:h-7"
          >
            {versions.map((v) => (
              <option key={v.version} value={v.version}>
                v{v.version}{v.version === approval.version ? ' (newest)' : ''} · {v.status.replace('_', ' ')} · {new Date(v.createdAt).toLocaleString()}
              </option>
            ))}
          </select>
          {!isCurrent && <span className="text-label text-haze">An earlier version: later stages built on another version will need re-review.</span>}
        </div>
      )}

      {files && files.files.length > 0 && (
        <p className="m-0 mt-2 text-label text-ink">
          Files of version {chosen}{files.name ? <> (<code className="font-mono text-haze">{files.name}</code>)</> : null}:{' '}
          {files.files.map((f, i) => (
            <span key={f.path}>
              {i > 0 && ', '}
              <a href={viewHref(slug!, f.path)} data-file={f.path} target="_blank" rel="noopener noreferrer" className="underline">{f.name}</a>
            </span>
          ))}
          {files.partial && <span className="text-haze"> · {partialLabel(files)}</span>}
        </p>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy} onClick={() => onApprove(chosen)} className={approve}>Approve version {chosen}</button>
      </div>
    </section>
  );
}
