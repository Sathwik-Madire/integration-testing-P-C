import { describe, expect, it } from 'vitest';
import { inputTokensText, outputTokensText } from './tokens';

describe('token limit wording', () => {
  it('says the full words with thousands separators', () => {
    expect(inputTokensText({ inputTokenLimit: 1048576 })).toBe('Input tokens: 1,048,576');
    expect(outputTokensText({ outputTokenLimit: 65536 })).toBe('Output tokens: 65,536');
  });

  it('says plainly when the provider did not report a limit', () => {
    expect(inputTokensText({})).toBe('Input tokens: not reported by the provider');
    expect(outputTokensText({})).toBe('Output tokens: not reported by the provider');
  });
});
