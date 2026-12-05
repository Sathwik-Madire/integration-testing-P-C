import { useEffect, useState } from 'react';
import type { ProjectDetail } from '../../../shared/types';
import { api } from '../api/client';
import { useTests } from '../hooks/useTests';
import { BuildView } from './outputs/BuildView';
import { DecisionView } from './outputs/DecisionView';
import { DiagramView } from './outputs/DiagramView';
import { Skeleton } from './outputs/Empty';
import { useText } from '../hooks/useText';
import { TestsView } from './outputs/TestsView';

/** What the address names besides a file: the "What was built" page, which is the process with its steps. */
export const BUILD_PAGE = 'build';

const KINDS: Record<string, string> = { '.bpmn': 'Process diagram', '.dmn': 'Decision tables', '.form': 'Task form' };
/** A saved copy lives at versions/<stage>/v<N>/...; the page says which version it shows. */
const SAVED_VERSION = /^versions\/[^/]+\/v(\d+)\//;

function FormText({ slug, path }: { slug: string; path: string }) {
  const loaded = useText(slug, path);
  if (loaded.state === 'loading') return <Skeleton />;
  if (loaded.state === 'error') return <p role="alert" className="m-0">{loaded.message}</p>;
  return <pre className="m-0 whitespace-pre-wrap font-mono text-label">{loaded.text}</pre>;
}

/** The tests that ran, below a process diagram: the same results as the Tests tab, read live while the page is open. */
function TestsBelow({ slug, detail }: { slug: string; detail: ProjectDetail }) {
  const state = useTests(slug, true, false);
  return (
    <section aria-labelledby="page-tests" className="mt-10 border-t border-plate-rule pt-6">
      <h2 id="page-tests" className="m-0 mb-4 text-title font-semibold">Tests</h2>
      <TestsView slug={slug} state={state} engine={detail.summary.engine ?? 'auto'} running={false} />
    </section>
  );
}

/** One output on a page of its own, with no side rail, so a diagram or a decision table can use the whole window. */
export function ViewerPage({ slug, path }: { slug: string; path: string }) {
  const isBuild = path === BUILD_PAGE;
  const name = isBuild ? 'What was built' : path.split('/').pop() ?? path;
  const extension = isBuild ? '' : name.slice(name.lastIndexOf('.'));
  const saved = isBuild ? null : SAVED_VERSION.exec(path);
  const kind = isBuild ? 'The process with the steps that were built, and the tests that ran' : KINDS[extension] && saved ? `${KINDS[extension]} · version ${saved[1]}` : KINDS[extension];
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const withTests = isBuild || extension === '.bpmn';

  useEffect(() => {
    document.title = `${name} · Orkest AI Studio`;
  }, [name]);
  useEffect(() => {
    if (!withTests) return;
    let current = true;
    api.project(slug).then(
      (next) => current && setDetail(next),
      (e: unknown) => current && setProblem(e instanceof Error ? e.message : 'Could not load this project.'),
    );
    return () => {
      current = false;
    };
  }, [slug, withTests]);

  const body = () => {
    if (isBuild) return detail ? <BuildView slug={slug} app={detail.app} /> : problem ? <p role="alert" className="m-0">{problem}</p> : <Skeleton />;
    if (extension === '.bpmn') return <DiagramView slug={slug} path={path} tall />;
    if (extension === '.dmn') return <DecisionView slug={slug} path={path} />;
    if (extension === '.form') return <FormText slug={slug} path={path} />;
    return <p role="alert" className="m-0">This file cannot be shown on its own page.</p>;
  };

  return (
    <div className="flex h-dvh flex-col bg-plate text-plate-ink">
      <header className="flex min-h-[4.5rem] shrink-0 items-center justify-between gap-4 border-b border-plate-rule px-4 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <img src="/Orkest-AI-icon.png" width={40} height={40} alt="Orkest AI" className="h-10 w-10 shrink-0 object-contain" />
          <div className="min-w-0">
            <h1 className="m-0 truncate text-title font-semibold leading-tight">{name}</h1>
            <p className="m-0 text-label text-plate-haze">{kind ?? 'Output'} · {slug}</p>
          </div>
        </div>
        <img src="/truviq-logo.png" alt="Truviq Systems" className="h-14 w-auto shrink-0 rounded-[10px] bg-white px-3 py-1" />
      </header>
      <main id="main" className="@container min-h-0 flex-1 overflow-auto p-4">
        {body()}
        {withTests && detail && <TestsBelow slug={slug} detail={detail} />}
      </main>
    </div>
  );
}
