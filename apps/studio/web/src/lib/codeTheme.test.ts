// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrast, readTheme } from './codeTheme';

const css = fs.readFileSync(path.resolve(import.meta.dirname, '../index.css'), 'utf-8');
const TEXT = ['fg', 'muted', 'keyword', 'string', 'number', 'comment', 'function', 'type', 'tag', 'attr', 'punct', 'variable', 'accent', 'new'];
const SYNTAX = TEXT.filter((n) => !['muted', 'accent', 'new'].includes(n));
const ICONS = ['folder', 'code', 'json', 'text', 'config', 'image', 'file'];

describe('contrast', () => {
  it('matches the WCAG reference values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
    expect(contrast('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
  });
});

describe.each(['dark', 'light'] as const)('the %s code theme', (mode) => {
  const theme = readTheme(css, mode);

  it('defines every variable the explorer uses', () => {
    for (const name of [...TEXT, 'bg', 'side', 'bar', 'tab', 'hover', 'sel', 'select', 'border', 'scroll']) expect(theme[`--code-${name}`], name).toMatch(/^#[0-9a-f]{6}$/);
    for (const name of ICONS) expect(theme[`--code-icon-${name}`], name).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('keeps every token colour at 4.5:1 or better on the editor background', () => {
    for (const name of SYNTAX) expect(contrast(theme[`--code-${name}`], theme['--code-bg']), name).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps text readable on each surface it sits on', () => {
    for (const surface of ['bg', 'side', 'bar', 'tab', 'hover', 'sel']) {
      expect(contrast(theme['--code-fg'], theme[`--code-${surface}`]), `fg on ${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(theme['--code-muted'], theme[`--code-${surface}`]), `muted on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(theme['--code-accent'], theme['--code-bg'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme['--code-new'], theme['--code-side'])).toBeGreaterThanOrEqual(3);
  });

  it('keeps selected text readable on the selection colour', () => {
    expect(contrast(theme['--code-fg'], theme['--code-select'])).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps file icons visible on the tree surface', () => {
    for (const name of ICONS) expect(contrast(theme[`--code-icon-${name}`], theme['--code-side']), name).toBeGreaterThanOrEqual(3);
  });
});
