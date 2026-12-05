// Render a migrated Pega correspondence template to { subject, html, text } on the server.
// Requires dist/emails.mjs (run `npm run build` - see build-emails.mjs) - JSX is compiled once, not at runtime.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EMAILS, subjectFor } from './dist/emails.mjs';

export function templateIds() {
  return Object.keys(EMAILS);
}

/**
 * id      template id = component name in emails/index.js (e.g. "Approve")
 * data    case variables (Camunda process variables) - Pega merge fields read from here
 * params  Pega Param.* values (rarely needed)
 * sendId  send-site id from correspondence.json (chooses the right subject when one template has several senders)
 */
export function renderEmail(id, data = {}, params = {}, sendId) {
  const e = EMAILS[id];
  if (!e) throw new Error(`Unknown e-mail template "${id}". Known: ${templateIds().join(', ')}`);
  const body = renderToStaticMarkup(React.createElement(e.Component, { data, params }));
  const html = e.meta.doctype ? `<!${e.meta.doctype}>${body}` : body;
  return { subject: subjectFor(id, data, params, sendId), html, text: htmlToText(body) };
}

export function htmlToText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h\d|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Recipient resolution shared by both workers. Static values come from the BPMN (C7 input parameters / C8 task headers).
export function resolveRecipient(cfg, vars) {
  if (cfg.to) return cfg.to;
  if (cfg.toVariable) return String(cfg.toVariable).split('.').reduce((o, k) => (o == null ? undefined : o[k]), vars);
  if (cfg.toPartyRole) {
    const parties = vars.parties || vars.pyWorkParty || {};
    const p = parties[cfg.toPartyRole];
    return p && (p.email || p.pyEmail1);
  }
  return undefined;
}
