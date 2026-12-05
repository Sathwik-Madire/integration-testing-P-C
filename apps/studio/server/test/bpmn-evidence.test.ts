import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bpmnEvidence } from '../src/bpmn-evidence.js';
import { LAYOUT } from '../src/config.js';

const made: string[] = [];
afterEach(() => made.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function project(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bpmn-evidence-'));
  made.push(dir);
  const resources = path.join(dir, LAYOUT.resources);
  fs.mkdirSync(resources, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(resources, name), text);
  return dir;
}

const WITH_PROCESS = '<bpmn:definitions xmlns:bpmn="x"><bpmn:process id="P"><bpmn:startEvent id="S"/></bpmn:process>';
const DRAWING = '<bpmndi:BPMNDiagram><bpmndi:BPMNPlane><bpmndi:BPMNShape id="s" bpmnElement="S"/></bpmndi:BPMNPlane></bpmndi:BPMNDiagram>';

describe('bpmnEvidence', () => {
  it('names a process that was written without any diagram, and says what that means', () => {
    const lines = bpmnEvidence(project({ 'paymentApplicationCase.bpmn': `${WITH_PROCESS}</bpmn:definitions>` }));
    expect(lines).toEqual(['paymentApplicationCase.bpmn has no diagram yet: its steps are written, but not where they sit on the page, so the Diagram page cannot draw it.']);
  });

  it('says nothing about a process that has its diagram, nor about files that hold no process', () => {
    expect(bpmnEvidence(project({ 'ok.bpmn': `${WITH_PROCESS}${DRAWING}</bpmn:definitions>`, 'only-errors.bpmn': '<bpmn:definitions xmlns:bpmn="x"><bpmn:error id="E"/></bpmn:definitions>', 'notes.txt': 'x' }))).toEqual([]);
  });

  it('lists every process without a diagram, in name order, and is empty when there is no resources folder', () => {
    const lines = bpmnEvidence(project({ 'b.bpmn': `${WITH_PROCESS}</bpmn:definitions>`, 'a.bpmn': `${WITH_PROCESS}</bpmn:definitions>` }));
    expect(lines.map((l) => l.split(' ')[0])).toEqual(['a.bpmn', 'b.bpmn']);
    expect(bpmnEvidence(path.join(os.tmpdir(), 'no-such-project-folder'))).toEqual([]);
  });
});
