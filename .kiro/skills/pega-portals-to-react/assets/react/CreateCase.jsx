import React, { useState } from 'react';
import { useAuth } from './AuthContext';

/**
 * Pega "Create <case type>" -> start the Camunda process. The first user task (the Pega create form) then appears in
 * the creator's inbox; pass `initialForm` to render a SurveyJS create screen here instead.
 */
export default function CreateCase({ camunda, caseType, onCreated, initialForm }) {
  const user = useAuth();
  const [state, setState] = useState({ busy: false, error: null });
  const start = async (variables = {}) => {
    setState({ busy: true, error: null });
    try {
      // pxCreateOperator: Pega flows route re-work to the case creator - keep the same variable name
      const r = await camunda.startProcess(caseType.process_key, { ...variables, pxCreateOperator: user.id });
      setState({ busy: false, error: null });
      onCreated && onCreated(r);
    } catch (e) {
      setState({ busy: false, error: String(e.message || e) });
    }
  };
  return (
    <section>
      <h2>Create {caseType.label}</h2>
      {state.error && <p role="alert">{state.error}</p>}
      {initialForm ? initialForm(start) : (
        <button type="button" disabled={state.busy} onClick={() => start()}>{state.busy ? 'Creating…' : `Create ${caseType.label}`}</button>
      )}
    </section>
  );
}
