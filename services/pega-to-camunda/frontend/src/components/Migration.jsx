import { useState } from "react";
import { api } from "../api.js";
import { useLoad } from "../hooks.js";
import { href } from "../router.js";
import { ErrorNote, Loading } from "./common.jsx";
import { ResultError } from "./DesignPage.jsx";
import Markdown from "./Markdown.jsx";

function Target({ slug, target }) {
  const { data, error, reload } = useLoad((signal) => api.migration(slug, target.id, signal), `${slug}:${target.id}`);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);

  async function download() {
    setBusy(true);
    setProblem(null);
    try {
      await api.downloadTarget(slug, target.id);
    } catch (failed) {
      setProblem(failed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="panel" aria-labelledby="target-title">
      <div className="row spread">
        <h2 id="target-title">{target.title}</h2>
        <button type="button" onClick={download} disabled={busy}>{busy ? "Preparing..." : "Download project (.zip)"}</button>
      </div>
      <ErrorNote error={problem} />
      {error && <ErrorNote error={error} retry={reload} />}
      {!data && !error && <Loading what="Loading MIGRATION.md" />}
      {data?.truncated && <p className="note note-warn">The document is long; only its start is shown. The download holds all of it.</p>}
      {data && <Markdown text={data.text} />}
    </article>
  );
}

export default function Migration({ slug, target }) {
  const { data, error, reload } = useLoad((signal) => api.targets(slug, signal), slug);
  if (error) return <ResultError slug={slug} error={error} retry={reload} />;
  if (!data) return <Loading what="Loading the migration projects" />;
  const available = data.targets.filter((t) => t.available);
  if (data.running) {
    return (
      <div className="empty">
        <p>A run is in progress. The migration projects can be read when it ends.</p>
        <button type="button" className="secondary" onClick={reload}>Check again</button>
      </div>
    );
  }
  if (!available.length) return <ResultError slug={slug} error={{ status: 404 }} />;
  const chosen = available.find((t) => t.id === target) ?? available[0];
  return (
    <>
      <nav className="targets" aria-label="Migration target">
        {data.targets.map((t) => (t.available
          ? <a key={t.id} href={href("projects", slug, "migration", t.id)} aria-current={t.id === chosen.id ? "true" : undefined}>{t.title}</a>
          : <span key={t.id} className="unavailable">{t.title} (not generated)</span>))}
      </nav>
      <Target key={chosen.id} slug={slug} target={chosen} />
    </>
  );
}
