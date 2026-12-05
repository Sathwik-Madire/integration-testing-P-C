import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { OrgGroupId, OrgLibrary } from '../../../shared/types';

export interface UnfollowedItem {
  group: OrgGroupId;
  groupLabel: string;
  name: string;
  /** Every project that follows it now, so adding this one keeps the others. */
  slugs: string[];
}

export interface OrganizationSummary {
  /** The library holds at least one file, so the project could follow it. */
  has: boolean;
  /** Library files this project does not follow: a run does not copy them into it, so its rules, patterns and UI template are not used. */
  unfollowed: UnfollowedItem[];
  /** Makes this project follow every file it does not follow yet, then asks again. */
  followAll: () => Promise<void>;
}

/** Which of the organization's files this project follows and which it does not, asked again when `refreshKey` changes. Failure reads as "nothing to say". */
export function useOrganizationSummary(slug: string, refreshKey?: unknown): OrganizationSummary {
  const [library, setLibrary] = useState<OrgLibrary | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let current = true;
    Promise.resolve()
      .then(() => api.organization())
      .then((l) => current && setLibrary(l), () => current && setLibrary(null));
    return () => { current = false; };
  }, [slug, refreshKey, tick]);
  const unfollowed: UnfollowedItem[] = (library?.groups ?? []).flatMap((g) =>
    g.files.filter((f) => !f.projects.some((p) => p.slug === slug)).map((f) => ({ group: g.id, groupLabel: g.label, name: f.name, slugs: f.projects.map((p) => p.slug) })));
  const followAll = useCallback(async () => {
    for (const item of unfollowed) await api.setOrganizationProjects(item.group, item.name, [...item.slugs, slug]);
    setTick((n) => n + 1);
  }, [slug, library]);
  const has = (library?.groups ?? []).some((g) => g.files.length > 0);
  return { has, unfollowed, followAll };
}
