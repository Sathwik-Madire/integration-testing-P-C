import { useId } from 'react';
import type { ModelStageVersions, ModelVersion } from '../../../../shared/types';
import { partialLabel, versionKey, versionLabel } from '../../lib/modelVersions';

interface Props {
  group: ModelStageVersions;
  current: ModelVersion;
  onChange: (key: string) => void;
}

/**
 * Which saved version of the models is on screen, or the working copy. One picker serves the process diagram, the
 * decision tables and the forms, because a version holds all of them. Plain words say what the choice means.
 */
export function VersionPicker({ group, current, onChange }: Props) {
  const id = useId();
  const latest = group.versions.find((v) => v.latest);
  const working = group.versions.find((v) => v.working);
  return (
    <div className="mb-3 text-label text-plate-ink">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <label htmlFor={id} className="font-semibold">Version</label>
        <select
          id={id} value={versionKey(current)} onChange={(e) => onChange(e.target.value)}
          className="h-[34px] max-w-full rounded-[10px] border border-plate-haze bg-transparent px-2 text-label text-plate-ink"
        >
          {group.versions.map((v) => <option key={versionKey(v)} value={versionKey(v)}>{versionLabel(v)}</option>)}
        </select>
        {current.name && <code className="font-mono text-plate-haze">{current.name}</code>}
      </div>
      {current.partial && <p className="m-0 mt-1 text-plate-haze">{partialLabel(current)}</p>}
      {current.note && <p className="m-0 mt-1 text-plate-haze">{current.note}</p>}
      {current.hashUnrecorded && <p className="m-0 mt-1 text-plate-haze">The saved hash was not recorded, so this copy could not be verified against the original approval.</p>}
      {current.damaged && <p role="alert" className="m-0 mt-1">Some files of this version are missing from its folder.</p>}
      {current.working && latest?.partial && (
        <>
          {current.moreFilesThanLatest && <p className="m-0 mt-1 text-plate-haze">Working copy has more files than this partial version {latest.version}, which kept only part of the models.</p>}
          {current.differsFromLatest && <p className="m-0 mt-1 text-plate-haze">The files kept in version {latest.version} are not the same as in this working copy.</p>}
        </>
      )}
      {current.working && !latest?.partial && current.differsFromLatest && latest && (
        <p className="m-0 mt-1 text-plate-haze">This working copy has changes that are not saved in version {latest.version}.</p>
      )}
      {current.latest && current.partial && (working?.moreFilesThanLatest || working?.differsFromLatest) && (
        <p className="m-0 mt-1 text-plate-haze">The working copy has more files than this partial version, or its kept files differ.</p>
      )}
      {current.latest && !current.partial && working?.differsFromLatest && (
        <p className="m-0 mt-1 text-plate-haze">The working copy has changes that are not in this version.</p>
      )}
    </div>
  );
}
