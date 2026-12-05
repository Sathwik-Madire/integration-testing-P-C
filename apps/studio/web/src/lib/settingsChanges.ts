import type { SettingsInfo } from '../../../shared/types';

/** One thing that was added, changed or removed in Settings, in words a person can read. */
export interface Change {
  kind: 'added' | 'changed' | 'removed';
  /** What it is: "Coding agent", "Model", "Effort"... */
  what: string;
  from?: string;
  to?: string;
  /** The whole sentence, e.g. "Model changed from GPT-6-Sol to GPT-5.6-Terra". */
  text: string;
}

const CLI_DEFAULT = "the CLI's own default";
const cap = (v: string): string => v.charAt(0).toUpperCase() + v.slice(1);

interface Field {
  what: string;
  /** The value as it should read, or null when there is none. */
  read: (s: SettingsInfo, agentLabel: (id: string | null) => string) => string | null;
  /** What it means when there is none any more. */
  gone: string;
}

const FIELDS: Field[] = [
  { what: 'Coding agent', read: (s, label) => (s.agentId ? label(s.agentId) : null), gone: 'no coding agent is selected any more' },
  { what: 'Program path', read: (s) => s.executablePath, gone: 'no program path is set' },
  { what: 'Runs through WSL', read: (s) => (s.wsl ? `yes (${s.wsl.distro})` : null), gone: 'it runs on Windows again' },
  { what: 'Runs outside the protected environment', read: (s) => (s.allowUnprotectedRuns ? 'allowed' : null), gone: 'they are refused again' },
  { what: 'Model', read: (s) => s.model || null, gone: `${CLI_DEFAULT} is used again` },
  { what: 'Effort', read: (s) => (s.effort ? cap(s.effort) : null), gone: `${CLI_DEFAULT} is used again` },
  { what: 'Camunda version for new projects', read: (s) => s.camundaVersion, gone: "the table's default is used again" },
  { what: 'Camunda 7 version for new projects', read: (s) => s.camunda7Version ?? null, gone: "the table's default is used again" },
];

/**
 * What differs between the settings before a save and the settings after it, field by field: what was added, what changed (from what to what),
 * and what was removed (and what applies instead). Nothing is listed for a field that stayed the same.
 */
export function diffSettings(before: SettingsInfo | null, after: SettingsInfo, agentLabel: (id: string | null) => string): Change[] {
  const out: Change[] = [];
  for (const field of FIELDS) {
    const was = before ? field.read(before, agentLabel) : null;
    const now = field.read(after, agentLabel);
    if (was === now) continue;
    if (was === null && now !== null) out.push({ kind: 'added', what: field.what, to: now, text: `${field.what} set to ${now}` });
    else if (was !== null && now === null) out.push({ kind: 'removed', what: field.what, from: was, text: `${field.what} removed (was ${was}): ${field.gone}` });
    else if (was !== null && now !== null) out.push({ kind: 'changed', what: field.what, from: was, to: now, text: `${field.what} changed from ${was} to ${now}` });
  }
  return out;
}
