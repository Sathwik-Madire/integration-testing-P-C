import fs from 'node:fs';
import path from 'node:path';
import type {
  ConnectorChoiceView,
  ConnectorFamily,
  ConnectorStepView,
  EngineOptionView,
  PegaConnectorMappingView,
} from '../../shared/types.js';
import type { ConnectorChoices, ConnectorStep, StoredChoice } from './connector-choices.js';
import { engineOptionsFor } from './connector-profile.js';
import { isCamunda8Profile } from './engines.js';
import type { Candidates } from './template-library.js';

export interface PegaMappingItem {
  pegaName: string;
  pegaClass: string;
  pegaKey: string;
  match: 'one_to_one' | 'partial' | 'no_ootb';
  targetKind: string;
  targetName: string;
  targetId: string;
  templateVersion: number | null;
  externalTaskTopic: string | null;
  invokedBy: string[];
  mailAccount: string | null;
  elementId: string | null;
  unresolved: string[];
  notes: string[];
}

const MAPPED_REL = ['pega-to-camunda', 'output', 'conversions', 'integrations', 'mapped'] as const;

const C7_OPTION_BY_CONNECTOR_ID: Record<string, string> = {
  'http-connector': 'c7-http-connect',
  'soap-http-connector': 'c7-soap-connect',
  'mail-send': 'c7-mail',
};

const STOP_WORDS = new Set([
  'rule', 'connect', 'data', 'work', 'step', 'send', 'mail', 'email', 'notify', 'default',
  'rest', 'http', 'https', 'soap', 'sql', 'mcp', 'kafka', 'genai', 'generativeai',
  'emailaccount', 'notification', 'activity', 'obj', 'int', 'api', 'app', 'application',
  'service', 'client', 'account', 'outbound', 'inbound', 'connector', 'task', 'data_page',
  'page', 'truv', 'hsbc', 'pega', 'gmt',
]);

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);
const matchOf = (v: unknown): PegaMappingItem['match'] => (v === 'one_to_one' || v === 'partial' || v === 'no_ootb' ? v : 'partial');

function readJson(file: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseC8Items(raw: Record<string, unknown>): PegaMappingItem[] {
  const items = Array.isArray(raw.items) ? raw.items : [];
  return items.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const it = entry as Record<string, unknown>;
    const pega = (it.pega && typeof it.pega === 'object' ? it.pega : {}) as Record<string, unknown>;
    const camunda = it.camunda && typeof it.camunda === 'object' ? (it.camunda as Record<string, unknown>) : null;
    const workerType = str(it.job_worker_type) || null;
    const templateId = camunda ? str(camunda.template_id) : '';
    const templateVersion = camunda && typeof camunda.template_version === 'number' ? camunda.template_version : null;
    return [{
      pegaName: str(pega.name) || str(pega.key),
      pegaClass: str(pega.class).toUpperCase(),
      pegaKey: str(pega.key),
      match: matchOf(it.match),
      targetKind: camunda ? str(camunda.connector) : 'worker',
      targetName: (camunda ? str(camunda.name) : '') || (workerType ? `Job worker (${workerType})` : 'Job worker / Custom connector'),
      targetId: templateId || workerType || '',
      templateVersion,
      externalTaskTopic: workerType,
      invokedBy: strList(it.invoked_by),
      mailAccount: null,
      elementId: str(it.element_id) || null,
      unresolved: strList(it.unresolved),
      notes: strList(it.notes),
    }];
  });
}

function parseC7Items(raw: Record<string, unknown>): PegaMappingItem[] {
  const items = Array.isArray(raw.items) ? raw.items : [];
  return items.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const it = entry as Record<string, unknown>;
    const pega = (it.pega && typeof it.pega === 'object' ? it.pega : {}) as Record<string, unknown>;
    const c7 = it.camunda7 && typeof it.camunda7 === 'object' ? (it.camunda7 as Record<string, unknown>) : null;
    const mailCfg = it.mail_config && typeof it.mail_config === 'object' ? (it.mail_config as Record<string, unknown>) : null;
    const topic = str(it.external_task_topic) || null;
    const connectorId = c7 ? str(c7.connector_id) : '';
    return [{
      pegaName: str(pega.name) || str(pega.key),
      pegaClass: str(pega.class).toUpperCase(),
      pegaKey: str(pega.key),
      match: matchOf(it.match),
      targetKind: c7 ? str(c7.connector) : 'external-task',
      targetName: (c7 ? str(c7.name) : '') || (topic ? `External task (${topic})` : 'External task worker'),
      targetId: connectorId || topic || '',
      templateVersion: null,
      externalTaskTopic: topic,
      invokedBy: strList(it.invoked_by),
      mailAccount: mailCfg ? str(mailCfg.account) || null : null,
      elementId: str(it.element_id) || null,
      unresolved: strList(it.unresolved),
      notes: strList(it.notes),
    }];
  });
}

