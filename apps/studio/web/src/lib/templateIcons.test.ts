// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import TemplateIconRenderer, { IconRenderer, MAX_ICON_LENGTH, safeIconUri } from './templateIcons';

// A committed fixture, not a generated project: `projects/` is git-ignored, so a test cannot depend on it.
const SAMPLE = resolve(__dirname, '__fixtures__/connector-icons.bpmn');
const realIcons = (): string[] => [...readFileSync(SAMPLE, 'utf8').matchAll(/zeebe:modelerTemplateIcon="([^"]+)"/g)].map((m) => m[1]);
const SVG = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=';

describe('safeIconUri', () => {
  it('accepts the icons of the real BPMN', () => {
    const icons = realIcons();
    expect(icons.length).toBeGreaterThan(0);
    for (const icon of icons) expect(safeIconUri(icon)).toBe(icon);
  });
  it('accepts svg and png base64 data URIs', () => {
    expect(safeIconUri(SVG)).toBe(SVG);
    expect(safeIconUri('data:image/png;base64,iVBORw0KGgo=')).toBe('data:image/png;base64,iVBORw0KGgo=');
  });
  it.each([
    ['javascript:alert(1)'],
    ['data:text/html;base64,PHNjcmlwdD4='],
    ['data:image/svg+xml;utf8,<svg onload=alert(1)/>'],
    ['data:image/svg+xml;base64,not base64!!'],
    ['data:image/svg+xml;base64,'],
    ['data:image/svg+xml;base64,abc'],
    ['https://example.com/icon.png'],
    [' data:image/png;base64,iVBORw0KGgo='],
    ['data:image/png;base64,iVBORw0KGgo=\n'],
    ['data:image/gif;base64,R0lGODlhAQABAAAAACw='],
    ['data:image/png;base64,' + 'A'.repeat(MAX_ICON_LENGTH)],
    [''],
  ])('rejects %j', (value) => expect(safeIconUri(value)).toBeNull());
  it.each([[undefined], [null], [42], [{}], [['a']]])('rejects the non-string %j', (value) => expect(safeIconUri(value)).toBeNull());
  it('accepts a value exactly at the size limit', () => {
    const head = 'data:image/png;base64,';
    const fits = Math.floor((MAX_ICON_LENGTH - head.length) / 4) * 4;
    expect(safeIconUri(head + 'A'.repeat(fits))).not.toBeNull();
    expect(safeIconUri(head + 'A'.repeat(fits + 4))).toBeNull();
  });
});

// bpmn-js cannot lay out SVG in jsdom (no getBBox or transform lists), so the renderer is driven with a
// fake gfx and a fake bpmn renderer; the browser check covers the real bpmn-js.
const SVG_NS = 'http://www.w3.org/2000/svg';
type Attrs = Record<string, unknown>;
const shape = (type: string, attrs?: Attrs) => ({ width: 100, height: 80, businessObject: { $type: type, $attrs: attrs ?? {} } });

function setup() {
  const registered: { events: unknown; priority: number }[] = [];
  const eventBus = { on: (events: unknown, priority: number) => registered.push({ events, priority }) };
  const handled: string[] = [];
  const bpmnRenderer = {
    handlers: {
      'bpmn:Task': (parent: SVGElement) => {
        handled.push('bpmn:Task');
        const outline = document.createElementNS(SVG_NS, 'path');
        parent.appendChild(outline);
        return outline;
      },
    },
  };
  const renderer = new IconRenderer(eventBus, bpmnRenderer);
  return { renderer, registered, handled };
}
const gfx = () => document.createElementNS(SVG_NS, 'g');

describe('TemplateIconRenderer', () => {
  it('is a bpmn-js module that registers a renderer above the default one', () => {
    expect(TemplateIconRenderer.__init__).toEqual(['templateIconRenderer']);
    const { registered } = setup();
    expect(registered.length).toBeGreaterThan(0);
    for (const { priority } of registered) expect(priority).toBeGreaterThan(1000);
  });
  it('draws the plain task and one image for a task with a template icon', () => {
    const { renderer, handled } = setup();
    const task = shape('bpmn:ServiceTask', { 'zeebe:modelerTemplateIcon': SVG });
    expect(renderer.canRender(task)).toBe(true);
    const g = gfx();
    renderer.drawShape(g, task);
    const images = g.querySelectorAll('image');
    expect(images).toHaveLength(1);
    expect(handled).toEqual(['bpmn:Task']);
    expect(images[0].getAttribute('href')).toBe(SVG);
    expect(images[0].style.pointerEvents).toBe('none');
    expect(['x', 'y'].map((a) => images[0].getAttribute(a))).toEqual(['5', '5']);
    expect(['width', 'height'].map((a) => images[0].getAttribute(a))).toEqual(['18', '18']);
  });
  it('leaves a task without an icon to the default renderer', () => {
    const { renderer } = setup();
    expect(renderer.canRender(shape('bpmn:ServiceTask'))).toBe(false);
    expect(renderer.canRender(shape('bpmn:ServiceTask', { 'zeebe:taskDefinition': 'x' }))).toBe(false);
  });
  it('ignores hostile icons without throwing', () => {
    const { renderer } = setup();
    for (const icon of ['data:text/html;base64,PHNjcmlwdD4=', 'javascript:alert(1)', 'data:image/svg+xml;base64,' + 'A'.repeat(MAX_ICON_LENGTH), 42, null]) {
      const task = shape('bpmn:ServiceTask', { 'zeebe:modelerTemplateIcon': icon });
      expect(renderer.canRender(task)).toBe(false);
      const g = gfx();
      expect(() => renderer.drawShape(g, task)).not.toThrow();
      expect(g.querySelectorAll('image')).toHaveLength(0);
    }
  });
  it('ignores labels, other element types and shapes without attributes', () => {
    const { renderer } = setup();
    const attrs = { 'zeebe:modelerTemplateIcon': SVG };
    expect(renderer.canRender({ ...shape('bpmn:ServiceTask', attrs), labelTarget: {} })).toBe(false);
    expect(renderer.canRender(shape('bpmn:StartEvent', attrs))).toBe(false);
    expect(renderer.canRender({ width: 1, height: 1 })).toBe(false);
  });
});
