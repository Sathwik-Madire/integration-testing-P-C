# Entity List Example

A complete list of records in the stack `SKILL.md` specifies: TypeScript, no router, data only through `src/services/api.ts`, fetched by a hook that returns `{ data, loading, error }`. Read it only when generating a list of records or tasks.

## Contents

- Service: `src/services/api.ts`
- Constants: `src/constants.ts`
- Hook: `src/hooks/useRecords.ts`
- Component: `src/components/RecordList.tsx`
- Adapting it to the approved process

## Service: `src/services/api.ts`

```ts
const BASE = import.meta.env.VITE_API_BASE_URL ?? '';

export interface RecordItem {
  id: string;            // keys returned by the API stay strings
  referenceId?: string;
  name?: string;
  status: string;
  createdAt?: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { headers: { Accept: 'application/json' }, ...init });
  if (!res.ok) {
    // The backend answers errors as ProblemDetail; show its detail, never a stack trace.
    const problem = (await res.json().catch(() => null)) as { detail?: string } | null;
    throw new Error(problem?.detail ?? `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export const listRecords = () => request<RecordItem[]>('/api/records'); // the backend list endpoint of the approved plan
```

## Constants: `src/constants.ts`

```ts
// Copy from the approved BPMN table; never invent a value.
export const STATUSES = ['IN_PROGRESS', 'APPROVED', 'DENIED'] as const;
```

## Hook: `src/hooks/useRecords.ts`

```ts
import { useCallback, useEffect, useState } from 'react';
import { listRecords, type RecordItem } from '../services/api';

export function useRecords(refreshMs?: number) {
  const [data, setData] = useState<RecordItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const reload = useCallback(async (spinner = true) => {
    if (spinner) setLoading(true);
    setError('');
    try {
      setData(await listRecords());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load records');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
    if (!refreshMs) return undefined;
    const id = setInterval(() => void reload(false), refreshMs);
    return () => clearInterval(id);
  }, [reload, refreshMs]);

  return { data, loading, error, reload };
}
```

## Component: `src/components/RecordList.tsx`

```tsx
import { useState } from 'react';
import { STATUSES } from '../constants';
import { useRecords } from '../hooks/useRecords';

const label = (value: string) => value.replace(/_/g, ' ');

function StatCard({ title, value }: { title: string; value: number }) {
  return (
    <div className="rounded-xl border border-gray-200 bg-white px-5 py-4 shadow-sm">
      <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{title}</p>
      <p className="mt-1 text-3xl font-bold text-gray-900">{value}</p>
    </div>
  );
}

export default function RecordList() {
  const { data, loading, error, reload } = useRecords();
  const [filter, setFilter] = useState<string>('All');

  const displayed = filter === 'All' ? data : data.filter((r) => r.status === filter);

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="border-b border-gray-200 bg-white shadow-sm">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
          <h1 className="text-xl font-bold text-gray-900">Records</h1>
          <button
            onClick={() => void reload()}
            className="rounded-lg border border-gray-300 px-4 py-2 text-sm text-gray-600 hover:bg-gray-50"
          >
            Refresh
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-6 py-8">
        {error && (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <StatCard title="Total" value={data.length} />
          {STATUSES.map((s) => (
            <StatCard key={s} title={label(s)} value={data.filter((r) => r.status === s).length} />
          ))}
        </div>

        <div className="flex flex-wrap gap-2">
          {['All', ...STATUSES].map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={`rounded-full px-4 py-1.5 text-sm font-medium ${
                filter === f ? 'bg-blue-600 text-white' : 'border border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
              }`}
            >
              {label(f)}
            </button>
          ))}
        </div>

        {loading ? (
          <p className="py-24 text-center text-sm text-gray-400">Loading...</p>
        ) : displayed.length === 0 ? (
          <div className="rounded-xl border border-gray-200 bg-white py-16 text-center text-gray-400 shadow-sm">
            <p className="text-lg font-medium">No records</p>
            <p className="mt-1 text-sm">{filter !== 'All' ? 'Try a different filter.' : 'Start one from the process launcher.'}</p>
          </div>
        ) : (
          <div className="overflow-hidden rounded-xl border border-gray-200 shadow-sm">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-500">
                <tr>
                  <th className="px-5 py-3">Reference</th>
                  <th className="px-5 py-3">Name</th>
                  <th className="px-5 py-3">Status</th>
                  <th className="px-5 py-3">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 bg-white">
                {displayed.map((r) => (
                  <tr key={r.id} className="hover:bg-gray-50">
                    <td className="px-5 py-4"><code className="rounded bg-gray-100 px-2 py-1 text-xs text-gray-600">{r.referenceId ?? '-'}</code></td>
                    <td className="px-5 py-4 font-medium text-gray-900">{r.name ?? '-'}</td>
                    <td className="px-5 py-4">
                      <span className="inline-block rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-700">{label(r.status)}</span>
                    </td>
                    <td className="px-5 py-4 text-xs text-gray-400">{r.createdAt ? new Date(r.createdAt).toLocaleDateString() : '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </main>
    </div>
  );
}
```

## Adapting it to the approved process

- Replace `RecordItem`, `listRecords` and its path with the type and endpoint of the backend list; keep API keys as strings. For the task list use `/api/tasks`, pass `refreshMs` to the hook for the polling interval, and name the hook `useTaskList`.
- Replace `STATUSES` and the table columns with the statuses and fields of the approved BPMN and Workflow Contract; rename the component after the entity it lists and keep it in `src/components/`.
- Run `npm run build` afterwards: it type-checks the three files together.
