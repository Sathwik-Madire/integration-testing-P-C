import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT } from './config.js';

/**
 * The person's connector choices for one project, written ONLY by Studio, when the person picks in Studio.
 *
 *   projects/<slug>/requirements/<slug>-connector-choices.json
 *   { "schemaVersion": 1, "required": true, "choices": { "<connector node id>": { decision, templateId, templateVersion, source, chosenAt } }, "signature": "<hex>" }
 *
 * The file is signed (HMAC-SHA256) with a key that lives in Studio's own folder (`choice-key`), outside the project. The build tools check the signature,
 * so an agent that writes or edits this file is caught: they refuse a file that is not signed with Studio's key. The agent's own tools are also
 * denied this file and the key (guard-settings.json). `required` tells the build tools that Studio asked the person, so the connector step waits.
 */
const CHOICES_SUFFIX = '-connector-choices.json';
const KEY_FILE = 'choice-key';

/** orkest, hub, builtin: a Camunda 8 template. engine: an option of the project's own set (templateId is the option id). */
type ChoiceSource = 'orkest' | 'hub' | 'builtin' | 'engine';

type ChoiceDecision = 'user' | 'agent' | 'skip' | 'worker' | 'custom' | 'adapter';

export interface StoredChoice {
  /** worker / custom: (migration) the person wants a job worker, or a custom connector built for this delegate. user: the person picked a template. agent: the person left this step to the agent (best practices). skip: nothing is bound for this step: with alternativeTo, an alternative the person did not pick for the same decision step; without it, the person chose not to build the step. */
  decision: ChoiceDecision;
  templateId?: string;
  templateVersion?: number;
  source?: ChoiceSource;
  /** For skip: the connector step that was bound instead. */
  alternativeTo?: string;
  chosenAt: string;
}

interface ChoicesBody {
  schemaVersion: 1;
  required: boolean;
  choices: Record<string, StoredChoice>;
  /** Connector node ids whose deterministic 1:1 mapping was already auto-applied once, so clearing one does not re-apply it. */
  seeded?: string[];
}

/** The text a signature is made over: sorted keys, no spaces, ASCII only. The build tools make the same text (graph_common.canonical). */
function canonical(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${canonical(k)}:${canonical(o[k])}`).join(',')}}`;
}

export interface ConnectorStep {
  connectorNodeId: string;
  protocol: string;
  direction: string;
  targetSystem: string;
  ootbTemplateHint: string;
  /** Which kind of graph node the step came from (`connector`, or `integration` / `activity` for engines with their own graph) and the graph's own hint for how to build it. */
  nodeType?: string;
  pathHint?: string;
  /** Requirement source fragments from the graph (used internally to match Pega connector rules). */
  sourceFragments?: string[];
  /** A migration's Camunda 7 delegate: filled from the delegate analysis, absent for a requirements-graph step. */
  delegate?: import('../../shared/types.js').DelegateInfo;
}

export class ConnectorChoices {
  /** `keyFolder` is Studio's own folder (where settings.json is). */
  constructor(private readonly keyFolder: string, private readonly now: () => Date = () => new Date()) {}

  /** The signing key, made once (32 random bytes, readable by this user only) and kept for good. */
  private key(): Buffer {
    const file = path.join(this.keyFolder, KEY_FILE);
    try {
      return Buffer.from(fs.readFileSync(file, 'utf-8').trim(), 'hex');
    } catch {
      fs.mkdirSync(this.keyFolder, { recursive: true });
      try {
        fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
      } catch {
        /* another start made it first */
      }
      return Buffer.from(fs.readFileSync(file, 'utf-8').trim(), 'hex');
    }
  }

  private sign(body: ChoicesBody): string {
    return crypto.createHmac('sha256', this.key()).update(canonical(body), 'ascii').digest('hex');
  }

  file(projectDir: string, slug: string): string {
    return path.join(projectDir, LAYOUT.requirements, `${slug}${CHOICES_SUFFIX}`);
  }

