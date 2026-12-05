import { describe, expect, it } from 'vitest';
import type { SettingsInfo } from '../../../shared/types';
import { diffSettings } from './settingsChanges';

const label = (id: string | null) => ({ claude: 'Claude Code', codex: 'Codex CLI' } as Record<string, string>)[id ?? ''] ?? id ?? '';
const base: SettingsInfo = { agentId: 'codex', executablePath: 'C:/bin/codex.exe', wsl: null, camundaVersion: null };

describe('diffSettings', () => {
  it('lists nothing when nothing differs', () => {
    expect(diffSettings(base, { ...base }, label)).toEqual([]);
  });

  it('says what was added, with its value', () => {
    expect(diffSettings(base, { ...base, model: 'gpt-6-sol', effort: 'high' }, label).map((c) => [c.kind, c.text])).toEqual([
      ['added', 'Model set to gpt-6-sol'], ['added', 'Effort set to High'],
    ]);
  });

  it('says what changed, from what to what', () => {
    const before = { ...base, model: 'gpt-6-sol', effort: 'low' };
    expect(diffSettings(before, { ...before, model: 'gpt-5.6-terra', effort: 'high' }, label).map((c) => c.text)).toEqual([
      'Model changed from gpt-6-sol to gpt-5.6-terra', 'Effort changed from Low to High',
    ]);
  });

  it('says what was removed, and what applies instead', () => {
    const before = { ...base, model: 'gpt-6-sol', effort: 'high', camundaVersion: '8.10' };
    expect(diffSettings(before, base, label).map((c) => [c.kind, c.text])).toEqual([
      ['removed', "Model removed (was gpt-6-sol): the CLI's own default is used again"],
      ['removed', "Effort removed (was High): the CLI's own default is used again"],
      ['removed', "Camunda version for new projects removed (was 8.10): the table's default is used again"],
    ]);
  });

  it('names the agents and the path when the coding agent is switched', () => {
    const after: SettingsInfo = { agentId: 'claude', executablePath: 'C:/bin/claude.exe', wsl: null, camundaVersion: null };
    expect(diffSettings(base, after, label).map((c) => c.text)).toEqual([
      'Coding agent changed from Codex CLI to Claude Code', 'Program path changed from C:/bin/codex.exe to C:/bin/claude.exe',
    ]);
  });

  it('treats the first save as everything added', () => {
    expect(diffSettings(null, base, label).map((c) => c.kind)).toEqual(['added', 'added']);
  });
});
