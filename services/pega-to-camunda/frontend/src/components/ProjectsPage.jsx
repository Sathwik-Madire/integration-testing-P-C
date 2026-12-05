import { api } from "../api.js";
import { useLoad } from "../hooks.js";
import { formatBytes, formatTime } from "../lib/format.js";
import { go, href } from "../router.js";
import { ErrorNote, Loading, Scroll, StateBadge, useMore } from "./common.jsx";
import UploadForm from "./UploadForm.jsx";

function results(project) {
  if (project.hasDesign) return project.resultsStale ? "Older than the export" : "Case design ready";
  return project.hasGraph ? "Graph only" : "None yet";
}

function ProjectTable({ projects }) {
  const [shown, more] = useMore(projects);
  return (
    <>
      <Scroll label="Projects">
        <table>
          <thead>
            <tr><th scope="col">Project</th><th scope="col">Last run</th><th scope="col">Results</th><th scope="col">Export</th><th scope="col">Changed</th></tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.slug}>
                <th scope="row"><a href={href("projects", p.slug, p.hasDesign ? "design" : "run")}>{p.slug}</a></th>
                <td><StateBadge state={p.state} /></td>
                <td>{results(p)}</td>
                <td>{p.hasInput ? formatBytes(p.inputBytes) : "None"}</td>
                <td>{formatTime(p.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroll>
      {more}
    </>
  );
}

export default function ProjectsPage() {
  const { data, error, loading, reload } = useLoad(api.projects, "projects");
  return (
    <>
      <h1>Projects</h1>
      <section className="panel" aria-labelledby="new-title">
        <h2 id="new-title">Upload a Pega export</h2>
        <UploadForm limits={data?.limits} existing={data?.projects.map((p) => p.slug)}
          onUploaded={(slug) => go("projects", slug, "run")} />
      </section>
      <section aria-labelledby="list-title">
        <div className="row spread">
          <h2 id="list-title">Your projects</h2>
          <button type="button" className="secondary" onClick={reload} disabled={loading}>Refresh</button>
        </div>
        <ErrorNote error={error} retry={reload} />
        {loading && !data && <Loading what="Loading projects" />}
        {data && !data.projects.length && <p className="empty">There are no projects yet. Upload an export to create one.</p>}
        {data?.projects.length > 0 && <ProjectTable projects={data.projects} />}
        {data?.truncated && <p className="hint">Only the most recently changed projects are listed.</p>}
      </section>
    </>
  );
}
