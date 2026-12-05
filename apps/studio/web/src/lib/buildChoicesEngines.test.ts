import { describe, expect, it } from 'vitest';
import type { EngineOption } from '../../../shared/types';
import { FAKE_ENGINES, TEMPORAL_ONLY } from '../test-engines';
import { choicesOf, EMPTY_DRAFT, viewOf } from './buildChoices';

const KOGITO: EngineOption = { id: 'kogito', label: 'Kogito', capabilities: [], versions: [], defaultVersion: null, ownPage: false, startsFrom: null, agentic: null };
const CAMUNDA7: EngineOption = { id: 'camunda7', label: 'Camunda 7', capabilities: [], versions: [{ id: '7.24.0', label: '7.24.0' }], defaultVersion: '7.24.0', ownPage: false, startsFrom: null, agentic: null };
const ALL = [...FAKE_ENGINES, ...TEMPORAL_ONLY, KOGITO];

describe('no version is preselected', () => {
  const NONE: EngineOption[] = FAKE_ENGINES.map((e) => (e.id === 'camunda' ? { ...e, defaultVersion: null } : e));
  it('shows no version, blocks Create and sends nothing until the person picks one', () => {
    const view = viewOf(EMPTY_DRAFT, NONE);
    expect(view.engine?.versions.length).toBeGreaterThan(0);
    expect(view.version).toBeNull();
    expect(view.reason).toMatch(/Choose the Camunda version/);
    expect(choicesOf(view)).toBeNull();
  });
  it('sends the version once it is picked, or the one Settings chose', () => {
    const first = NONE.find((e) => e.id === 'camunda')!.versions[0].id;
    expect(choicesOf(viewOf({ ...EMPTY_DRAFT, version: first }, NONE))).toMatchObject({ engine: 'camunda', engineVersion: first });
    const chosen = FAKE_ENGINES.find((e) => e.id === 'camunda')!;
    expect(viewOf(EMPTY_DRAFT, FAKE_ENGINES).version).toBe(chosen.defaultVersion);
  });
});

describe('the build engine on the New project page', () => {
  it('uses the one engine that is shown, and offers no picker', () => {
    const view = viewOf(EMPTY_DRAFT, TEMPORAL_ONLY);
    expect(view.engine?.id).toBe('temporal');
    expect(view.engines).toHaveLength(1);
    expect(choicesOf(view)).toMatchObject({ engine: 'temporal', agentic: { enabled: false } });
  });

  it('never offers the migration as something to build with', () => {
    expect(viewOf(EMPTY_DRAFT, FAKE_ENGINES).engines.map((e) => e.id)).toEqual(['camunda']);
  });

  it('starts on the first engine and follows the person once several are shown', () => {
    expect(viewOf(EMPTY_DRAFT, ALL).engines.map((e) => e.id)).toEqual(['camunda', 'temporal', 'kogito']);
    expect(viewOf(EMPTY_DRAFT, ALL).engine?.id).toBe('camunda');
    const picked = viewOf({ ...EMPTY_DRAFT, engineId: 'kogito' }, ALL);
    expect(picked.engine?.id).toBe('kogito');
    // Kogito has no agentic question and no versions, so none is sent.
    expect(choicesOf(picked)).toEqual({ engine: 'kogito' });
  });

  it('ignores a remembered engine that is no longer shown', () => {
    expect(viewOf({ ...EMPTY_DRAFT, engineId: 'kogito' }, TEMPORAL_ONLY).engine?.id).toBe('temporal');
  });

  it('keeps the Camunda version only for the engine that has versions', () => {
    expect(choicesOf(viewOf({ ...EMPTY_DRAFT, version: '8.10' }, ALL))).toMatchObject({ engine: 'camunda', engineVersion: '8.10' });
    expect(choicesOf(viewOf({ ...EMPTY_DRAFT, version: '8.10', engineId: 'temporal' }, ALL))).not.toHaveProperty('engineVersion');
  });
});

describe('Camunda 7 on the New project page', () => {
  const WITH_C7 = [...FAKE_ENGINES, CAMUNDA7];

  it('is listed beside Camunda 8, so a person can choose between them', () => {
    expect(viewOf(EMPTY_DRAFT, WITH_C7).engines.map((e) => e.id)).toEqual(['camunda', 'camunda7']);
  });

  it('shows its one version, hides the agentic question and sends only the engine and version', () => {
    const view = viewOf({ ...EMPTY_DRAFT, engineId: 'camunda7' }, WITH_C7);
    expect(view.engine?.id).toBe('camunda7');
    expect(view.version).toBe('7.24.0');
    expect(view.asksAgent).toBe(false);
    expect(choicesOf(view)).toEqual({ engine: 'camunda7', engineVersion: '7.24.0' });
  });

  it('does not carry a Camunda 8 version or an agent Yes over from the other engine', () => {
    const view = viewOf({ ...EMPTY_DRAFT, engineId: 'camunda7', version: '8.10', agent: true }, WITH_C7);
    expect(view.version).toBe('7.24.0');
    expect(view.agent).toBe(false);
    expect(choicesOf(view)).toEqual({ engine: 'camunda7', engineVersion: '7.24.0' });
  });
});
