import type { OrgLeftOut } from './types';

/**
 * Folders of a UI template that are dependencies, build output or tool state, never the template's own source. A folder pick or an
 * upload for the Frontend group leaves them out. One definition for the server (which enforces it) and the web app (which says so).
 */
export const TEMPLATE_LEFT_OUT_FOLDERS = ['node_modules', 'dist', 'build', 'out', 'coverage', '.git', '.next', '.nuxt', '.svelte-kit', '.cache', '.turbo', '.parcel-cache', '.vite', '.idea', '.vscode'];

/** The left-out folder a path goes through (checked on the raw names, before any cleaning removes a leading dot), or null when none. */
export function leftOutFolder(relativePath: string): string | null {
  const parts = relativePath.split(/[\/]/).slice(0, -1).map((p) => p.toLowerCase());
  return TEMPLATE_LEFT_OUT_FOLDERS.find((folder) => parts.includes(folder)) ?? null;
}

/** Splits paths into the ones kept and what was left out. */
export function splitLeftOut<T extends { relativePath: string }>(items: T[]): { kept: T[]; leftOut: OrgLeftOut } {
  const kept: T[] = [];
  const folders = new Set<string>();
  let count = 0;
  for (const item of items) {
    const folder = leftOutFolder(item.relativePath);
    if (folder === null) kept.push(item);
    else {
      count += 1;
      folders.add(folder);
    }
  }
  return { kept, leftOut: { count, folders: [...folders] } };
}