/**
 * Reads the deterministic Pega-to-Camunda connector mapping generated by the Pega integration migration skills
 * (`pega-connector-to-camunda8` / `pega-connector-to-camunda7`), or [] when none exists for this project.
 */
export function loadPegaConnectorMappings(projectDir: string, family: ConnectorFamily, version: string | null): PegaMappingItem[] {
  const mappedRoot = path.join(projectDir, ...MAPPED_REL);
  if (isCamunda8Profile(family)) {
    const candidates = [
      ...(version ? [`c8-${version}`] : []),
      'c8-8.10',
      'c8-8.9',
    ];
    for (const folder of new Set(candidates)) {
      const raw = readJson(path.join(mappedRoot, folder, 'connector-mapping.json'));
      if (raw) return parseC8Items(raw);
    }
    return [];
  }
  if (family === 'camunda7') {
    const raw = readJson(path.join(mappedRoot, 'c7', 'c7-connector-mapping.json'));
    return raw ? parseC7Items(raw) : [];
  }
  return [];
}

function distinctiveTokens(item: PegaMappingItem): string[] {
  const rawParts = [
    item.pegaName,
    ...item.invokedBy.map((v) => v.replace(/^(data page|activity)\s+/i, '')),
    ...(item.mailAccount ? item.mailAccount.split('!') : []),
    ...(item.elementId ? [item.elementId.replace(/^Task_/, '')] : []),
  ];
  const out = new Set<string>();
  for (const part of rawParts) {
    for (const tok of part.toLowerCase().split(/[^a-z0-9]+/)) {
      const cleaned = tok.replace(/^d_/, '');
      if (cleaned.length >= 4 && !STOP_WORDS.has(cleaned) && !/^\d+$/.test(cleaned)) out.add(cleaned);
    }
  }
  return [...out];
}

function itemKind(item: PegaMappingItem): string {
  const cls = item.pegaClass;
  if (cls === 'RULE-CONNECT-GENERATIVEAI') return 'genai';
  if (cls === 'RULE-CONNECT-REST' || cls === 'RULE-CONNECT-HTTP') return 'rest';
  if (cls === 'RULE-CONNECT-SOAP') return 'soap';
  if (cls === 'RULE-CONNECT-SQL') return 'sql';
  if (cls === 'RULE-CONNECT-MCP') return 'mcp';
  if (cls.startsWith('DATA-EMAILACCOUNT') || cls === 'RULE-NOTIFICATION' || item.targetKind === 'email' || item.targetId === 'mail-send') return 'email';
  if (cls === 'DATA-ADMIN-KAFKA' || item.targetKind === 'kafka') return 'kafka';
  return cls.replace(/^RULE-CONNECT-/, '').toLowerCase();
}

function stepKind(step: ConnectorStep): string | null {
  const proto = step.protocol.trim().toLowerCase();
  const text = `${proto} ${step.targetSystem} ${step.ootbTemplateHint} ${(step.sourceFragments ?? []).join(' ')}`.toLowerCase();
  if (/\b(gen\s*ai|generative\s*ai|openai|azure\s*openai|llm)\b/.test(text) || /pxconnecttogenerativeai/.test(text)) return 'genai';
  if (proto === 'smtp' || /\b(smtp|e-?mail|mail)\b/.test(text)) return 'email';
  if (proto === 'soap' || /\b(soap|wsdl)\b/.test(text)) return 'soap';
  if (proto === 'jdbc' || /\b(sql|jdbc|database)\b/.test(text)) return 'sql';
  if (proto === 'kafka' || /\bkafka\b/.test(text)) return 'kafka';
  if (/\bmcp\b/.test(text)) return 'mcp';
  if (/\bjms\b/.test(text)) return 'jms';
  if (/\b(ibm\s*mq|mq)\b/.test(text)) return 'mq';
  if (/\b(sftp|ftp)\b/.test(text)) return 'file';
  if (proto === 'rest' || /\b(rest|http|https)\b/.test(text)) return 'rest';
  return null;
}

