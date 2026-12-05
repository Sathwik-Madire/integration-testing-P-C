import type { Router } from 'express';
import { HttpError } from './errors.js';
import { classById } from './permissions.js';
import type { Runner } from './runner.js';

export interface PermissionRouteDeps {
  runner: Runner;
  exists: (slug: string) => boolean;
}

/** What one accepted or declined kind of permission looks like to the page: plain words only. */
const described = (classId: string): { classId: string; title: string; explanation: string } | null => {
  const cls = classById(classId);
  return cls ? { classId, title: cls.title, explanation: cls.explanation } : null;
};

/**
 * The person's answers to the questions the agent's refusals raise in the chat. The decision is kept per project in Studio's own data folder
 * (permissions.ts) and an accepted class is handed to the agent's own launch at its next start; Studio never runs the permitted command itself.
 */
export function registerPermissionRoutes(api: Router, deps: PermissionRouteDeps): void {
  const need = (slug: string): string => {
    if (!deps.exists(slug)) throw new HttpError('There is no such project.', 404);
    return slug;
  };

  api.get('/projects/:slug/permissions', (req, res) => {
    const slug = need(String(req.params.slug));
    const { allowed, declined } = deps.runner.permissions.decisions(slug);
    res.json({
      pending: deps.runner.pendingPermission(slug),
      allowed: allowed.flatMap((c) => described(c) ?? []),
      declined: declined.flatMap((c) => described(c) ?? []),
    });
  });

  api.post('/projects/:slug/permissions/:id/decision', (req, res) => {
    const slug = need(String(req.params.slug));
    const decision = (req.body as { decision?: unknown } | undefined)?.decision;
    if (decision !== 'allow' && decision !== 'decline') throw new HttpError('Say Accept or Decline.', 400);
    res.json({ permission: deps.runner.decidePermission(slug, String(req.params.id), decision) });
  });
}
