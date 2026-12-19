import type { LlmTokens } from './llm/llm-client.js';
import { estimateLlmCost } from './llm/llm-cost.js';

/** DeepSeek price list. Provider-aware callers use `estimateLlmCost` with the served alias. */
export function estimateDeepSeekCost(tokens: LlmTokens): number {
  return estimateLlmCost(tokens, 'deepseek');
}
