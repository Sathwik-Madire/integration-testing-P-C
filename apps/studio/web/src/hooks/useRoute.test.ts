import { describe, expect, it } from 'vitest';
import { parseRoute, viewHref } from './useRoute';

describe('parseRoute', () => {
  it('knows the Migration page, and still falls back to the projects list', () => {
    expect(parseRoute('#/migration')).toEqual({ name: 'migration' });
    expect(parseRoute('#/migration/x')).toEqual({ name: 'projects' });
    expect(parseRoute('#/settings')).toEqual({ name: 'settings' });
    expect(parseRoute('#/p/invoice-approval')).toEqual({ name: 'project', slug: 'invoice-approval' });
  });

  it('knows the Pega start page, and sends an older link to a Pega project to the project itself', () => {
    expect(parseRoute('#/migration/pega')).toEqual({ name: 'pega' });
    expect(parseRoute('#/migration/pega/cable-connect')).toEqual({ name: 'project', slug: 'cable-connect' });
  });

  it('opens one output on a page of its own, and the link it builds reads back to the same file', () => {
    const href = viewHref('invoice-approval', 'resources/invoice.bpmn');
    expect(href).toBe('#/view/invoice-approval/resources%2Finvoice.bpmn');
    expect(parseRoute(href)).toEqual({ name: 'view', slug: 'invoice-approval', path: 'resources/invoice.bpmn' });
    expect(parseRoute('#/view/invoice-approval/%E0%A4%A')).toEqual({ name: 'projects' });
  });
});
