import type { ModelInfo } from '../../../shared/types';

/** Said under the model field; the order uses prices behind the scenes and no figure is shown. */
export const ORDER_NOTE = 'Listed from the lowest to the highest cost.';

const NOT_REPORTED = 'not reported by the provider';
const count = (n: number | undefined): string => (n === undefined ? NOT_REPORTED : n.toLocaleString('en-US'));

/** "Input tokens: 1,048,576", or that the provider did not report it. Only what the provider's own list said; never a guess. */
export const inputTokensText = (m: Pick<ModelInfo, 'inputTokenLimit'>): string => `Input tokens: ${count(m.inputTokenLimit)}`;
export const outputTokensText = (m: Pick<ModelInfo, 'outputTokenLimit'>): string => `Output tokens: ${count(m.outputTokenLimit)}`;
