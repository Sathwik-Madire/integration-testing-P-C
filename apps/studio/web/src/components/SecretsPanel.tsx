import { CircleAlert, CircleCheck, CircleDashed, Info } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import type {
  SecretReference,
  SecretRow,
  SecretsView,
} from "../../../shared/types";
import { api } from "../api/client";
import { field, primary, secondary } from "../lib/ui";
import { NeedsAdmin } from './NeedsAdmin';

export interface SecretsApi {
  get: (slug: string) => Promise<SecretsView>;
  set: (
    slug: string,
    name: string,
    ref: SecretReference,
  ) => Promise<SecretsView>;
  clear: (slug: string, name: string) => Promise<SecretsView>;
  useFile: (slug: string, path: string) => Promise<SecretsView>;
}

const realApi: SecretsApi = {
  get: (s) => api.secrets(s),
  set: (s, n, r) => api.setSecret(s, n, r),
  clear: (s, n) => api.clearSecret(s, n),
  useFile: (s, p) => api.useSecretsFile(s, p),
};

const SOURCE_LABEL: Record<SecretReference["source"], string> = {
  env: "An environment variable",
  file: "A file on this computer",
  manager: "A secret manager",
  later: "Decide later",
};
const PLACEHOLDER: Record<SecretReference["source"], string> = {
  env: "Variable NAME, for example C7_DB_PASSWORD",
  file: "Full path, outside this project",
  manager: "Path or id, for example kv/data/camunda",
  later: "",
};
const errText = (e: unknown) =>
  e instanceof Error ? e.message : "Could not save your answer.";

const STATUS = {
  set: { word: "Found", tone: "text-buoy", Icon: CircleCheck },
  missing: {
    word: "Not found where you said",
    tone: "text-reef",
    Icon: CircleAlert,
  },
  "not-checked": {
    word: "Not checked (secret manager)",
    tone: "text-haze",
    Icon: Info,
  },
  unreferenced: {
    word: "Needs your answer",
    tone: "text-lantern",
    Icon: CircleDashed,
  },
  later: { word: "Decide later", tone: "text-haze", Icon: CircleDashed },
} as const;

function Row({
  row,
  busy,
  onSave,
  onClear,
}: {
  row: SecretRow;
  busy: boolean;
  onSave: (name: string, ref: SecretReference) => void;
  onClear: (name: string) => void;
}) {
  const id = useId();
  const [source, setSource] = useState<SecretReference["source"]>(
    row.reference?.source ?? "env",
  );
  const [ref, setRef] = useState(
    row.reference?.ref ?? (row.reference ? "" : row.name),
  );
  const status = STATUS[row.presence];
  const unchanged =
    row.reference !== null &&
    row.reference.source === source &&
    (row.reference.ref ?? "") === (source === "later" ? "" : ref.trim());
  return (
    <li className="border-t border-rule py-3 first:border-t-0">
      <p className="m-0 flex flex-wrap items-baseline gap-x-2">
        <span className="font-mono font-semibold">{row.name}</span>
        <span className="text-small text-haze">
          {row.kind === "secret" ? "secret" : "setting"}
          {row.required ? "" : " · optional"}
        </span>
      </p>
      <p className="m-0 text-small text-haze">
        {row.purpose}. Used by {row.usedBy.join(", ")}.
      </p>
      <div className="mt-2 grid gap-2 sm:grid-cols-[13rem_minmax(0,1fr)_auto]">
        <div>
          <label
            htmlFor={`${id}-s`}
            className="sr-only"
          >{`${row.name}: where it lives`}</label>
          <select
            id={`${id}-s`}
            value={source}
            disabled={busy}
            onChange={(e) =>
              setSource(e.target.value as SecretReference["source"])
            }
            className={field}
          >
            {(Object.keys(SOURCE_LABEL) as SecretReference["source"][]).map(
              (s) => (
                <option key={s} value={s}>
                  {SOURCE_LABEL[s]}
                </option>
              ),
            )}
          </select>
        </div>
        <div>
          <label
            htmlFor={`${id}-r`}
            className="sr-only"
          >{`${row.name}: name, path or id`}</label>
          <input
            id={`${id}-r`}
            value={source === "later" ? "" : ref}
            disabled={busy || source === "later"}
            onChange={(e) => setRef(e.target.value)}
            placeholder={PLACEHOLDER[source]}
            autoComplete="off"
            spellCheck={false}
            className={field}
          />
        </div>
        <NeedsAdmin action="secrets.write">
        <button
          type="button"
          className={row.reference ? secondary : primary}
          disabled={busy || unchanged}
          onClick={() =>
            onSave(
              row.name,
              source === "later" ? { source } : { source, ref: ref.trim() },
            )
          }
        >
          Save
        </button>
        </NeedsAdmin>
      </div>
      <p
        className={`m-0 mt-1 inline-flex items-center gap-1.5 text-label ${status.tone}`}
      >
        <status.Icon size={15} aria-hidden="true" /> {status.word}
        {row.reference && (
          <NeedsAdmin action="secrets.write">
          <button
            type="button"
            className="ml-2 text-haze underline underline-offset-4 hover:text-ink"
            disabled={busy}
            onClick={() => onClear(row.name)}
          >
            Clear
          </button>
          </NeedsAdmin>
        )}
      </p>
    </li>
  );
}

