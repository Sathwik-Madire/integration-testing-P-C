import { useEffect, useState } from "react";
import { api } from "../api.js";
import { POLL_MAX_MS, POLL_MS } from "../config.js";
import { useLoad } from "../hooks.js";
import { formatBytes } from "../lib/format.js";
import { href } from "../router.js";
import { ErrorNote, Loading, StateBadge } from "./common.jsx";
import UploadForm from "./UploadForm.jsx";

const ACTIVE = new Set(["queued", "running"]);

/** The run's status, asked again while it is waiting or running (less often while the service does not answer). */
function useStatus(slug) {
  const [state, setState] = useState({ status: null, error: null });
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    let failures = 0;
    async function ask() {
      try {
        const status = await api.status(slug, controller.signal);
        failures = 0;
        setState({ status, error: null });
        if (ACTIVE.has(status.state)) timer = setTimeout(ask, POLL_MS);
      } catch (error) {
        if (controller.signal.aborted) return;
        setState((previous) => ({ ...previous, error }));
        if (error.status >= 400 && error.status < 500) return; // asking again would not help
        failures += 1;
        timer = setTimeout(ask, Math.min(POLL_MS * 2 ** failures, POLL_MAX_MS));
      }
    }
    ask();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [slug, turn]);
  return { ...state, refresh: () => setTurn((t) => t + 1) };
}

export default function RunPanel({ slug }) {
  const { status, error, refresh } = useStatus(slug);
  const summary = useLoad((signal) => api.project(slug, signal), `${slug}:${status?.state ?? ""}`);
  const limits = useLoad((signal) => api.projects(signal).then((r) => r.limits), "limits");
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(null);
  const active = ACTIVE.has(status?.state);
  const info = summary.data;

  async function act(action) {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (failed) {
      setProblem(failed);
    } finally {
      setBusy(false);
    }
  }
  const changeRun = (action) => act(action).then(() => { refresh(); summary.reload(); });

  return (
    <>
      <section className="panel" aria-labelledby="run-title">
        <div className="row spread">
          <h2 id="run-title">Run</h2>
          {status && <StateBadge state={status.state} />}
        </div>
        <ErrorNote error={error} retry={refresh} />
        {!status && !error && <Loading what="Checking the project" />}
        {info && (
          <p>
            {info.hasInput ? `An export of ${formatBytes(info.inputBytes)} is uploaded.` : "No export is uploaded yet."}
            {info.resultsStale && !active && " The results are older than this export; start a run to update them."}
          </p>
        )}
        <div className="row">
          <button type="button" disabled={busy || active || !info?.hasInput} onClick={() => changeRun(() => api.start(slug, force))}>
            Start run
          </button>
          <label className="check">
            <input type="checkbox" checked={force} disabled={active} onChange={(e) => setForce(e.target.checked)} />
            Rebuild even if the export is unchanged
          </label>
          {active && (
            <button type="button" className="danger" disabled={busy} onClick={() => changeRun(() => api.cancel(slug))}>Cancel run</button>
          )}
        </div>
        <ErrorNote error={problem} />

        {status && (
          <div aria-live="polite">
            {active && (
              <>
                <progress aria-label="Run in progress" />
                <p>{status.state === "queued" ? "Waiting for a free run slot." : status.message || "Working."}</p>
              </>
            )}
            {status.state === "failed" && (
              <div className="note note-error" role="alert"><p>The run failed. {status.message}</p></div>
            )}
            {status.state === "cancelled" && <p className="note note-warn">The run was cancelled.</p>}
          </div>
        )}

        {!active && info?.hasGraph && (
          <div className="row">
            {info.hasDesign && <a className="button" href={href("projects", slug, "design")}>Open the case design</a>}
            {info.hasDesign && <a className="button secondary" href={href("projects", slug, "migration")}>Open the migration projects</a>}
            <button type="button" className="secondary" disabled={busy} onClick={() => act(() => api.downloadReport(slug))}>
              Download the implementation report
            </button>
          </div>
        )}
      </section>

      {status?.log?.length > 0 && (
        <section className="panel" aria-labelledby="log-title">
          <h2 id="log-title">Progress</h2>
          <ol className="log">
            {status.log.map((entry, i) => (
              <li key={i} className={entry.stage === "error" ? "log-error" : undefined}>
                <span className="log-stage">{entry.stage}</span>
                <span>{entry.message}</span>
              </li>
            ))}
          </ol>
        </section>
      )}

      <section className="panel" aria-labelledby="upload-title">
        <h2 id="upload-title">{info?.hasInput ? "Replace the export" : "Upload an export"}</h2>
        <UploadForm slug={slug} limits={limits.data} disabled={active} onUploaded={() => { refresh(); summary.reload(); }}
          onFailed={() => { refresh(); summary.reload(); }} />
      </section>
    </>
  );
}
