import { useId, useMemo, useState } from 'react';
import type { PegaChecks, PegaContentGroup, PegaUnreadRecord } from '../../../shared/types';

/** The most names shown under one kind before the rest are left to the filter: a long list never makes the page thousands of pixels tall. */
const NAMES_SHOWN = 200;
const number = (n: number): string => n.toLocaleString('en-US');
const same = (a: string, b: string): boolean => a.toLowerCase().includes(b.toLowerCase());

/** A scrollable block for a long list, focusable so the keyboard can scroll it. */
function Scroll({ label, children }: { label: string; children: React.ReactNode }) {
  return <div role="group" aria-label={label} tabIndex={0} className="mt-2 max-h-80 min-w-0 overflow-y-auto rounded-[6px] border border-rule p-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">{children}</div>;
}

function Unread({ item }: { item: PegaUnreadRecord }) {
  return (
    <li className="min-w-0 [overflow-wrap:anywhere]">
      <span className="font-medium">{item.typeTitle}</span>{item.name ? <>: {item.name}</> : null}
      <span className="block text-haze">{item.reason}</span>
      {item.effect && <span className="block text-haze">{item.effect}</span>}
      {item.technicalReason && (
        <details className="mt-0.5"><summary className="cursor-pointer text-small text-haze">Technical details</summary><span className="block text-small text-haze">Reason recorded by the reader: {item.technicalReason}</span></details>
      )}
    </li>
  );
}

/**
 * Every record the export lists that was not read, in plain words: what it is, why it was not read and what that means for the migration.
 * Real rules come first (they become a question in the planning interview); old change history follows, folded, because nothing about how the
 * application works is lost with it.
 */
export function RecordsNotRead({ records }: { records: PegaChecks['records'] }) {
  const unread = records.unread;
  if (!unread || records.total === null) return null;
  const rules = unread.filter((u) => u.kind === 'rule');
  const history = unread.filter((u) => u.kind === 'history');
  const total = records.unreadTotal ?? unread.length;
  return (
    <section aria-label="Records that were not read" className="mt-4 min-w-0 rounded-[10px] border border-rule bg-surface p-4">
      <h4 className="m-0 text-label font-semibold text-ink">Records not read{total > 0 ? ` (${number(total)})` : ''}</h4>
      {total === 0 ? (
        <p className="m-0 mt-2 text-label">Every record in the export was read.</p>
      ) : (
        <>
          {rules.length > 0 && (
            <div className="mt-2">
              <p className="m-0 text-label font-medium">Rules that could not be read ({number(rules.length)})</p>
              <ul aria-label="Rules that could not be read" className="m-0 mt-1 list-disc space-y-2 pl-5 text-label">{rules.map((u, i) => <Unread key={`${u.type}-${u.name}-${i}`} item={u} />)}</ul>
            </div>
          )}
          {history.length > 0 && (
            <details className="mt-3" open={rules.length === 0}>
              <summary className="cursor-pointer text-label font-medium">Old change history that could not be read ({number(history.length)}): nothing is lost</summary>
              <ul aria-label="Old change history that could not be read" className="m-0 mt-1 list-disc space-y-2 pl-5 text-label">{history.map((u, i) => <Unread key={`${u.type}-${u.name}-${i}`} item={u} />)}</ul>
            </details>
          )}
          {records.unreadTruncated && <p className="m-0 mt-2 text-small text-haze">Showing the first {number(unread.length)} of {number(total)} records that were not read.</p>}
        </>
      )}
    </section>
  );
}

function ReadGroup({ group, filter }: { group: PegaContentGroup; filter: string }) {
  const unread = new Set(group.unreadNames ?? []);
  const readNames = group.names.filter((n) => !unread.has(n));
  const shown = (filter === '' || same(group.title, filter) ? readNames : readNames.filter((n) => same(n, filter)));
  if (filter !== '' && shown.length === 0 && !same(group.title, filter)) return null;
  const readCount = group.readCount ?? group.count;
  return (
    <div className="mb-3 min-w-0 last:mb-0">
      <p className="m-0 font-medium">{group.title} <span className="font-normal text-haze">· {number(readCount)} of {number(group.count)} read</span></p>
      {group.countedOnly ? (
        <p className="m-0 text-haze">Counted, not listed (these hold personal data).</p>
      ) : shown.length === 0 ? (
        <p className="m-0 text-haze">{readCount > 0 ? 'The names are not listed for this kind.' : 'None of these were read.'}</p>
      ) : (
        <ul className="m-0 list-disc pl-5">
          {shown.slice(0, NAMES_SHOWN).map((n) => <li key={n} className="[overflow-wrap:anywhere]">{n}</li>)}
          {shown.length > NAMES_SHOWN && <li className="list-none text-haze">…and {number(shown.length - NAMES_SHOWN)} more. Type in the filter to find one.</li>}
        </ul>
      )}
    </div>
  );
}

/**
 * Every record that was read, by kind and in plain words, one click away and filterable (a real export holds thousands). A kind says how many of its
 * records were read, so a gap is visible next to the kind it belongs to.
 */
export function RecordsRead({ records, contents }: { records: PegaChecks['records']; contents: PegaChecks['contents'] }) {
  const [filter, setFilter] = useState('');
  const id = useId();
  const groups = useMemo(() => contents.groups, [contents.groups]);
  if (records.read === null || groups.length === 0) return null;
  return (
    <section aria-label="Records that were read" className="mt-4 min-w-0 rounded-[10px] border border-rule bg-surface p-4">
      <h4 className="m-0 text-label font-semibold text-ink">Records read ({number(records.read)} of {number(records.total ?? records.read)})</h4>
      <details className="mt-2">
        <summary className="cursor-pointer text-label">See the records that were read, by kind</summary>
        <label htmlFor={`${id}-f`} className="mt-3 block text-label font-medium">Filter by kind or name</label>
        <input id={`${id}-f`} type="search" value={filter} onChange={(e) => setFilter(e.target.value)} className="mt-1 block w-full max-w-sm rounded-[8px] border border-control bg-surface px-3 py-2 text-label" />
        <Scroll label="Records that were read, by kind">
          <div className="text-label">
            {groups.map((g) => <ReadGroup key={g.type} group={g} filter={filter} />)}
            {filter === '' && (contents.history > 0 || contents.dataRows > 0) && (
              <p className="m-0 text-haze">
                {contents.history > 0 ? `${number(contents.history)} history records (old change history, not rules)` : ''}
                {contents.history > 0 && contents.dataRows > 0 ? ' and ' : ''}
                {contents.dataRows > 0 ? `${number(contents.dataRows)} data rows saved with the export (counted, never listed)` : ''}.
              </p>
            )}
          </div>
        </Scroll>
      </details>
    </section>
  );
}
