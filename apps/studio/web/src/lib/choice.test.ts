import { describe, expect, it } from 'vitest';
import { CHOICE_CLOSING, parseChoices } from '../../../shared/choice';

describe('parseChoices', () => {
  it('offers lettered options with the recommended one first', () => {
    const text = `How many retries?\n\nA. One retry\nB. Three retries\nC. No retries\n\nI recommend B because it rides out short outages.\n\n${CHOICE_CLOSING}`;
    const choices = parseChoices(text)!;
    expect(choices.map((c) => c.label)).toEqual(['B. Three retries', 'A. One retry', 'C. No retries']);
    expect(choices[0]).toMatchObject({ recommended: true, reply: 'B. Three retries' });
    expect(choices.slice(1).every((c) => !c.recommended)).toBe(true);
  });

  it('reads a recommendation marked on the option itself and numbered lists', () => {
    const choices = parseChoices('Which store?\n\n1. Memory\n2. Database (recommended)\n\nWhich one?')!;
    expect(choices[0]).toMatchObject({ recommended: true });
    expect(choices[0].label).toContain('Database');
  });

  it('does not take "I recommend a ..." for an option key', () => {
    const choices = parseChoices('Which?\n\nA. Fast\nB. Safe\n\nI recommend a careful approach. Which one?')!;
    expect(choices.some((c) => c.recommended)).toBe(false);
    expect(choices.map((c) => c.label)).toEqual(['A. Fast', 'B. Safe']);
  });

  it('offers quoted replies, never the word recommended', () => {
    const choices = parseChoices('May I restart it? Reply "yes, restart it" or reply "no" to leave it. You can say "recommended".')!;
    expect(choices.map((c) => c.reply)).toEqual(['yes, restart it', 'no']);
  });

  it('offers nothing for a statement or a question without options', () => {
    expect(parseChoices('A. One\nB. Two\n\nThat is all.')).toBeNull();
    expect(parseChoices('Which loan types should it cover?')).toBeNull();
  });

  it('caps the buttons', () => {
    const many = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((k) => `${k}. Option ${k}`).join('\n');
    expect(parseChoices(`Pick one?\n\n${many}\n\nWhich?`)!.length).toBe(5);
  });
});