function isInboundItem(item: PegaMappingItem): boolean {
  return /\b(inbound|poll|webhook)\b/i.test(`${item.targetId} ${item.targetName}`);
}

/** Finds the deterministic Pega mapping item that corresponds to a requirements-graph connector step. */
export function matchPegaMapping(step: ConnectorStep, items: PegaMappingItem[]): PegaMappingItem | null {
  if (items.length === 0) return null;
  const sKind = stepKind(step);
  const stepText = `${step.targetSystem} ${step.ootbTemplateHint} ${(step.sourceFragments ?? []).join(' ')}`.toLowerCase();
  const stepWords = new Set(stepText.split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
  let best: { item: PegaMappingItem; score: number } | null = null;

  for (const item of items) {
    if (step.direction === 'inbound' && !isInboundItem(item)) continue;
    const iKind = itemKind(item);
    const tokens = distinctiveTokens(item);
    let tokenHits = 0;
    for (const t of tokens) {
      if (stepWords.has(t) || stepText.includes(t)) tokenHits++;
    }
    const kindMatches = sKind !== null && sKind === iKind;
    if (tokenHits === 0 && !kindMatches) continue;
    if (sKind !== null && !kindMatches && tokenHits === 0) continue;
    const matchWeight = item.match === 'one_to_one' ? 5 : item.match === 'partial' ? 2 : 0;
    const emailAccountBonus = item.pegaClass.startsWith('DATA-EMAILACCOUNT') ? 3 : 0;
    const score = tokenHits * 100 + (kindMatches ? 20 : 0) + matchWeight + emailAccountBonus;
    if (!best || score > best.score) best = { item, score };
  }
  return best?.item ?? null;
}

export function c7OptionIdFor(item: PegaMappingItem): string | null {
  if (C7_OPTION_BY_CONNECTOR_ID[item.targetId]) return C7_OPTION_BY_CONNECTOR_ID[item.targetId];
  if (item.externalTaskTopic) return 'external-task';
  return null;
}

/** Resolves a `one_to_one` Pega mapping item into a verified Studio choice, or null when no verified candidate exists. */
export function resolvePegaOneToOnePick(
  item: PegaMappingItem,
  family: ConnectorFamily,
  step: ConnectorStep,
  candidates: Candidates | null,
  version: string | null,
): Omit<StoredChoice, 'chosenAt'> | null {
  if (item.match !== 'one_to_one') return null;
  if (isCamunda8Profile(family)) {
    if (!item.targetId || !candidates) return null;
    const orkest = candidates.orkest.find((o) => o.templateId === item.targetId);
    if (orkest) return { decision: 'user', source: 'orkest', templateId: orkest.templateId, templateVersion: orkest.version };
    const hub = candidates.hub.find((h) => h.templateId === item.targetId && h.inOrkest && h.orkestVersion !== null);
    if (hub && hub.orkestVersion !== null) return { decision: 'user', source: 'hub', templateId: hub.templateId, templateVersion: hub.orkestVersion };
    const builtin = candidates.builtin.find((b) => b.templateId === item.targetId);
    if (builtin) {
      const ver = item.templateVersion !== null && builtin.versions.includes(item.templateVersion) ? item.templateVersion : builtin.version;
      return { decision: 'user', source: 'builtin', templateId: builtin.templateId, templateVersion: ver };
    }
    return null;
  }
  if (family === 'camunda7') {
    const optId = c7OptionIdFor(item);
    if (!optId) return null;
    const found = engineOptionsFor(family, step, version).find((o) => o.id === optId);
    if (!found || found.unavailable) return null;
    return { decision: 'user', source: 'engine', templateId: found.id };
  }
  return null;
}

/** Auto-applies `one_to_one` Pega connector mappings directly into the signed choices file for undecided, unseeded steps. */
export function seedPegaConnectorChoices(params: {
  choices: ConnectorChoices;
  projectDir: string;
  slug: string;
  family: ConnectorFamily;
  version: string | null;
  units: ConnectorStep[][];
  candidates: Candidates | null;
}): void {
  const { choices, projectDir, slug, family, version, units, candidates } = params;
  if (units.length === 0) return;
  const items = loadPegaConnectorMappings(projectDir, family, version);
  if (items.length === 0) return;

  const entries: Record<string, Omit<StoredChoice, 'chosenAt'>> = {};
  for (const unit of units) {
    let bestMember: ConnectorStep | null = null;
    let bestPick: Omit<StoredChoice, 'chosenAt'> | null = null;
    for (const member of unit) {
      const matched = matchPegaMapping(member, items);
      if (!matched) continue;
      const pick = resolvePegaOneToOnePick(matched, family, member, candidates, version);
      if (pick) {
        bestMember = member;
        bestPick = pick;
        break;
      }
    }
    if (!bestMember || !bestPick) continue;
    if (unit.length === 1) {
      entries[bestMember.connectorNodeId] = bestPick;
    } else {
      for (const m of unit) {
        entries[m.connectorNodeId] = m === bestMember ? bestPick : { decision: 'skip', alternativeTo: bestMember.connectorNodeId };
      }
    }
  }
  if (Object.keys(entries).length > 0) choices.seed(projectDir, slug, entries);
}

/** Ensures the Camunda 8 template named by a Pega skill mapping is offered (and listed first) when available in Studio's candidates. */
export function ensureMappedOption(step: ConnectorStepView, item: PegaMappingItem, candidates: Candidates): void {
  if (!item.targetId) return;
  const promote = <T extends { templateId: string }>(list: T[]): boolean => {
    const idx = list.findIndex((x) => x.templateId === item.targetId);
    if (idx < 0) return false;
    if (idx > 0) {
      const [found] = list.splice(idx, 1);
      list.unshift(found);
    }
    return true;
  };

  const inOrkest = promote(step.options.orkest);
  if (!inOrkest) {
    const cand = candidates.orkest.find((o) => o.templateId === item.targetId);
    if (cand) step.options.orkest.unshift({ templateId: cand.templateId, name: cand.name, version: cand.version, origin: cand.source });
  }
  if (!promote(step.options.hub)) {
    const cand = candidates.hub.find((h) => h.templateId === item.targetId && !h.inOrkest);
    if (cand) step.options.hub.unshift({ templateId: cand.templateId, name: cand.name, latestVersion: cand.latestVersion, inOrkest: false, orkestVersion: null });
  }
  if (!promote(step.options.builtin)) {
    const cand = candidates.builtin.find((b) => b.templateId === item.targetId);
    if (cand) step.options.builtin.unshift({ templateId: cand.templateId, name: cand.name, version: cand.version, versions: cand.versions });
  }
  if (!promote(step.options.community)) {
    const cand = candidates.community.find((c) => c.templateId === item.targetId);
    if (cand) step.options.community.unshift({ templateId: cand.templateId, name: cand.name, vendor: cand.vendor, url: cand.url, version: cand.version, hasTemplate: cand.hasTemplate });
  }
  step.noMatch = step.options.orkest.length + step.options.hub.length + step.options.builtin.length + step.options.community.length === 0;
}

/** Promotes and marks the Camunda 7 engine option matching the Pega skill mapping as recommended. */
export function promoteMappedEngineOption(options: EngineOptionView[], item: PegaMappingItem): EngineOptionView[] {
  const optId = c7OptionIdFor(item);
  if (!optId) return options;
  const idx = options.findIndex((o) => o.id === optId);
  if (idx < 0 || options[idx].unavailable) return options;
  const updated = options.map((o) => ({ ...o, recommended: o.id === optId }));
  if (idx > 0) {
    const [picked] = updated.splice(idx, 1);
    updated.unshift(picked);
  }
  return updated;
}

export function toPegaMappingView(
  item: PegaMappingItem,
  choice: ConnectorChoiceView | undefined,
  family: ConnectorFamily,
): PegaConnectorMappingView {
  const expectedC7 = family === 'camunda7' ? c7OptionIdFor(item) : null;
  const autoApplied = item.match === 'one_to_one' && choice?.decision === 'user' && (
    isCamunda8Profile(family)
      ? Boolean(item.targetId && choice.templateId === item.targetId)
      : Boolean(expectedC7 && choice.source === 'engine' && choice.templateId === expectedC7)
  );
  return {
    pegaName: item.pegaName,
    pegaClass: item.pegaClass,
    match: item.match,
    targetName: item.targetName,
    targetId: item.targetId,
    ...(autoApplied ? { autoApplied: true } : {}),
    unresolved: item.unresolved,
    notes: item.notes,
  };
}
