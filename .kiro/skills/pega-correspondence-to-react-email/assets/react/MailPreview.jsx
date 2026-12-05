import React from 'react';
import { EMAILS, subjectFor } from './index';

/**
 * In-app preview of a migrated Pega e-mail (case history, "resend" screens, template review with the business).
 * The template is a normal React component, so it renders directly - no HTML strings, no dangerouslySetInnerHTML.
 */
export default function MailPreview({ id, data = {}, params = {}, sendId }) {
  const e = EMAILS[id];
  if (!e) return <p role="alert">Unknown template {id}</p>;
  const Body = e.Component;
  return (
    <article style={{ border: '1px solid #ddd', borderRadius: 6, padding: 16, maxWidth: 720 }}>
      <header style={{ borderBottom: '1px solid #eee', marginBottom: 12, paddingBottom: 8 }}>
        <div><strong>Subject:</strong> {subjectFor(id, data, params, sendId)}</div>
        <small>Pega rule: {e.meta.pegaRule}</small>
      </header>
      <Body data={data} params={params} />
    </article>
  );
}
