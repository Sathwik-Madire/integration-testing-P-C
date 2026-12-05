import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT } from './config.js';

const HAS_PROCESS = /<(?:[\w-]+:)?process[\s>]/;
const HAS_DRAWING = /<(?:[\w-]+:)?BPMNShape[\s>]/;

/**
 * What the project's process files say about themselves, as plain sentences for the status answer. A process whose steps are written but which has no diagram
 * (no shapes: nothing says where each step sits) cannot be drawn on the Diagram page, and is not a finished process however it was described in a message.
 * Reads only the names and the text of the files in the resources folder; never changes anything.
 */
export function bpmnEvidence(projectDir: string): string[] {
  const folder = path.join(projectDir, LAYOUT.resources);
  let names: string[];
  try {
    names = fs.readdirSync(folder).filter((n) => n.toLowerCase().endsWith('.bpmn')).sort();
  } catch {
    return [];
  }
  const lines: string[] = [];
  for (const name of names) {
    let xml: string;
    try {
      xml = fs.readFileSync(path.join(folder, name), 'utf-8');
    } catch {
      continue;
    }
    if (HAS_PROCESS.test(xml) && !HAS_DRAWING.test(xml)) {
      lines.push(`${name} has no diagram yet: its steps are written, but not where they sit on the page, so the Diagram page cannot draw it.`);
    }
  }
  return lines;
}