  /** What Studio recorded, or null when nothing was recorded or the file is not Studio's (edited, unsigned or signed with another key). */
  read(projectDir: string, slug: string): ChoicesBody | null {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file(projectDir, slug), 'utf-8'));
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    const { signature, ...body } = raw as ChoicesBody & { signature?: unknown };
    if (typeof signature !== 'string' || typeof body.choices !== 'object' || body.choices === null) return null;
    const expected = this.sign(body as ChoicesBody);
    const a = Buffer.from(signature, 'hex');
    const b = Buffer.from(expected, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? (body as ChoicesBody) : null;
  }

  /** Whether the file exists at all (even one that is not Studio's): used to tell "never asked" from "the file was tampered with". */
  exists(projectDir: string, slug: string): boolean {
    return fs.existsSync(this.file(projectDir, slug));
  }

  write(projectDir: string, slug: string, body: ChoicesBody): void {
    const file = this.file(projectDir, slug);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ ...body, signature: this.sign(body) }, null, 2) + '\n', 'utf-8');
    fs.renameSync(temporary, file);
  }

  /** Makes the empty, signed file that tells the build tools Studio is asking the person, unless one already exists. */
  ensure(projectDir: string, slug: string): void {
    if (this.exists(projectDir, slug)) return;
    this.write(projectDir, slug, { schemaVersion: 1, required: true, choices: {} });
  }

  /** Records one step's choice (or clears it with null) and signs the file again. A file that is not Studio's is started afresh. */
  set(projectDir: string, slug: string, nodeId: string, choice: Omit<StoredChoice, 'chosenAt'> | null): ChoicesBody {
    const current = this.read(projectDir, slug) ?? { schemaVersion: 1 as const, required: true, choices: {} };
    const choices = { ...current.choices };
    if (choice === null) delete choices[nodeId];
    else choices[nodeId] = { ...choice, chosenAt: this.now().toISOString() };
    const body: ChoicesBody = { schemaVersion: 1, required: true, choices, ...(current.seeded?.length ? { seeded: current.seeded } : {}) };
    this.write(projectDir, slug, body);
    return body;
  }

  /**
   * Auto-applies deterministic mappings for steps that have no recorded choice yet and were not previously seeded/cleared.
   * Never overwrites a tampered file (returns null) or an existing user/agent/skip choice.
   */
  seed(projectDir: string, slug: string, entries: Record<string, Omit<StoredChoice, 'chosenAt'>>): ChoicesBody | null {
    const exists = this.exists(projectDir, slug);
    const current = exists ? this.read(projectDir, slug) : { schemaVersion: 1 as const, required: true, choices: {} };
    if (exists && current === null) return null;
    const base = current as ChoicesBody;
    const seededSet = new Set(base.seeded ?? []);
    const choices = { ...base.choices };
    const added: string[] = [];
    const nowIso = this.now().toISOString();
    for (const [nodeId, entry] of Object.entries(entries)) {
      if (Object.hasOwn(choices, nodeId) || seededSet.has(nodeId)) continue;
      choices[nodeId] = { ...entry, chosenAt: nowIso };
      seededSet.add(nodeId);
      added.push(nodeId);
    }
    if (added.length === 0) return base;
    const body: ChoicesBody = { schemaVersion: 1, required: true, choices, seeded: [...seededSet] };
    this.write(projectDir, slug, body);
    return body;
  }

  /** Step units (grouped alternatives for Camunda 8, single steps otherwise), in node id order. */
  units(projectDir: string, slug: string, nodeTypes: string[] = ['connector'], groupAlternatives = true): ConnectorStep[][] {
    const steps = this.steps(projectDir, slug, nodeTypes);
    const byId = new Map(steps.map((s) => [s.connectorNodeId, s]));
    const groups = !groupAlternatives ? [] : this.groups(projectDir, slug).map((g) => g.flatMap((id) => byId.get(id) ?? []));
    const inGroup = new Set(groups.flat().map((s) => s.connectorNodeId));
    const natural = (a: ConnectorStep[], b: ConnectorStep[]) => a[0].connectorNodeId.localeCompare(b[0].connectorNodeId, undefined, { numeric: true });
    return [...groups.filter((g) => g.length > 0), ...steps.filter((s) => !inGroup.has(s.connectorNodeId)).map((s) => [s])].sort(natural);
  }

  /**
   * Connector steps that are alternatives for one decision step (for example two providers of the same assessment): the graph links them as
   * "corroborates", or lists one in the other's relatedNodes. Each group is one choice for the person. Groups of two or more only, members in id order.
   */
  groups(projectDir: string, slug: string): string[][] {
    try {
      const graph = JSON.parse(fs.readFileSync(path.join(projectDir, LAYOUT.requirements, `${slug}-req-graph.json`), 'utf-8')) as { nodes?: unknown; edges?: unknown };
      const ids = new Set((Array.isArray(graph.nodes) ? graph.nodes : []).flatMap((n) => ((n as { type?: unknown; id?: unknown })?.type === 'connector' && typeof (n as { id?: unknown }).id === 'string' ? [(n as { id: string }).id] : [])));
      const parent = new Map<string, string>([...ids].map((i) => [i, i]));
      const find = (x: string): string => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x) as string)), parent.get(x) as string));
      const join = (a: unknown, b: unknown) => { if (typeof a === 'string' && typeof b === 'string' && ids.has(a) && ids.has(b) && a !== b) parent.set(find(a), find(b)); };
      for (const e of Array.isArray(graph.edges) ? graph.edges : []) {
        const edge = e as { from?: unknown; to?: unknown; rel?: unknown } | null;
        if (edge?.rel === 'corroborates') join(edge.from, edge.to);
      }
      for (const n of Array.isArray(graph.nodes) ? graph.nodes : []) {
        const node = n as { type?: unknown; id?: unknown; relatedNodes?: unknown } | null;
        if (node?.type === 'connector' && Array.isArray(node.relatedNodes)) for (const r of node.relatedNodes) join(node.id, r);
      }
      const byRoot = new Map<string, string[]>();
      for (const id of ids) byRoot.set(find(id), [...(byRoot.get(find(id)) ?? []), id]);
      const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
      return [...byRoot.values()].filter((g) => g.length >= 2).map((g) => g.sort(natural)).sort((a, b) => natural(a[0], b[0]));
    } catch {
      return [];
    }
  }

  /** The connector steps of the requirements graph: what the person is asked about. Empty before Stage 1 has made the graph. */
  steps(projectDir: string, slug: string, nodeTypes: string[] = ['connector']): ConnectorStep[] {
    const delegates = nodeTypes.includes('connector') ? this.delegateSteps(projectDir, slug) : [];
    if (delegates.length > 0) return delegates;
    try {
      const graph = JSON.parse(fs.readFileSync(path.join(projectDir, LAYOUT.requirements, `${slug}-req-graph.json`), 'utf-8')) as { nodes?: unknown };
      if (!Array.isArray(graph.nodes)) return [];
      return graph.nodes.flatMap((n) => {
        const node = n as Record<string, unknown> | null;
        if (!node || typeof node.type !== 'string' || !nodeTypes.includes(node.type) || typeof node.id !== 'string') return [];
        const text = (v: unknown) => (typeof v === 'string' ? v : '');
        const sourceFragments = Array.isArray(node.sources)
          ? node.sources.flatMap((s) => (s && typeof (s as { fragment?: unknown }).fragment === 'string' ? [(s as { fragment: string }).fragment] : []))
          : [];
        return [{ connectorNodeId: node.id, protocol: text(node.protocol), direction: text(node.direction) || 'outbound', targetSystem: text(node.targetSystem) || text(node.label), ootbTemplateHint: text(node.ootbTemplateHint), nodeType: node.type, pathHint: text(node.pathHint), ...(sourceFragments.length > 0 ? { sourceFragments } : {}) }];
      });
    } catch {
      return [];
    }
  }

  /**
   * A migration's questions: one per Camunda 7 Java delegate or external-task handler, read from the analysis `delegate_options.py` wrote
   * (migration/<slug>-delegate-analysis.json). The analysis is a question list, not an answer: the answers are only ever Studio's signed record.
   */
  private delegateSteps(projectDir: string, slug: string): ConnectorStep[] {
    try {
      const analysis = JSON.parse(fs.readFileSync(path.join(projectDir, 'migration', `${slug}-delegate-analysis.json`), 'utf-8')) as { delegates?: unknown; connectorTasks?: unknown };
      if (!Array.isArray(analysis.delegates)) return [];
      // Camunda 7 connector tasks that are not a direct replacement are asked in the same list, keyed by their node id.
      const tasks = (Array.isArray(analysis.connectorTasks) ? analysis.connectorTasks : []).flatMap((t) => {
        const x = t as Record<string, any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
        const q = x?.question as Record<string, any> | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
        if (!x || x.needsDecision !== true || typeof x.nodeId !== 'string' || !q || !Array.isArray(q.options)) return [];
        const text = (v: unknown) => (typeof v === 'string' ? v : '');
        const ids = ['connector', 'worker', 'custom'] as const;
        const options = q.options.flatMap((o: Record<string, unknown>) => (ids.includes(o?.id as never) ? [{ id: o.id as (typeof ids)[number], label: text(o.label), explanation: text(o.explanation) }] : []));
        const recommended = ids.includes(q.recommended) ? (q.recommended as (typeof ids)[number]) : 'worker';
        return [{
          connectorNodeId: x.nodeId, protocol: text(x.kind), direction: 'outbound', targetSystem: text(x.name) || text(x.elementId), ootbTemplateHint: x.kind === 'mail' ? 'email' : '',
          delegate: {
            c7Class: x.nodeId, class: 'clean', reasons: [], recommended: recommended === 'connector' ? 'connector' : 'worker', recommendedWhy: text(x.why),
            elements: typeof x.elementId === 'string' ? [x.elementId] : [], connectorTask: { connectorId: text(x.connectorId), summary: text(q.summary), recommended, options },
          },
        } satisfies ConnectorStep];
      });
      return [...this.javaDelegateSteps(analysis.delegates), ...tasks];
    } catch {
      return [];
    }
  }

  private javaDelegateSteps(delegates: unknown[]): ConnectorStep[] {
    try {
      return delegates.flatMap((d) => {
        const x = d as Record<string, any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
        if (!x || x.choiceRequired !== true || typeof x.nodeId !== 'string') return [];
        const text = (v: unknown) => (typeof v === 'string' ? v : '');
        const q = (x.question ?? {}) as Record<string, unknown>;
        const klass = ['clean', 'needs-refactor', 'needs-redesign'].includes(x.class) ? x.class : 'needs-refactor';
        return [{
          connectorNodeId: x.nodeId, protocol: text(q.protocol), direction: 'outbound', targetSystem: text(q.title) || text(x.simpleName), ootbTemplateHint: text(q.hint),
          delegate: {
            c7Class: text(x.c7Class), class: klass, reasons: Array.isArray(x.reasons) ? x.reasons.map(String) : [],
            recommended: x.recommended === 'connector' ? 'connector' : 'worker', recommendedWhy: text(x.recommendedWhy), elements: Array.isArray(x.elements) ? x.elements.map(String) : [],
          },
        } satisfies ConnectorStep];
      });
    } catch {
      return [];
    }
  }
}
