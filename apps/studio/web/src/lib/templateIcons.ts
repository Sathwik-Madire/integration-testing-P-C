/*
 * Camunda connector icons in the diagram.
 *
 * Discovery (read from the published packages, 2026-10-22):
 * - bpmn-js-element-templates 2.40.0 has no icon renderer. It only writes `zeebe:modelerTemplateIcon`
 *   (the renderer is a separate package, and the full module needs the properties panel).
 * - camunda-bpmn-js 5.37.0 ships Camunda's viewers, which draw the icon through
 *   `@bpmn-io/element-template-icon-renderer` 1.0.0 (depends only on tiny-svg, works in a plain Viewer),
 *   but its dist bundles a second copy of bpmn-js (about 200 kB minified) and the renderer sets any value
 *   as the image `href` without checking it.
 * - What that renderer does, and what this module copies so the look matches Operate and Camunda Modeler:
 *   a high-priority BaseRenderer that draws the generic task (no gear or script marker) and then one
 *   18x18 `<image>` at (5, 5) inside the shape.
 * Decision: a small custom renderer, because project data is untrusted and only validated data URIs may be
 * drawn. It reads the attribute from the business object's `$attrs`, so the Zeebe moddle is not needed
 * and the viewer logs no warnings.
 */
import BaseRenderer from 'diagram-js/lib/draw/BaseRenderer';

/** Longest icon, in characters of the whole data URI. */
export const MAX_ICON_LENGTH = 16384;
const ICON_URI = /^data:image\/(?:svg\+xml|png);base64,([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ICON_ATTRIBUTE = 'zeebe:modelerTemplateIcon';
const ICON_SIZE = 18;
const ICON_OFFSET = 5;
const SVG_NS = 'http://www.w3.org/2000/svg';
const PRIORITY = 1250;

/** The icon when it is a base64 SVG or PNG data URI of reasonable size, otherwise null. */
export function safeIconUri(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_ICON_LENGTH) return null;
  const match = ICON_URI.exec(value);
  // An empty payload is not an image.
  return match && value.indexOf(',') < value.length - 1 ? value : null;
}

interface Shape { businessObject?: { $type?: string; $attrs?: Record<string, unknown> }; labelTarget?: unknown; width: number; height: number }
interface Handlers { [type: string]: (parent: SVGElement, shape: Shape, attrs?: object) => SVGElement }
interface BpmnRenderer { handlers: Handlers }

// Activities that bpmn-js draws as a plain rounded rectangle when they carry no type marker.
const TASK_TYPES = new Set(['bpmn:Task', 'bpmn:ServiceTask', 'bpmn:SendTask', 'bpmn:ReceiveTask', 'bpmn:UserTask', 'bpmn:ManualTask', 'bpmn:BusinessRuleTask', 'bpmn:ScriptTask']);

function iconOf(shape: Shape): string | null {
  const bo = shape.businessObject;
  if (shape.labelTarget || !bo?.$type || !bo.$attrs) return null;
  return safeIconUri(bo.$attrs[ICON_ATTRIBUTE]);
}

/** Draws a task that has a template icon as the plain task with the icon at the marker position. */
export class IconRenderer extends (BaseRenderer as unknown as new (eventBus: unknown, priority: number) => object) {
  static $inject = ['eventBus', 'bpmnRenderer'];
  private readonly bpmnRenderer: BpmnRenderer;

  constructor(eventBus: unknown, bpmnRenderer: BpmnRenderer) {
    super(eventBus, PRIORITY);
    this.bpmnRenderer = bpmnRenderer;
  }

  canRender(shape: Shape): boolean {
    const type = shape.businessObject?.$type;
    return !!type && TASK_TYPES.has(type) && iconOf(shape) !== null;
  }

  drawShape(parent: SVGElement, shape: Shape, attrs: object = {}): SVGElement {
    // The generic task handler draws the rectangle without a gear, script or other marker.
    const drawn = this.bpmnRenderer.handlers['bpmn:Task'](parent, shape, attrs);
    const href = iconOf(shape);
    if (href) {
      const image = document.createElementNS(SVG_NS, 'image');
      image.setAttribute('href', href);
      image.setAttribute('width', String(ICON_SIZE));
      image.setAttribute('height', String(ICON_SIZE));
      image.setAttribute('x', String(ICON_OFFSET));
      image.setAttribute('y', String(ICON_OFFSET));
      image.style.pointerEvents = 'none';
      parent.appendChild(image);
    }
    return drawn;
  }
}

export default { __init__: ['templateIconRenderer'], templateIconRenderer: ['type', IconRenderer] };
