import type { DocumentFinding, SecretChange } from '../../../shared/types';

/** Where one secret is: the file inside a zip when there is one, and the line when the file is laid out in lines. */
const place = (c: SecretChange): string => (c.file ? (c.line === null ? c.file : `${c.file}, line ${c.line}`) : c.line === null ? 'In the document' : `Line ${c.line}`);

/**
 * What happens to the secrets Studio found in an uploaded file, said before anything is saved: each place, a masked sample of what is there, and
 * the example it becomes. A plain text file is cleaned by Studio when the person chooses to use it; a Word, Excel or PDF file cannot be, so the
 * person is asked to fix it or to keep it as it is. The secret itself is never part of what is shown.
 */
export function SecretChanges({ finding }: { finding: DocumentFinding }) {
  const changes = finding.changes ?? [];
  if (changes.length === 0 && finding.redactable === undefined) return null;
  return (
    <div className="mt-1 text-small">
      {finding.redactable === true ? (
        <p className="m-0 text-haze">If you use this file, Studio replaces {changes.length === 1 ? 'it' : 'these'} with {changes.length === 1 ? 'an example' : 'examples'} of the same kind. The text you uploaded is not kept.</p>
      ) : (
        <p className="m-0 text-haze">Studio cannot change this kind of file. Remove the secret and upload it again, or choose to use it as it is.</p>
      )}
      {changes.length > 0 && (
        <ul aria-label="Secrets found" className="m-0 mt-1 list-none space-y-0.5 p-0">
          {changes.map((c, i) => (
            <li key={`${c.kind}-${c.line ?? 'x'}-${i}`}>
              <span className="text-haze">{place(c)} · {c.kind}: </span>
              <code className="rounded-[6px] bg-raised px-1 font-mono">{c.masked}</code>
              {finding.redactable === true && <> <span aria-hidden="true">→</span><span className="sr-only"> becomes </span> <code className="rounded-[6px] bg-raised px-1 font-mono">{c.becomes}</code></>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
