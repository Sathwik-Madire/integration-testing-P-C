import { describe, expect, it } from 'vitest';
import { hasDrawing } from './bpmnDrawing';

describe('hasDrawing', () => {
  it('is true when a shape says where a step sits, with or without a prefix', () => {
    expect(hasDrawing('<bpmndi:BPMNShape id="s" bpmnElement="S"/>')).toBe(true);
    expect(hasDrawing('<BPMNShape id="s"></BPMNShape>')).toBe(true);
  });
  it('is false for a process that lists its steps but has no diagram, and for the words in text', () => {
    expect(hasDrawing('<bpmn:process id="P"><bpmn:startEvent id="S"/></bpmn:process>')).toBe(false);
    expect(hasDrawing('<bpmn:documentation>a BPMNShape is mentioned here</bpmn:documentation>')).toBe(false);
  });
});