/**
 * Where the person keeps the secrets and settings the migration needs. Studio asks "where does it live?" and records only the answer: a variable's name,
 * a file outside the project, a secret-manager id. It never asks for, stores or shows a value, and says so; the agent and the reports see names only.
 * Shown once the migration has worked out which names it needs.
 */
export function SecretsPanel({
  slug,
  refreshKey,
  io = realApi,
}: {
  slug: string;
  refreshKey?: unknown;
  io?: SecretsApi;
}) {
  const [view, setView] = useState<SecretsView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState("");
  // Once every required name has a place, the box folds into a short summary; the person can open it again to change one.
  const [reopened, setReopened] = useState(false);
  const fileId = useId();

  const load = useCallback(() => {
    let current = true;
    Promise.resolve()
      .then(() => io.get(slug))
      .then(
        (v) => current && setView(v),
        () => current && setView(null),
      );
    return () => {
      current = false;
    };
  }, [io, slug]);
  useEffect(() => load(), [load, refreshKey]);

  async function run(action: () => Promise<SecretsView>) {
    setBusy(true);
    setError(null);
    try {
      setView(await action());
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  if (!view || view.secrets.length === 0) return null;
  if (view.waiting === 0 && !reopened) {
    const placed = (r: SecretRow) =>
      r.reference
        ? r.reference.source === "later"
          ? "decide later"
          : `${SOURCE_LABEL[r.reference.source].toLowerCase()} ${r.reference.ref ?? ""}`.trim()
        : "not placed (optional)";
    return (
      <section
        aria-label="Where your secrets live"
        className="max-w-3xl rounded-[8px] border border-rule bg-surface px-4 py-3"
      >
        <p className="m-0 text-small font-semibold text-haze">Studio</p>
        <h3 className="m-0 mt-1 text-body font-semibold">
          Your secrets and settings are placed
        </h3>
        <ul className="m-0 mt-2 list-none p-0">
          {view.secrets.map((r) => (
            <li key={r.name} className="py-0.5 text-small">
              <span className="font-mono font-semibold">{r.name}</span>:{" "}
              {placed(r)}
            </li>
          ))}
        </ul>
        <NeedsAdmin action="secrets.write">
        <button
          type="button"
          className={`${secondary} mt-2`}
          onClick={() => setReopened(true)}
        >
          Change where they live
        </button>
        </NeedsAdmin>
      </section>
    );
  }
  return (
    <section
      aria-label="Where your secrets live"
      className="max-w-3xl rounded-[8px] border border-rule bg-surface px-4 py-3"
    >
      <p className="m-0 text-small font-semibold text-haze">Studio</p>
      <h3 className="m-0 mt-1 text-body font-semibold">
        {view.waiting > 0
          ? "Where do your secrets and settings live?"
          : "Your secrets and settings"}
      </h3>
      <p className="m-0 mt-1 max-w-prose text-small text-haze">
        {view.waiting > 0
          ? `${view.waiting} of ${view.secrets.length} still need an answer. `
          : ""}
        Tell Studio where each one is kept. It records only the place, never the
        value: nothing secret is typed here, shown in the chat, written into a
        model or printed in a report.
      </p>
      <div className="mt-3 max-w-prose">
        <label htmlFor={fileId} className="block text-label font-semibold">
          Do you keep them all in one file?
        </label>
        <div className="mt-1 flex flex-wrap gap-2">
          <input
            id={fileId}
            value={file}
            disabled={busy}
            onChange={(e) => setFile(e.target.value)}
            placeholder="Full path of an .env file outside this project"
            autoComplete="off"
            spellCheck={false}
            className={`${field} min-w-0 flex-1`}
          />
          <NeedsAdmin action="secrets.write">
          <button
            type="button"
            className={secondary}
            disabled={busy || file.trim() === ""}
            onClick={() => void run(() => io.useFile(slug, file.trim()))}
          >
            Use this file
          </button>
          </NeedsAdmin>
        </div>
        <p className="m-0 mt-1 text-small text-haze">
          Studio reads only the names in the file, and points every matching one
          at it.
        </p>
      </div>
      <ul className="m-0 mt-2 list-none p-0">
        {view.secrets.map((r) => (
          <Row
            key={`${r.name}:${r.reference?.source ?? ""}:${r.reference?.ref ?? ""}`}
            row={r}
            busy={busy}
            onSave={(name, ref) => void run(() => io.set(slug, name, ref))}
            onClear={(name) => void run(() => io.clear(slug, name))}
          />
        ))}
      </ul>
      <div aria-live="polite" className="min-h-5 text-label">
        {error && (
          <span role="alert" className="text-reef">
            {error}
          </span>
        )}
      </div>
    </section>
  );
}
