import { useCallback, useEffect, useRef, useState } from 'react';
import type { CodeTree } from '../../../shared/types';
import { api } from '../api/client';
import { ancestorsOf, defaultExpanded, filePaths } from '../lib/codeTree';

export const CODE_POLL_MS = 4000;

interface Options {
  /** False until the project has generated anything, so nothing is requested for a project with no files. */
  enabled: boolean;
  /** True while files may be appearing or the person is watching them. */
  polling: boolean;
  /** Changes when the pipeline reports progress; the tree is read again then. */
  refreshKey?: unknown;
}

export interface CodeExplorerState {
  tree: CodeTree | null;
  error: string | null;
  expanded: ReadonlySet<string>;
  open: string[];
  active: string | null;
  /** Files that appeared since the person last opened them, after the first look. */
  fresh: ReadonlySet<string>;
  toggle: (path: string) => void;
  setExpanded: (path: string, open: boolean) => void;
  openFile: (path: string) => void;
  closeFile: (path: string) => void;
}

/**
 * The generated project's files, kept live, with what the person has open. The state lives above the tab so it
 * survives switching tabs; reading the tree again never changes what is selected or open.
 */
export function useCodeExplorer(slug: string, { enabled, polling, refreshKey }: Options): CodeExplorerState {
  const [tree, setTree] = useState<CodeTree | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpandedSet] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<string[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const known = useRef<Set<string> | null>(null);
  const latest = useRef(0);

  useEffect(() => {
    latest.current += 1;
    known.current = null;
    setTree(null);
    setError(null);
    setExpandedSet(new Set());
    setOpen([]);
    setActive(null);
    setFresh(new Set());
  }, [slug]);

  const load = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const next = await api.codeTree(slug);
      if (ticket !== latest.current) return;
      const paths = filePaths(next);
      if (known.current === null) {
        setExpandedSet(defaultExpanded(next));
      } else {
        const before = known.current;
        const added = paths.filter((p) => !before.has(p));
        if (added.length > 0) setFresh((prev) => new Set([...prev, ...added]));
      }
      known.current = new Set(paths);
      setTree(next);
      setError(null);
    } catch (e) {
      if (ticket === latest.current) setError(e instanceof Error ? e.message : 'The files are not available right now.');
    }
  }, [slug]);

  useEffect(() => {
    if (enabled) void load();
  }, [enabled, load, refreshKey]);

  useEffect(() => {
    if (!enabled || !polling) return;
    const timer = setInterval(() => void load(), CODE_POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, polling, load]);

  const setExpanded = useCallback((path: string, expand: boolean) => {
    setExpandedSet((prev) => {
      if (prev.has(path) === expand) return prev;
      const next = new Set(prev);
      if (expand) next.add(path);
      else next.delete(path);
      return next;
    });
  }, []);

  const toggle = useCallback((path: string) => setExpandedSet((prev) => {
    const next = new Set(prev);
    if (!next.delete(path)) next.add(path);
    return next;
  }), []);

  const openFile = useCallback((path: string) => {
    setOpen((prev) => (prev.includes(path) ? prev : [...prev, path]));
    setActive(path);
    setExpandedSet((prev) => new Set([...prev, ...ancestorsOf(path)]));
    setFresh((prev) => {
      if (!prev.has(path)) return prev;
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
  }, []);

  const closeFile = useCallback((path: string) => {
    const at = open.indexOf(path);
    if (at < 0) return;
    const next = open.filter((p) => p !== path);
    setOpen(next);
    setActive((current) => (current === path ? next[Math.min(at, next.length - 1)] ?? null : current));
  }, [open]);

  return { tree, error, expanded, open, active, fresh, toggle, setExpanded, openFile, closeFile };
}
