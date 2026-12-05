import React, { useEffect, useState } from 'react';
import QuestionnaireForm from './QuestionnaireForm';
import { formFor } from './forms';

/**
 * Work one Camunda user task with its migrated Pega form.
 *   camunda   createCamundaClient({ version: 7 | 8, baseUrl })  (see camundaClient.js)
 *   taskId    Camunda 7 task id / Camunda 8 userTaskKey
 * The task's form reference is "surveyjs:<FormId>" (camunda:formKey in C7, zeebe externalReference in C8).
 */
export default function TaskFormPage({ camunda, taskId, userId, onDone }) {
  const [state, setState] = useState({ loading: true });

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const task = await camunda.getTask(taskId);
        const json = formFor(task.formKey);
        const variables = await camunda.getTaskVariables(taskId);
        if (live) setState({ task, json, variables, error: json ? null : `No SurveyJS form for form key "${task.formKey}"` });
      } catch (e) {
        if (live) setState({ error: String(e.message || e) });
      }
    })();
    return () => { live = false; };
  }, [camunda, taskId]);

  if (state.loading && !state.task && !state.error) return <p>Loading task…</p>;
  if (state.error) return <p role="alert">{state.error}</p>;
  const { task, json, variables } = state;
  return (
    <section>
      <h2>{task.name}</h2>
      {!task.assignee && userId && (
        <button type="button" onClick={() => camunda.claimTask(taskId, userId).then(() => setState({ ...state, task: { ...task, assignee: userId } }))}>
          Claim
        </button>
      )}
      <QuestionnaireForm
        json={json}
        variables={variables}
        readOnly={!task.assignee}
        onSubmit={async (vars) => { await camunda.completeTask(taskId, vars); onDone && onDone(task); }}
      />
    </section>
  );
}
