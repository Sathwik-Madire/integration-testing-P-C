import type { CodeNode } from '../../../shared/types';

export interface Row {
  node: CodeNode;
  depth: number;
  /** Position among its siblings, for assistive technology. */
  index: number;
  siblings: number;
}

/** The rows the explorer shows: a folder's children follow it only while it is expanded. */
export function visibleRows(root: CodeNode, expanded: ReadonlySet<string>): Row[] {
  const rows: Row[] = [];
  const walk = (nodes: CodeNode[], depth: number) => {
    nodes.forEach((node, index) => {
      rows.push({ node, depth, index, siblings: nodes.length });
      if (node.type === 'dir' && expanded.has(node.path)) walk(node.children ?? [], depth + 1);
    });
  };
  walk(root.children ?? [], 0);
  return rows;
}

export function filePaths(root: CodeNode): string[] {
  return (root.children ?? []).flatMap((n) => (n.type === 'file' ? [n.path] : filePaths(n)));
}

/** `a/b/c.txt` gives `a` and `a/b`. */
export function ancestorsOf(path: string): string[] {
  const parts = path.split('/').slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** Where a first look starts: the top-level backend and frontend folders, and the folders leading to the first file. */
export function defaultExpanded(root: CodeNode): Set<string> {
  const open = new Set<string>();
  for (const node of root.children ?? []) if (node.type === 'dir' && (node.name === 'backend' || node.name === 'frontend')) open.add(node.path);
  const first = filePaths(root)[0];
  if (first) ancestorsOf(first).forEach((p) => open.add(p));
  return open;
}

/** The folders that hold at least one of the given files, so a collapsed folder can still show something new inside. */
export function foldersHolding(paths: ReadonlySet<string>): Set<string> {
  return new Set([...paths].flatMap(ancestorsOf));
}

/**
 * The folder names a project name becomes as a Java package: Java forbids hyphens, so they are dropped. A letter
 * repeated where two words meet (`ticket` + `triage`) is sometimes written once, so each such spelling is listed too
 * (only boundaries with a repeated letter branch, so the list stays short).
 */
export function packageNames(slug: string): string[] {
  const [first = '', ...rest] = slug.split('-');
  return rest.reduce<string[]>((names, word) => names.flatMap((name) => (word !== '' && name.endsWith(word[0]) ? [name + word, name + word.slice(1)] : [name + word])), [first]);
}

/** What the explorer calls a folder: the project name, with its hyphens, for the Java package folder; the real name otherwise. */
export function folderLabel(name: string, slug: string): string {
  return packageNames(slug).includes(name) ? slug : name;
}

export type IconKind = 'folder' | 'code' | 'json' | 'text' | 'config' | 'image' | 'file';

const ICONS: Record<string, IconKind> = {
  java: 'code', kt: 'code', ts: 'code', tsx: 'code', js: 'code', jsx: 'code', mjs: 'code', py: 'code', sh: 'code', bat: 'code', sql: 'code', css: 'code', html: 'code',
  xml: 'code', bpmn: 'code', dmn: 'code', json: 'json', form: 'json', md: 'text', txt: 'text', yaml: 'config', yml: 'config',
  properties: 'config', toml: 'config', gradle: 'config', png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image',
};

export function iconFor(name: string): IconKind {
  return ICONS[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? 'file';
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Where the browser downloads the whole code base from. */
export const codeZipUrl = (slug: string) => `/api/projects/${encodeURIComponent(slug)}/code.zip`;
