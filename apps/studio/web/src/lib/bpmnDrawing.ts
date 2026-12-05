/** Whether a BPMN file says where its steps sit on the page (at least one shape). A process written without that cannot be drawn. */
export function hasDrawing(xml: string): boolean {
  return /<(?:[\w-]+:)?BPMNShape[\s>]/.test(xml);
}
