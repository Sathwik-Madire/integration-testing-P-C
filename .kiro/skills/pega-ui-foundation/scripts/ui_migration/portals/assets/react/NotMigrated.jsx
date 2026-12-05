import React from 'react';

/** Placeholder for Pega portal pages that have no generated React page (shown so the gap is visible, not hidden). */
export default function NotMigrated({ item }) {
  return (
    <section role="status">
      <h2>{item ? item.label : 'Page'}</h2>
      <p>This Pega page ({item ? item.pega_target : 'unknown'}) is not migrated yet. See portals/issues.json.</p>
    </section>
  );
}
