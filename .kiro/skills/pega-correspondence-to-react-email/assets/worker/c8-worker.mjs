// Camunda 8 job worker: job type "pega-send-correspondence".
// BPMN (generated in camunda8/): <zeebe:taskDefinition type="pega-send-correspondence"/>
//   task headers: template (component id), sendId, to | toVariable | toPartyRole, account
// Connection settings come from the standard Camunda 8 SDK environment variables (ZEEBE_ADDRESS / ZEEBE_GRPC_ADDRESS,
// ZEEBE_CLIENT_ID, ZEEBE_CLIENT_SECRET, CAMUNDA_OAUTH_URL, ... - see the @camunda8/sdk README for your setup).
// RENDER_ONLY=true -> only returns mailSubject / mailHtml so the out-of-the-box Email connector can send it.
import { Camunda8 } from '@camunda8/sdk';
import { renderEmail, resolveRecipient } from './renderEmail.mjs';
import { sendMail } from './mailer.mjs';

const zeebe = new Camunda8().getZeebeGrpcApiClient();

zeebe.createWorker({
  taskType: 'pega-send-correspondence',
  taskHandler: async (job) => {
    const cfg = job.customHeaders;
    const vars = job.variables;
    try {
      const mail = renderEmail(cfg.template, vars, {}, cfg.sendId);
      if (String(process.env.RENDER_ONLY) === 'true') {
        return job.complete({ mailSubject: mail.subject, mailHtml: mail.html });
      }
      const r = await sendMail({ account: cfg.account, to: resolveRecipient(cfg, vars), subject: mail.subject, html: mail.html, text: mail.text });
      return job.complete({ mailSubject: mail.subject, mailMessageId: r.messageId });
    } catch (e) {
      return job.fail({ errorMessage: String(e.message || e).slice(0, 500), retries: Math.max((job.retries ?? 3) - 1, 0), retryBackOff: 60000 });
    }
  },
});
