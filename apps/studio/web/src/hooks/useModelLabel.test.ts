import { describe, expect, it } from 'vitest';
import { modelLabelFrom } from './useModelLabel';

const catalog = {
  models: [
    { id: 'opus', label: 'Opus (latest)', resolved: 'claude-opus-4-7' },
    { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { id: 'default', label: 'Default', resolved: 'claude-opus-4-7' },
  ],
  efforts: [],
};

describe('modelLabelFrom', () => {
  it('matches an id first', () => expect(modelLabelFrom(catalog, 'claude-sonnet-5-5')).toBe('Sonnet 5.5'));
  it('matches the full id an alias stands for, preferring the last match', () => expect(modelLabelFrom(catalog, 'claude-opus-4-7')).toBe('Default'));
  it('shows the raw id when the catalog does not know it or is missing', () => {
    expect(modelLabelFrom(catalog, 'other-model')).toBe('other-model');
    expect(modelLabelFrom(undefined, 'x')).toBe('x');
  });
});
