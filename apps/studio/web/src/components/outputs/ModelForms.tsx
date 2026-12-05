import type { ModelVersion } from '../../../../shared/types';
import { useText } from '../../hooks/useText';
import { filesOfKind, viewKey } from '../../lib/modelVersions';

function FormSource({ slug, path }: { slug: string; path: string }) {
  const loaded = useText(slug, path);
  if (loaded.state === 'loading') return <p className="m-0 py-2 text-plate-haze">Loading…</p>;
  if (loaded.state === 'error') return <p role="alert" className="m-0 py-2">{loaded.message}</p>;
  return <pre className="m-0 max-h-80 overflow-auto whitespace-pre-wrap rounded-[10px] border border-plate-rule p-3 font-mono text-label">{loaded.text}</pre>;
}

/** The task forms of the version on screen, each opened on request; keyed by version and file so one version never shows another's text. */
export function ModelForms({ slug, version }: { slug: string; version: ModelVersion }) {
  const forms = filesOfKind(version, 'form');
  if (forms.length === 0) return null;
  return (
    <section aria-label="Task forms" className="mt-8 text-plate-ink">
      <h3 className="m-0 mb-2 text-section font-semibold">{forms.length === 1 ? 'Task form' : 'Task forms'}</h3>
      <ul className="m-0 flex list-none flex-col gap-2 p-0 text-label">
        {forms.map((f) => (
          <li key={viewKey(version, f)} className="border-b border-plate-rule pb-2">
            <details>
              <summary className="cursor-pointer py-1 font-semibold">{f.title}</summary>
              <FormSource slug={slug} path={f.path} />
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
