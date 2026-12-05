import type { ModelFileKind, ModelStageVersions, ModelVersion, ModelVersionFile, ProjectDetail } from '../../../shared/types';

/** The key of the working copy in a version picker; saved versions are keyed by their number. */
export const WORKING = 'working';

export const versionKey = (v: ModelVersion): string => (v.working ? WORKING : String(v.version));

/** The first model stage that has a file of this kind in any version: the one whose versions a tab shows. */
export function groupWith(detail: ProjectDetail, kind: ModelFileKind): ModelStageVersions | null {
  return detail.modelVersions?.find((g) => g.versions.some((v) => v.files.some((f) => f.kind === kind))) ?? null;
}

/** The version the person picked, or the newest saved one when nothing was picked (or the pick no longer exists). */
export function pickVersion(group: ModelStageVersions, key: string | undefined): ModelVersion {
  return group.versions.find((v) => versionKey(v) === key) ?? group.versions[0];
}

export const filesOfKind = (v: ModelVersion, kind: ModelFileKind): ModelVersionFile[] => v.files.filter((f) => f.kind === kind);

const day = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
};

/** "Version 3 — approved 14 Nov", "Version 2", "Working copy (not a saved version)". */
export function versionLabel(v: ModelVersion): string {
  if (v.working) return 'Working copy (not a saved version)';
  const approved = v.approvedAt ? day(v.approvedAt) : null;
  if (approved) return `Version ${v.version} — approved ${approved}${v.approvedBy ? ` by ${v.approvedBy}` : ''}`;
  if (v.status === 'pending_approval') return `Version ${v.version} — waiting for approval`;
  return `Version ${v.version}`;
}

export const partialLabel = (v: ModelVersion): string => `Version ${v.version} — partial: only the main process was saved`;

/** The saved version of a stage by number, with its files. */
export const savedVersion = (groups: ModelStageVersions[] | undefined, stageId: string, version: number): ModelVersion | undefined =>
  groups?.find((g) => g.stageId === stageId)?.versions.find((v) => v.version === version);

/** The cache and remount key of what a viewer shows: one stage, one version, one file. */
export const viewKey = (v: ModelVersion, file: ModelVersionFile): string => `${v.stageId}/${versionKey(v)}/${file.path}`;
