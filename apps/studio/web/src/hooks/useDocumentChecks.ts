import { useCallback, useEffect, useRef } from 'react';
import type { DocumentChecks, DocumentReport, UploadKind } from '../../../shared/types';
import { bundleEntryKey } from '../../../shared/bundle';
import { api } from '../api/client';
import { getSlice, useStored } from '../state/store';

export const CHECK_FAILED = 'Studio could not check this file, so it was not uploaded.';

const CHECKING_NOTE = 'Checking your files…';
const BLOCKED_NOTE = 'Remove the blocked files to continue.';
const NEEDS_OK_NOTE = 'For each file marked Check this, choose Use anyway or remove it.';

/** Files chosen in quick succession are checked in one request. */
const DEBOUNCE_MS = 150;

/** What the person sees for one chosen file: still being checked, or the result and whether they said to use it anyway. */
export type CheckView =
  | { state: 'checking' }
  /** `acknowledgedEntries` holds the paths of the files inside a zip that the person chose to use anyway. */
  | { state: 'done'; report: DocumentReport; acknowledged: boolean; acknowledgedEntries: ReadonlySet<string> };

export interface CheckedGroups {
  requirements: File[];
  organization: File[];
}

const keyOf = (kind: UploadKind, file: File) => `${kind}|${file.name}|${file.size}`;

const couldNotCheck = (name: string): DocumentReport => ({
  name, verdict: 'block', looksLikeBrd: null, findings: [{ id: 'check-failed', severity: 'block', message: CHECK_FAILED }],
});

/**
 * Asks Studio to check each chosen file once, right after it is chosen, and remembers the answer and any "use anyway".
 * Nothing continues while a file is still being checked, is blocked, or is warned without the person's OK.
 * The `storeKey` is required: the answers and the "use anyway" choices are kept with the page's draft, so leaving the page and coming back shows
 * them again and does not check the same files a second time. The page keeps the chosen files under the same key (`useStored`), so a page can never
 * keep the OK and lose the file. Clear them with `forget` once the files are saved or dropped.
 */
const NO_REPORTS: Record<string, DocumentReport> = {};
const NO_KEYS: ReadonlySet<string> = new Set();

