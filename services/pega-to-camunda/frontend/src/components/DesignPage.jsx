import { api } from "../api.js";
import { useLoad } from "../hooks.js";
import { go, href } from "../router.js";
import CaseView from "./CaseView.jsx";
import { ErrorNote, Loading } from "./common.jsx";
import Coverage from "./Coverage.jsx";

/** An error of a result page; when nothing was built yet, say where to build it. */
export function ResultError({ slug, error, retry }) {
  if (error.status !== 404) return <ErrorNote error={error} retry={retry} />;
  return (
    <div className="empty">
      <p>There are no results for this project yet.</p>
      <p><a className="button" href={href("projects", slug, "run")}>Go to Run</a></p>
    </div>
  );
}

export default function DesignPage({ slug, rest }) {
  const { data, error, reload } = useLoad((signal) => api.design(slug, signal), slug);
  if (error) return <ResultError slug={slug} error={error} retry={reload} />;
  if (!data) return <Loading what="Loading the case design" />;
  const cases = data.cases;
  const asked = Number(rest[0] ?? 0);
  const index = Number.isInteger(asked) && asked >= 0 && asked < cases.length ? asked : 0;
  return (
    <>
      {data.stale && (
        <p className="note note-warn">
          A newer export was uploaded after these results were built. <a href={href("projects", slug, "run")}>Start a run</a> to update them.
        </p>
      )}
      {cases.length > 1 && (
        <div className="control picker">
          <label htmlFor="case-type">Case type ({cases.length})</label>
          <select id="case-type" value={index} onChange={(e) => go("projects", slug, "design", e.target.value)}>
            {cases.map((c) => <option key={c.index} value={c.index}>{c.name} ({c.class})</option>)}
          </select>
        </div>
      )}
      {cases.length
        ? <CaseView key={`${data.build}:${index}`} slug={slug} index={index} position={Number(rest[1] ?? 0)} />
        : <p className="empty">This export holds no case type. The data model, activities and connectors may still have content.</p>}
      <Coverage coverage={data.coverage} reader={data.versionReader} counts={data.counts} />
    </>
  );
}
