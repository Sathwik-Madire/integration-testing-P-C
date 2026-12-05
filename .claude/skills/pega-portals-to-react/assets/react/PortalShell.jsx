import React from 'react';
import { NavLink, Link } from 'react-router-dom';
import { useAuth, hasAnyRole } from './AuthContext';

/** Header + left navigation of one migrated Pega portal (Rule-Portal pyPrimaryNavPages). */
export default function PortalShell({ portal, portals = [], isVisible = () => true, children }) {
  const user = useAuth();
  const mine = portals.filter((p) => hasAnyRole(user, p.roles));
  const link = ({ isActive }) => ({ display: 'block', padding: '8px 12px', borderRadius: 6, textDecoration: 'none',
    color: 'inherit', background: isActive ? 'rgba(37,125,224,0.12)' : 'transparent', fontWeight: isActive ? 600 : 400 });
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(180px, 220px) 1fr', minHeight: '100vh' }}>
      <nav aria-label={portal.label} style={{ borderRight: '1px solid #e6e6e6', padding: 12 }}>
        <div style={{ fontWeight: 700, marginBottom: 12 }}>{portal.label}</div>
        {portal.navigation.filter((n) => isVisible(n, user)).map((n) => (
          <NavLink key={n.path} to={`/${portal.id}${n.path}`} style={link}>{n.label}</NavLink>
        ))}
        {portal.create_case_types.length > 0 && (
          <div style={{ marginTop: 16 }}>
            <div style={{ fontSize: 12, opacity: 0.7, padding: '0 12px' }}>Create</div>
            {portal.create_case_types.map((c) => (
              <NavLink key={c.process_key} to={`/${portal.id}/create/${c.process_key}`} style={link}>{c.label}</NavLink>
            ))}
          </div>
        )}
        {mine.length > 1 && (
          <div style={{ marginTop: 16, fontSize: 13 }}>
            Switch portal:{' '}
            {mine.filter((p) => p.id !== portal.id).map((p) => <Link key={p.id} to={`/${p.id}`} style={{ marginRight: 8 }}>{p.label}</Link>)}
          </div>
        )}
      </nav>
      <div>
        <header style={{ display: 'flex', justifyContent: 'flex-end', padding: '8px 16px', borderBottom: '1px solid #e6e6e6' }}>
          <span>{user.name || user.id}</span>
        </header>
        <main style={{ padding: 16 }}>{children}</main>
      </div>
    </div>
  );
}
