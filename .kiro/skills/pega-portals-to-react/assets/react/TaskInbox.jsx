import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from './AuthContext';

/**
 * Pega "My Work" + work queues -> Camunda user tasks assigned to me or offered to my groups.
 * Works on Camunda 7 and 8 through camundaClient.js. (Camunda 8 Tasklist does not filter by candidate group for
 * visibility, so this list - not Tasklist - is what enforces "only my queues".)
 */
export default function TaskInbox({ camunda, basePath = '', refreshSeconds = 30 }) {
  const user = useAuth();
  const [state, setState] = useState({ tasks: [], loading: true, error: null });
  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const [mine, queues] = await Promise.all([
          camunda.listTasks({ assignee: user.id }),
          (user.groups || []).length ? camunda.listTasks({ candidateGroups: user.groups }) : Promise.resolve([]),
        ]);
        const all = new Map([...mine, ...queues].map((t) => [t.id, t]));
        if (live) setState({ tasks: [...all.values()].sort((a, b) => String(a.created).localeCompare(String(b.created))), loading: false, error: null });
      } catch (e) {
        if (live) setState({ tasks: [], loading: false, error: String(e.message || e) });
      }
    };
    load();
    const t = setInterval(load, refreshSeconds * 1000);
    return () => { live = false; clearInterval(t); };
  }, [camunda, user.id, (user.groups || []).join(','), refreshSeconds]);

  if (state.loading) return <p>Loading work…</p>;
  if (state.error) return <p role="alert">{state.error}</p>;
  return (
    <table style={{ borderCollapse: 'collapse', width: '100%' }}>
      <thead><tr><th align="left">Task</th><th align="left">Case</th><th align="left">Assigned to</th><th align="left">Created</th></tr></thead>
      <tbody>
        {state.tasks.map((t) => (
          <tr key={t.id}>
            <td><Link to={`${basePath}/task/${t.id}`}>{t.name}</Link></td>
            <td>{t.processInstanceId}</td>
            <td>{t.assignee || 'Queue'}</td>
            <td>{t.created ? new Date(t.created).toLocaleString() : ''}</td>
          </tr>
        ))}
        {!state.tasks.length && <tr><td colSpan={4}>No work right now.</td></tr>}
      </tbody>
    </table>
  );
}
