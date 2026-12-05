// Camunda 7 external-task worker: topic "pega-send-correspondence".
// BPMN (generated in camunda7/): <serviceTask camunda:type="external" camunda:topic="pega-send-correspondence">
//   input parameters: template (component id), sendId, to | toVariable | toPartyRole, account
// Env: CAMUNDA7_URL (default http://localhost:8080/engine-rest), RENDER_ONLY=true to only set mailSubject/mailHtml.
import { Client, logger, Variables } from 'camunda-external-task-client-js';
import { renderEmail, resolveRecipient } from './renderEmail.mjs';
import { sendMail } from './mailer.mjs';

const client = new Client({
  baseUrl: process.env.CAMUNDA7_URL || 'http://localhost:8080/engine-rest',
  use: logger,
  asyncResponseTimeout: 10000,
});

client.subscribe('pega-send-correspondence', async ({ task, taskService }) => {
  const vars = task.variables.getAll();
  const cfg = { template: vars.template, sendId: vars.sendId, to: vars.to, toVariable: vars.toVariable,
    toPartyRole: vars.toPartyRole, account: vars.account };
  try {
    const mail = renderEmail(cfg.template, vars, {}, cfg.sendId);
    const out = new Variables();
    out.set('mailSubject', mail.subject);
    if (String(process.env.RENDER_ONLY) === 'true') {
      out.set('mailHtml', mail.html);
    } else {
      const r = await sendMail({ account: cfg.account, to: resolveRecipient(cfg, vars), subject: mail.subject, html: mail.html, text: mail.text });
      out.set('mailMessageId', r.messageId);
    }
    await taskService.complete(task, out);
  } catch (e) {
    const retries = task.retries == null ? 3 : task.retries - 1;
    await taskService.handleFailure(task, { errorMessage: String(e.message || e).slice(0, 500), errorDetails: String(e.stack || ''),
      retries: Math.max(retries, 0), retryTimeout: 60000 });
  }
});
