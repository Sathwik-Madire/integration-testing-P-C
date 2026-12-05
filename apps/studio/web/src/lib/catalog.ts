import type { CatalogAsset, CatalogUsageStatus } from '../../../shared/types';

export const STATUS_LABEL: Record<CatalogUsageStatus, string> = {
  UP_TO_DATE: 'Up to date',
  UPDATE_AVAILABLE: 'Update available',
  DEPRECATED: 'Deprecated',
  UNUSED: 'Unused',
  RETIRED: 'Retired',
};

const STATUS_ORDER: CatalogUsageStatus[] = ['UPDATE_AVAILABLE', 'DEPRECATED', 'UP_TO_DATE', 'UNUSED', 'RETIRED'];

/** An asset whose newer version is out, so its Update button is offered. */
export const hasUpdate = (asset: CatalogAsset): boolean => asset.usage.status === 'UPDATE_AVAILABLE';

interface Insights {
  total: number;
  used: number;
  unused: number;
  retired: number;
  /** Whole percent of assets in use; 0 when there are none. */
  adoption: number;
  upToDate: number;
  updateAvailable: number;
  deprecated: number;
  mostAdopted: { name: string; projects: number } | null;
  /** Sums over the assets, so one project that uses two assets counts twice. */
  workspaceUses: number;
  projectUses: number;
}

export function insightsOf(assets: CatalogAsset[]): Insights {
  const count = (s: CatalogUsageStatus) => assets.filter((a) => a.usage.status === s).length;
  const unused = count('UNUSED');
  const retired = count('RETIRED');
  const used = assets.length - unused - retired;
  const top = assets.reduce<CatalogAsset | null>((best, a) => (a.usage.projectCount > (best?.usage.projectCount ?? 0) ? a : best), null);
  return {
    total: assets.length, used, unused, retired,
    adoption: assets.length === 0 ? 0 : Math.round((used / assets.length) * 100),
    upToDate: count('UP_TO_DATE'), updateAvailable: count('UPDATE_AVAILABLE'), deprecated: count('DEPRECATED'),
    mostAdopted: top ? { name: top.name, projects: top.usage.projectCount } : null,
    workspaceUses: assets.reduce((n, a) => n + a.usage.workspaceCount, 0),
    projectUses: assets.reduce((n, a) => n + a.usage.projectCount, 0),
  };
}

export type BrowseSort = 'updated' | 'name' | 'created';
export const BROWSE_SORT_LABEL: Record<BrowseSort, string> = { updated: 'Last modified', name: 'Name', created: 'Newest first' };

export interface BrowseFilter { search: string; category: string; tag: string; sort: BrowseSort }
export const NO_FILTER: BrowseFilter = { search: '', category: '', tag: '', sort: 'updated' };

const matches = (a: CatalogAsset, search: string) => {
  const q = search.trim().toLowerCase();
  return q === '' || [a.name, a.shortDescription ?? '', a.resourceId, ...a.tags].some((t) => t.toLowerCase().includes(q));
};

export function browse(assets: CatalogAsset[], f: BrowseFilter): CatalogAsset[] {
  const rows = assets.filter((a) => matches(a, f.search) && (f.category === '' || a.category === f.category) && (f.tag === '' || a.tags.includes(f.tag)));
  return rows.sort((a, b) => (f.sort === 'name' ? a.name.localeCompare(b.name) : f.sort === 'created' ? b.created.localeCompare(a.created) : b.updated.localeCompare(a.updated)));
}

export const categoriesOf = (assets: CatalogAsset[]): string[] => [...new Set(assets.map((a) => a.category).filter((c): c is string => !!c))].sort();
export const tagsOf = (assets: CatalogAsset[]): string[] => [...new Set(assets.flatMap((a) => a.tags))].sort();

export type UsageSort = 'status' | 'name' | 'updated';
export interface UsageFilter { search: string; status: '' | CatalogUsageStatus; sort: UsageSort }
export const NO_USAGE_FILTER: UsageFilter = { search: '', status: '', sort: 'status' };

export function usageRows(assets: CatalogAsset[], f: UsageFilter): CatalogAsset[] {
  const rows = assets.filter((a) => matches(a, f.search) && (f.status === '' || a.usage.status === f.status));
  return rows.sort((a, b) =>
    f.sort === 'name' ? a.name.localeCompare(b.name)
      : f.sort === 'updated' ? b.updated.localeCompare(a.updated)
        : STATUS_ORDER.indexOf(a.usage.status) - STATUS_ORDER.indexOf(b.usage.status) || a.name.localeCompare(b.name));
}

/** "Nov 6, 2026" in the reader's own language; an unreadable date is shown as a dash. */
export function shortDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
