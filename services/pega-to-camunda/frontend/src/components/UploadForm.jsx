import { useId, useRef, useState } from "react";
import { api } from "../api.js";
import { formatBytes, suggestSlug } from "../lib/format.js";
import { ErrorNote } from "./common.jsx";

/**
 * Upload an export into a project, then optionally start the run. With `slug` the project is fixed; without it the user names it.
 * `limits` come from the service (null while unknown: the service checks everything again anyway).
 */
export default function UploadForm({ slug, limits, existing = [], disabled, onUploaded, onFailed }) {
  const id = useId();
  const [name, setName] = useState("");
  const [file, setFile] = useState(null);
  const [run, setRun] = useState(true);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState(null);
  const input = useRef(null);
  const target = slug ?? name.trim();
  const replaces = !slug && existing.includes(target);

  function choose(chosen) {
    setFile(chosen);
    setError(null);
    if (chosen && !slug && !name) setName(suggestSlug(chosen.name));
  }

  async function submit(event) {
    event.preventDefault();
    setError(null);
    if (limits?.slugPattern && !new RegExp(limits.slugPattern).test(target)) {
      setError(new Error("Use up to 48 lowercase letters, digits and hyphens for the project name, starting with a letter or digit."));
      return;
    }
    if (limits?.maxUploadBytes && file.size > limits.maxUploadBytes) {
      setError(new Error(`The file is ${formatBytes(file.size)}; the service accepts up to ${formatBytes(limits.maxUploadBytes)}.`));
      return;
    }
    setProgress(0);
    try {
      await api.upload(target, file, setProgress);
      if (run) await api.start(target, false);
      setFile(null);
      if (input.current) input.current.value = "";
      onUploaded(target);
    } catch (problem) {
      setError(problem);
      onFailed?.(); // the service drops the project's export when it refuses a new one
    } finally {
      setProgress(null);
    }
  }

  const busy = progress !== null;
  return (
    <form className="upload" onSubmit={submit}>
      <div className="fields-row">
        {!slug && (
          <div className="control">
            <label htmlFor={`${id}-name`}>Project name</label>
            <input id={`${id}-name`} value={name} required maxLength={48} autoComplete="off" spellCheck="false"
              aria-describedby={`${id}-help`} onChange={(e) => setName(e.target.value)} />
            <span id={`${id}-help`} className="hint">Lowercase letters, digits and hyphens.</span>
          </div>
        )}
        <div className="control">
          <label htmlFor={`${id}-file`}>Pega export (.zip)</label>
          <input ref={input} id={`${id}-file`} type="file" accept=".zip,application/zip" required
            onChange={(e) => choose(e.target.files?.[0] ?? null)} />
          {limits?.maxUploadBytes && <span className="hint">Up to {formatBytes(limits.maxUploadBytes)}.</span>}
        </div>
      </div>
      {replaces && <p className="note note-warn">The project “{target}” exists. Uploading replaces its export.</p>}
      <div className="row">
        <label className="check">
          <input type="checkbox" checked={run} onChange={(e) => setRun(e.target.checked)} /> Start the run after the upload
        </label>
        <button type="submit" disabled={disabled || busy || !file || !target}>{busy ? "Uploading..." : "Upload export"}</button>
      </div>
      {disabled && <p className="hint">A new export can be uploaded when the current run has ended.</p>}
      {busy && <progress max="1" value={progress} aria-label="Upload progress" />}
      <ErrorNote error={error} />
    </form>
  );
}
