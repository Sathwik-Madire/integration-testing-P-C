import React, { useEffect, useMemo } from 'react';
import { Model } from 'survey-core';
import { Survey } from 'survey-react-ui';
import 'survey-core/survey-core.css';           // SurveyJS v2 stylesheet (v1 used 'survey-core/defaultV2.min.css')
import { registerPegaFunctions, toSurveyData, fromSurveyData, computeScore } from './surveyRuntime';

registerPegaFunctions();

/**
 * Renders one generated SurveyJS form.
 *   json       questionnaires/surveys/<FormId>.json
 *   variables  current Camunda process/task variables (nested objects allowed)
 *   onSubmit   (variables, { score }) => Promise  - usually camunda.completeTask(taskId, variables)
 *   readOnly   show without editing (e.g. case history)
 *   loadRows   optional (matrixName, url) => Promise<rows[]> for read-only tables backed by a Pega data page
 */
export default function QuestionnaireForm({ json, variables = {}, onSubmit, readOnly = false, loadRows }) {
  const model = useMemo(() => {
    const m = new Model(json);
    m.data = toSurveyData(json, variables);
    if (readOnly) m.mode = 'display';
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [json]);

  useEffect(() => {
    const handler = async (sender, options) => {
      if (!onSubmit) return;
      options.showSaveInProgress?.();
      try {
        await onSubmit(fromSurveyData(sender.data), { score: computeScore(json, sender.data) });
        options.showSaveSuccess?.();
      } catch (e) {
        options.showSaveError?.(String(e.message || e));
      }
    };
    model.onComplete.add(handler);
    return () => model.onComplete.remove(handler);
  }, [model, onSubmit, json]);

  useEffect(() => {
    if (!loadRows) return;
    model.getAllQuestions().forEach((q) => {
      const m = /Rows come from (D_\w+)/.exec(q.description || '');
      if (q.getType() === 'matrixdynamic' && m && !(q.value && q.value.length)) {
        loadRows(q.name, `/api/datapages/${m[1]}`).then((rows) => { q.value = rows; });
      }
    });
  }, [model, loadRows]);

  return <Survey model={model} />;
}
