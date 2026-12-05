import React from 'react';
import TaskInbox from './TaskInbox';

/** Pega pyHome: announcements + "My work" (+ any extra widgets you pass in). */
export default function HomePage({ camunda, basePath, announcements = [], children }) {
  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {announcements.length > 0 && (
        <section aria-label="Announcements">{announcements.map((a, i) => <p key={i}>{a}</p>)}</section>
      )}
      <section aria-label="My work">
        <h2 style={{ marginTop: 0 }}>My work</h2>
        <TaskInbox camunda={camunda} basePath={basePath} />
      </section>
      {children}
    </div>
  );
}
