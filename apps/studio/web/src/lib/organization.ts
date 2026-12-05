import type { OrgGroupId, OrgProjectRef } from '../../../shared/types';
import { NEW_PROJECT_ORGANIZATION } from '../state/pages';
import { setSlice } from '../state/store';

/** `group/name`: how an item is named when it is added to a project. */
export const itemKey = (group: OrgGroupId, name: string): string => `${group}/${name}`;

/** Which projects an item is added to, in plain words: "Added to 2 projects: Shop, Claims". */
export function addedToText(projects: OrgProjectRef[]): string {
  if (projects.length === 0) return 'Not added to any project yet';
  return `Added to ${projects.length} ${projects.length === 1 ? 'project' : 'projects'}: ${projects.map((p) => p.name).join(', ')}`;
}

/** Opens New project with these items already ticked. The items are kept in the page's draft, so they are still there if the person leaves and comes back. */
export function startProjectWith(items: string[]): void {
  setSlice<string[] | null>(NEW_PROJECT_ORGANIZATION, items, { persist: true }, null);
  window.location.hash = '#/new';
}
