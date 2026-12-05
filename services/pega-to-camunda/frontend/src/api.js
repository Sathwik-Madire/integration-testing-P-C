import { API_BASE } from "./config.js";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

const address = (path) => (API_BASE ? `${API_BASE}/${path}` : path);
const project = (slug) => `v1/projects/${encodeURIComponent(slug)}`;
const page = ({ q, offset, limit }) => new URLSearchParams({ q, offset, limit }).toString();

function failure(status, text) {
  let detail = "";
  try {
    const body = JSON.parse(text);
    if (typeof body.detail === "string") detail = body.detail;
    else if (Array.isArray(body.detail)) detail = body.detail.map((d) => d.msg).join("; ");
  } catch {
    // not a JSON answer (a proxy's error page, for example)
  }
  return new ApiError(status, (detail || `The service answered with status ${status}.`).slice(0, 400));
}

const NO_ANSWER = "The service did not answer. Check that it is running, then try again.";

async function send(path, { method = "GET", signal } = {}) {
  let response;
  try {
    response = await fetch(address(path), {
      method,
      signal,
      cache: "no-store",
      redirect: "error",
    });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new ApiError(0, NO_ANSWER);
  }
  if (!response.ok) throw failure(response.status, await response.text().catch(() => ""));
  return response;
}

async function json(path, options) {
  const response = await send(path, options);
  try {
    return await response.json();
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new ApiError(response.status, "The service sent an answer this application cannot read.");
  }
}

export const api = {
  projects: (signal) => json("v1/projects", { signal }),
  project: (slug, signal) => json(project(slug), { signal }),
  status: (slug, signal) => json(`${project(slug)}/status`, { signal }),
  start: (slug, force) => json(`${project(slug)}/runs${force ? "?force=true" : ""}`, { method: "POST" }),
  cancel: (slug) => json(`${project(slug)}/cancel`, { method: "POST" }),
  design: (slug, signal) => json(`${project(slug)}/design`, { signal }),
  caseType: (slug, index, signal) => json(`${project(slug)}/design/cases/${Number(index)}`, { signal }),
  dataModel: (slug, query, signal) => json(`${project(slug)}/design/data-model?${page(query)}`, { signal }),
  /** `kind` is "activities" or "connectors". */
  rules: (slug, kind, query, signal) => json(`${project(slug)}/design/${kind}?${page(query)}`, { signal }),
  rule: (slug, kind, index, signal) => json(`${project(slug)}/design/${kind}/${Number(index)}`, { signal }),
  targets: (slug, signal) => json(`${project(slug)}/targets`, { signal }),
  async migration(slug, target, signal) {
    const response = await send(`${project(slug)}/targets/${encodeURIComponent(target)}/migration`, { signal });
    return { text: await response.text(), truncated: response.headers.get("X-Truncated") === "true" };
  },
  downloadTarget: (slug, target) =>
    save(`${project(slug)}/targets/${encodeURIComponent(target)}/download`, `${slug}-${target}.zip`),
  downloadReport: (slug) => save(`${project(slug)}/report`, `${slug}-implementation-report.md`),

  /** Upload with progress (fetch cannot report it). `onProgress` gets a fraction from 0 to 1. */
  upload(slug, file, onProgress) {
    return new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open("POST", address(`${project(slug)}/upload`));
      request.upload.onprogress = (event) => event.lengthComputable && onProgress?.(event.loaded / event.total);
      request.onerror = () => reject(new ApiError(0, NO_ANSWER));
      request.onload = () => {
        if (request.status >= 200 && request.status < 300) resolve();
        else reject(failure(request.status, request.responseText));
      };
      const form = new FormData();
      form.append("file", file);
      request.send(form);
    });
  },
};

// The file is fetched and then handed to the browser to save.
async function save(path, filename) {
  const response = await send(path);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
