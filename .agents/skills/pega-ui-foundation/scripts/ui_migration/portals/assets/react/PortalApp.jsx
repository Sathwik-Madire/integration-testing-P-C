import React from 'react';
import { Routes, Route, Navigate, useParams, useNavigate } from 'react-router-dom';
import PortalShell from './PortalShell';
import RoleGate from './RoleGate';
import { useAuth, hasAnyRole } from './AuthContext';
import TaskInbox from './TaskInbox';
import HomePage from './HomePage';
import CreateCase from './CreateCase';
import NotMigrated from './NotMigrated';

/**
 * All migrated Pega portals as one React app (wrap in <BrowserRouter> and <AuthProvider user={...}>).
 *   config   portalConfig.js (generated)
 *   camunda  createCamundaClient({ version: 7 | 8, baseUrl })
 *   pages    optional components for page types the generator cannot build alone:
 *            { dashboards, reports, dataExplorer, caseList, inbox, followed, landing: { <ViewName>: Component },
 *              task: ({ taskId, onDone }) => <TaskFormPage .../> (from the questionnaire skill) }
 *   isVisible(navItem, user)  optional - evaluates Pega "visible when" conditions on nav items (see visible_when_js)
 */
export default function PortalApp({ config, camunda, pages = {}, isVisible }) {
  const user = useAuth();
  const mine = config.portals.filter((p) => hasAnyRole(user, p.roles));
  const preferred = (user.roles || []).map((r) => config.default_portal_by_role[r]).find((id) => mine.some((p) => p.id === id));
  const home = preferred || (mine[0] && mine[0].id);

  const pageFor = (portal, item) => {
    const base = `/${portal.id}`;
    switch (item.page) {
      case 'home': return pages.home ? <pages.home portal={portal} /> : <HomePage camunda={camunda} basePath={base} />;
      case 'worklist': return <TaskInbox camunda={camunda} basePath={base} />;
      case 'landing': {
        const C = pages.landing && item.landing && pages.landing[item.landing.view];
        return C ? <C /> : <NotMigrated item={item} />;
      }
      default: {
        const C = pages[item.page];
        return C ? <C portal={portal} item={item} /> : <NotMigrated item={item} />;
      }
    }
  };

  return (
    <Routes>
      <Route path="/" element={home ? <Navigate to={`/${home}`} replace /> : <p role="alert">No portal is granted to your roles.</p>} />
      {config.portals.map((portal) => (
        <Route key={portal.id} path={`/${portal.id}/*`} element={
          <RoleGate roles={portal.roles}>
            <PortalShell portal={portal} portals={config.portals} isVisible={isVisible}>
              <Routes>
                <Route index element={<Navigate to={(portal.navigation[0] || { path: '/work' }).path.slice(1)} replace />} />
                {portal.navigation.map((n) => <Route key={n.path} path={n.path.slice(1)} element={pageFor(portal, n)} />)}
                <Route path="work" element={<TaskInbox camunda={camunda} basePath={`/${portal.id}`} />} />
                <Route path="task/:taskId" element={<TaskRoute pages={pages} portal={portal} />} />
                <Route path="create/:processKey" element={<CreateRoute camunda={camunda} portal={portal} />} />
                <Route path="*" element={<NotMigrated />} />
              </Routes>
            </PortalShell>
          </RoleGate>
        } />
      ))}
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function TaskRoute({ pages, portal }) {
  const { taskId } = useParams();
  const nav = useNavigate();
  if (!pages.task) return <NotMigrated item={{ label: 'Task', pega_target: 'assignment' }} />;
  const T = pages.task;
  return <T taskId={taskId} onDone={() => nav(`/${portal.id}`)} />;
}

function CreateRoute({ camunda, portal }) {
  const { processKey } = useParams();
  const nav = useNavigate();
  const ct = portal.create_case_types.find((c) => c.process_key === processKey);
  if (!ct) return <NotMigrated item={{ label: processKey, pega_target: processKey }} />;
  return <CreateCase camunda={camunda} caseType={ct} onCreated={() => nav(`/${portal.id}`)} />;
}