export function useDocumentChecks(groups: CheckedGroups, check: ((requirements: File[], organization: File[]) => Promise<DocumentChecks>) | undefined, storeKey: string) {
  const base = storeKey;
  check ??= api.checkDocuments;
  const [reports, setReports] = useStored<Record<string, DocumentReport>>(`${base}/reports`, NO_REPORTS);
  const [acknowledged, setAcknowledged] = useStored<ReadonlySet<string>>(`${base}/ack`, NO_KEYS);
  const [acknowledgedEntries, setAcknowledgedEntries] = useStored<ReadonlySet<string>>(`${base}/ackEntries`, NO_KEYS);
  const requested = useRef(new Set<string>());
  const latest = useRef(groups);
  latest.current = groups;
  const checker = useRef(check);
  checker.current = check;

  const signature = [...groups.requirements.map((f) => keyOf('requirements', f)), ...groups.organization.map((f) => keyOf('organization', f))].join('\n');

  useEffect(() => {
    const timer = setTimeout(() => {
      const answered = getSlice<Record<string, DocumentReport>>(`${base}/reports`, NO_REPORTS);
      const fresh = (kind: UploadKind) => latest.current[kind].filter((f) => !requested.current.has(keyOf(kind, f)) && !(keyOf(kind, f) in answered));
      const sent = { requirements: fresh('requirements'), organization: fresh('organization') };
      if (sent.requirements.length === 0 && sent.organization.length === 0) return;
      for (const kind of ['requirements', 'organization'] as const) sent[kind].forEach((f) => requested.current.add(keyOf(kind, f)));
      const store = (answer: (kind: UploadKind, file: File, index: number) => DocumentReport) =>
        setReports((current) => {
          const next = { ...current };
          for (const kind of ['requirements', 'organization'] as const) sent[kind].forEach((f, i) => { next[keyOf(kind, f)] = answer(kind, f, i); });
          return next;
        });
      checker.current(sent.requirements, sent.organization).then(
        (result) => store((kind, f, i) => result[kind][i] ?? couldNotCheck(f.name)),
        () => store((_kind, f) => couldNotCheck(f.name)),
      );
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [signature, base]);

  const view = useCallback(
    (kind: UploadKind, file: File): CheckView => {
      const key = keyOf(kind, file);
      const report = reports[key];
      if (!report) return { state: 'checking' };
      const prefix = `${key}|`;
      const entries = new Set([...acknowledgedEntries].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)));
      return { state: 'done', report, acknowledged: acknowledged.has(key), acknowledgedEntries: entries };
    },
    [reports, acknowledged, acknowledgedEntries],
  );

  const acknowledge = useCallback((kind: UploadKind, file: File, on: boolean) => {
    setAcknowledged((current) => {
      const next = new Set(current);
      if (on) next.add(keyOf(kind, file));
      else next.delete(keyOf(kind, file));
      return next;
    });
  }, []);

  /** "Use anyway" for one file inside a zip, which is asked for apart from the zip's own warning. */
  const acknowledgeEntry = useCallback((kind: UploadKind, file: File, entryPath: string, on: boolean) => {
    setAcknowledgedEntries((current) => {
      const next = new Set(current);
      const key = `${keyOf(kind, file)}|${entryPath}`;
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  /** Drops what is kept about a file the person removed. */
  const forget = useCallback((kind: UploadKind, file: File) => {
    const key = keyOf(kind, file);
    const without = <T,>(rest: Record<string, T>) => Object.fromEntries(Object.entries(rest).filter(([k]) => k !== key));
    requested.current.delete(key);
    setReports((current) => without(current));
    setAcknowledged((current) => new Set([...current].filter((k) => k !== key)));
    setAcknowledgedEntries((current) => new Set([...current].filter((k) => !k.startsWith(`${key}|`))));
  }, [setReports, setAcknowledged, setAcknowledgedEntries]);

  /** Replaces the results with the ones a refused upload came back with, matched to the files in the order they were sent. */
  const refresh = useCallback((answer: DocumentChecks) => {
    setReports((current) => {
      const next = { ...current };
      for (const kind of ['requirements', 'organization'] as const) {
        latest.current[kind].forEach((f, i) => {
          const report = answer[kind][i];
          if (report) next[keyOf(kind, f)] = report;
        });
      }
      return next;
    });
  }, []);

  let checking = false;
  let blocked = false;
  let needsOk = false;
  const names: string[] = [];
  for (const kind of ['requirements', 'organization'] as const) {
    for (const f of groups[kind]) {
      const v = view(kind, f);
      if (v.state === 'checking') checking = true;
      else if (v.report.verdict === 'block') blocked = true;
      else if (v.report.verdict === 'warn') {
        // A zip's own warning is acknowledged by the zip's name, each warned file inside it by `zip!path`; the other warnings by the file's name.
        const own = !v.report.bundle || v.report.findings.some((x) => x.severity === 'warn');
        if (own) {
          if (v.acknowledged) names.push(f.name);
          else needsOk = true;
        }
        for (const e of v.report.bundle?.entries ?? []) {
          if (e.verdict !== 'warn') continue;
          if (v.acknowledgedEntries.has(e.path)) names.push(bundleEntryKey(f.name, e.path));
          else needsOk = true;
        }
      }
    }
  }

  return {
    view, acknowledge, acknowledgeEntry, refresh, forget,
    /** Nothing is being checked, nothing is blocked, and every warning has been OK'd. */
    canContinue: !checking && !blocked && !needsOk,
    /** Why continuing has to wait, in plain words, or null when it need not. */
    waitingFor: checking ? CHECKING_NOTE : blocked ? BLOCKED_NOTE : needsOk ? NEEDS_OK_NOTE : null,
    /** The names of the warned files the person chose to use anyway. */
    acknowledgedNames: names,
  };
}

/** The reports a refused upload brought back, when it brought any. */
export const reportsOf = (error: unknown): DocumentChecks | undefined => (error as { reports?: DocumentChecks } | null)?.reports;
