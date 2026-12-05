import { ChevronDown, ChevronRight, File, FileCode2, FileCog, FileImage, FileJson, FileText, Folder, FolderOpen, PanelLeft, X } from 'lucide-react';
import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { CodeNode } from '../../../../shared/types';
import type { CodeExplorerState } from '../../hooks/useCodeExplorer';
import { folderLabel, foldersHolding, iconFor, visibleRows, type IconKind } from '../../lib/codeTree';
import { saveMode, savedMode, type CodeThemeMode } from '../../lib/codeTheme';
import { FileEditor } from './CodeFileViewer';
import { Empty, Skeleton } from './Empty';

const ICONS: Record<Exclude<IconKind, 'folder'>, typeof File> = { code: FileCode2, json: FileJson, text: FileText, config: FileCog, image: FileImage, file: File };

function RowIcon({ node, open }: { node: CodeNode; open: boolean }) {
  if (node.type === 'dir') return open ? <FolderOpen size={15} aria-hidden="true" className="icon-folder shrink-0" /> : <Folder size={15} aria-hidden="true" className="icon-folder shrink-0" />;
  const kind = iconFor(node.name) as Exclude<IconKind, 'folder'>;
  const Icon = ICONS[kind];
  return <Icon size={15} aria-hidden="true" className={`icon-${kind} shrink-0`} />;
}

