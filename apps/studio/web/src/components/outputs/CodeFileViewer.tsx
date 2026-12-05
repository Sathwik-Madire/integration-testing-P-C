import { Check, ChevronRight, Copy } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { CodeFile } from '../../../../shared/types';
import { api } from '../../api/client';
import { useCopy } from '../../hooks/useCopy';
import { sizeLabel } from '../../lib/codeTree';
import { tokenize } from '../../lib/highlight';
import { Empty, Skeleton } from './Empty';

const small = 'inline-flex h-7 items-center gap-1.5 rounded-full border border-code-border px-3 text-small text-code-fg code-ease hover:bg-code-hover';

type Loaded = { path: string; file: CodeFile | null; error: string | null };

/** One file from the server. The old text stays up while a newer version of the same file loads. */
function useCodeFile(slug: string, path: string, version: number | undefined): Loaded | null {
  const [state, setState] = useState<Loaded | null>(null);
  useEffect(() => {
    let current = true;
    api.codeFile(slug, path).then(
      (file) => current && setState({ path, file, error: null }),
      (e: unknown) => current && setState({ path, file: null, error: e instanceof Error ? e.message : 'That file is not available.' }),
    );
    return () => {
      current = false;
    };
  }, [slug, path, version]);
  return state?.path === path ? state : null;
}

function Viewer({ file }: { file: CodeFile }) {
  const name = file.path.split('/').pop() ?? file.path;
  const tokens = useMemo(() => (file.content === undefined ? [] : tokenize(file.content, file.language)), [file.content, file.language]);
  if (file.kind === 'image' && file.dataUrl) {
    return (
      <div className="p-4">
        <img src={file.dataUrl} alt={name} className="max-h-[60vh] max-w-full border border-code-border" />
        <p className="m-0 mt-2 text-small text-code-muted">{sizeLabel(file.size)}</p>
      </div>
    );
  }
  if (file.kind === 'binary') return <Placeholder title="This is a binary file." detail={`${sizeLabel(file.size)}. It is saved with the project but cannot be read as text.`} />;
  if (file.kind !== 'text') return <Placeholder title="This file is too large to show here." detail={`${sizeLabel(file.size)}. Open it from the project folder instead.`} />;
  const content = file.content ?? '';
  const lines = content === '' ? 1 : content.replace(/\n$/, '').split('\n').length;
  return (
    <div className="flex min-w-max font-mono text-small text-code-fg [font-variant-ligatures:none]">
      <pre aria-hidden="true" className="sticky left-0 m-0 select-none border-r border-code-border bg-code-bg py-3 pl-3 pr-4 text-right text-code-muted">{Array.from({ length: lines }, (_, i) => i + 1).join('\n')}</pre>
      <pre tabIndex={0} aria-label={`Contents of ${name}`} className="m-0 flex-1 py-3 pr-6">
        <code>
          {tokens.map((t, i) => (t.kind === 'plain' ? t.text : <span key={i} className={`tok-${t.kind}`}>{t.text}</span>))}
        </code>
      </pre>
    </div>
  );
}

function Placeholder({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="px-4">
      <Empty title={title}>{detail}</Empty>
    </div>
  );
}

function CopyButton({ text, label, done }: { text: string; label: string; done: string }) {
  const [copied, copy] = useCopy(text);
  return (
    <button type="button" className={small} onClick={copy}>
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      {copied ? done : label}
    </button>
  );
}

/**
 * One generated file in the code viewer: its path, copy buttons and the highlighted text. The Code explorer and the
 * Tests tab both read files through this, so a file looks the same wherever it is opened. Place it inside `.code-theme`.
 * `version` (the file's size) makes a changed file load again.
 */
export function FileEditor({ slug, path, version, panelId }: { slug: string; path: string; version?: number; panelId?: string }) {
  const loaded = useCodeFile(slug, path, version);
  const parts = path.split('/');
  return (
    <div id={panelId} role={panelId ? 'tabpanel' : 'region'} aria-label={path} className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-code-border bg-code-bg px-3 py-1.5">
        <nav aria-label="File path" className="min-w-0">
          <ol className="m-0 flex list-none flex-wrap items-center p-0 text-small text-code-muted">
            {parts.map((part, i) => (
              <li key={i} className="flex items-center" aria-current={i === parts.length - 1 ? 'page' : undefined}>
                {i > 0 && <ChevronRight size={12} aria-hidden="true" className="mx-0.5" />}
                <span className={i === parts.length - 1 ? 'font-semibold text-code-fg' : ''}>{part}</span>
              </li>
            ))}
          </ol>
        </nav>
        <div className="flex gap-2">
          <CopyButton text={path} label="Copy path" done="Path copied" />
          {loaded?.file?.kind === 'text' && <CopyButton text={loaded.file.content ?? ''} label="Copy contents" done="Contents copied" />}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {loaded === null ? <div className="px-4"><Skeleton /></div> : loaded.file ? <Viewer file={loaded.file} /> : <p role="alert" className="m-0 px-4 py-6">{loaded.error}</p>}
      </div>
    </div>
  );
}