function Tree({ slug, code, onOpened }: { slug: string; code: CodeExplorerState; onOpened: () => void }) {
  const { tree, expanded, active, fresh } = code;
  const rows = useMemo(() => (tree ? visibleRows(tree, expanded) : []), [tree, expanded]);
  const freshFolders = useMemo(() => foldersHolding(fresh), [fresh]);
  const elements = useRef(new Map<string, HTMLElement>());
  const [focused, setFocused] = useState<string | null>(null);
  const stop = focused !== null && rows.some((r) => r.node.path === focused) ? focused : active !== null && rows.some((r) => r.node.path === active) ? active : rows[0]?.node.path ?? null;

  const focusRow = (path: string | undefined) => {
    if (path === undefined) return;
    setFocused(path);
    elements.current.get(path)?.focus();
  };
  const activate = (node: CodeNode) => {
    if (node.type === 'dir') return code.toggle(node.path);
    code.openFile(node.path);
    onOpened();
  };

  function onKeyDown(event: KeyboardEvent) {
    const at = rows.findIndex((r) => r.node.path === stop);
    const row = rows[at];
    if (!row) return;
    const isDir = row.node.type === 'dir';
    const open = isDir && expanded.has(row.node.path);
    switch (event.key) {
      case 'ArrowDown': focusRow(rows[Math.min(at + 1, rows.length - 1)].node.path); break;
      case 'ArrowUp': focusRow(rows[Math.max(at - 1, 0)].node.path); break;
      case 'Home': focusRow(rows[0].node.path); break;
      case 'End': focusRow(rows[rows.length - 1].node.path); break;
      case 'ArrowRight':
        if (isDir && !open) code.setExpanded(row.node.path, true);
        else if (open) focusRow(rows[at + 1]?.depth === row.depth + 1 ? rows[at + 1].node.path : undefined);
        break;
      case 'ArrowLeft':
        if (open) code.setExpanded(row.node.path, false);
        else focusRow([...rows.slice(0, at)].reverse().find((r) => r.depth === row.depth - 1)?.node.path);
        break;
      case 'Enter':
      case ' ': activate(row.node); break;
      default: return;
    }
    event.preventDefault();
  }

  return (
    <ul role="tree" aria-label="Project files" onKeyDown={onKeyDown} className="m-0 list-none p-0 pb-2">
      {rows.map(({ node, depth, index, siblings }) => {
        const isDir = node.type === 'dir';
        const open = isDir && expanded.has(node.path);
        const selected = !isDir && active === node.path;
        const isNew = isDir ? freshFolders.has(node.path) && !open : fresh.has(node.path);
        return (
          <li
            key={node.path} ref={(el) => { if (el) elements.current.set(node.path, el); else elements.current.delete(node.path); }}
            role="treeitem" aria-level={depth + 1} aria-posinset={index + 1} aria-setsize={siblings}
            aria-expanded={isDir ? open : undefined} aria-selected={isDir ? undefined : selected}
            tabIndex={node.path === stop ? 0 : -1} title={node.path}
            onClick={() => { setFocused(node.path); activate(node); }} onFocus={() => setFocused(node.path)}
            style={{ paddingLeft: 8 + depth * 14 }}
            className={`code-ease flex h-7 cursor-pointer items-center gap-1.5 pr-2 text-label ${selected ? 'bg-code-sel text-code-fg' : 'hover:bg-code-hover'}`}
          >
            {isDir ? (open ? <ChevronDown size={14} aria-hidden="true" className="shrink-0" /> : <ChevronRight size={14} aria-hidden="true" className="shrink-0" />) : <span className="w-3.5 shrink-0" aria-hidden="true" />}
            <RowIcon node={node} open={open} />
            <span className="min-w-0 flex-1 truncate">{isDir ? folderLabel(node.name, slug) : node.name}</span>
            {isNew && (
              <>
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-code-new" />
                <span className="sr-only">, new</span>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Tabs({ code, sizes, panelId }: { code: CodeExplorerState; sizes: Map<string, CodeNode>; panelId: string }) {
  const { open, active } = code;
  const baseId = useId();
  const names = open.map((p) => p.split('/').pop() ?? p);
  const label = (path: string, index: number) => {
    const parts = path.split('/');
    const clash = names.filter((n) => n === names[index]).length > 1;
    return { name: names[index], hint: clash && parts.length > 1 ? parts[parts.length - 2] : null };
  };
  function onKeyDown(event: KeyboardEvent, index: number) {
    const to = event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? open.length - 1 : null;
    if (to === null) return;
    event.preventDefault();
    const path = open[(to + open.length) % open.length];
    code.openFile(path);
    document.getElementById(`${baseId}-${open.indexOf(path)}`)?.focus();
  }
  return (
    <div role="tablist" aria-label="Open files" className="flex overflow-x-auto border-b border-code-border bg-code-bar">
      {open.map((path, index) => {
        const { name, hint } = label(path, index);
        const selected = path === active;
        const gone = !sizes.has(path);
        return (
          <div key={path} role="presentation" className={`flex shrink-0 items-center border-r border-t-2 border-r-code-border ${selected ? 'border-t-code-accent bg-code-bg' : 'border-t-transparent bg-code-tab'}`}>
            <button
              id={`${baseId}-${index}`} type="button" role="tab" aria-selected={selected} aria-controls={panelId} tabIndex={selected ? 0 : -1} title={path}
              onClick={() => code.openFile(path)} onKeyDown={(e) => onKeyDown(e, index)}
              onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }} onAuxClick={(e) => { if (e.button === 1) code.closeFile(path); }}
              className={`code-ease h-9 pl-3 pr-1 text-label ${selected ? 'text-code-fg' : 'text-code-muted hover:text-code-fg'} ${gone ? 'line-through' : ''}`}
            >
              {name}
              {hint && <span className="ml-1.5 font-normal text-code-muted">{hint}</span>}
            </button>
            <button type="button" aria-label={`Close ${name}`} onClick={() => code.closeFile(path)} className="code-ease mr-1 grid size-6 place-items-center rounded-[6px] text-code-muted hover:bg-code-hover hover:text-code-fg">
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function indexOf(tree: CodeNode | null): Map<string, CodeNode> {
  const index = new Map<string, CodeNode>();
  const walk = (nodes: CodeNode[]) => nodes.forEach((n) => { index.set(n.path, n); if (n.children) walk(n.children); });
  if (tree) walk(tree.children ?? []);
  return index;
}


function ThemeSwitch({ mode, onChange }: { mode: CodeThemeMode; onChange: (mode: CodeThemeMode) => void }) {
  const options: { id: CodeThemeMode; label: string }[] = [{ id: 'dark', label: 'Dark' }, { id: 'light', label: 'Light' }];
  return (
    <div
      role="radiogroup" aria-label="Editor theme" className="inline-flex h-7 overflow-hidden rounded-full border border-code-border"
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const next = mode === 'dark' ? 'light' : 'dark';
        onChange(next);
        e.currentTarget.querySelector<HTMLElement>(`[data-theme="${next}"]`)?.focus();
      }}
    >
      {options.map((o) => (
        <button
          key={o.id} type="button" role="radio" aria-checked={mode === o.id} tabIndex={mode === o.id ? 0 : -1} data-theme={o.id} onClick={() => onChange(o.id)}
          className={`code-ease px-3 text-small ${mode === o.id ? 'bg-code-sel text-code-fg' : 'text-code-muted hover:bg-code-hover hover:text-code-fg'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Everything the build wrote, laid out like an editor's explorer: a tree on the left, open files in tabs on the right. */
export function CodeExplorer({ slug, code }: { slug: string; code: CodeExplorerState }) {
  const { tree, error, active } = code;
  const sizes = useMemo(() => indexOf(tree), [tree]);
  const fileCount = useMemo(() => [...sizes.values()].filter((n) => n.type === 'file').length, [sizes]);
  const [drawer, setDrawer] = useState(false);
  const [mode, setMode] = useState<CodeThemeMode>(savedMode);
  const panelId = useId();
  const choose = (next: CodeThemeMode) => {
    setMode(next);
    saveMode(next);
  };

  if (!tree) {
    return error ? <p role="alert" className="m-0 py-6">{error}</p> : <Skeleton />;
  }
  return (
    <div data-mode={mode} className="code-theme flex h-full min-h-[24rem] flex-col border border-code-border">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-code-border bg-code-bar px-3 py-1.5">
        <p className="m-0 text-label font-semibold">
          Created by the build <span className="font-normal text-code-muted">({fileCount}{tree.truncated ? '+' : ''})</span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <ThemeSwitch mode={mode} onChange={choose} />
        </div>
      </div>
      {fileCount === 0 ? (
        <div className="px-4"><Empty title="The files the build creates appear here.">Every file is listed in its folder as soon as it is written. Open one to read it.</Empty></div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <button type="button" aria-expanded={drawer} onClick={() => setDrawer((v) => !v)} className="flex h-9 items-center gap-2 border-b border-code-border bg-code-side px-3 text-label md:hidden">
            <PanelLeft size={15} aria-hidden="true" />
            {drawer ? 'Hide files' : `Browse ${fileCount} files`}
          </button>
          <aside aria-label="Files created by the build" className={`${drawer ? 'flex' : 'hidden'} max-h-72 min-h-0 shrink-0 flex-col border-b border-code-border bg-code-side md:flex md:max-h-none md:w-64 md:border-b-0 md:border-r lg:w-72`}>
            <div className="min-h-0 flex-1 overflow-y-auto pt-1">
              <p className="m-0 flex h-7 items-center gap-1.5 px-2 text-label font-semibold" title={`projects/${slug}/`}>
                <FolderOpen size={15} aria-hidden="true" className="icon-folder shrink-0" />
                <span className="min-w-0 flex-1 truncate">{tree.name || slug}</span>
              </p>
              <Tree slug={slug} code={code} onOpened={() => setDrawer(false)} />
              {tree.truncated && <p className="m-0 px-3 pb-3 text-small text-code-muted">This folder holds more files than are listed here.</p>}
            </div>
          </aside>
          <section aria-label="Editor" className="flex min-h-[16rem] min-w-0 flex-1 flex-col bg-code-bg">
            {active === null ? (
              <div className="px-4"><Empty title="Pick a file to read it.">Open a file from the list. Each one opens in its own tab, and the tabs stay open while the build continues.</Empty></div>
            ) : (
              <>
                <Tabs code={code} sizes={sizes} panelId={panelId} />
                <FileEditor key={active} slug={slug} path={active} version={sizes.get(active)?.size} panelId={panelId} />
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
