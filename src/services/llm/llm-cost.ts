import type { LlmTokens } from './llm-client.js';
import { getLlmModelSpec, type LlmModelAlias, type LlmPricing } from './llm-models.js';

/**
 * Upper-bound cost of one call: cache-hit prompt tokens at the cache-hit rate, the
 * rest of the prompt at the uncached rate, completion at the output rate. Default
 * rates are conservative (DeepSeek PEAK, OpenAI cache-write), so the budget guard
 * never under-counts; an unknown cache count (0) prices the whole prompt as a miss.
 */
export function estimateCostWithPricing(tokens: LlmTokens, pricing: LlmPricing): number {
  const cached = Math.min(Math.max(tokens.cached ?? 0, 0), tokens.prompt);
  return (
    (tokens.prompt - cached) * pricing.inputPerMillionUsd
    + cached * pricing.cachedInputPerMillionUsd
    + tokens.completion * pricing.outputPerMillionUsd
  ) / 1_000_000;
}

export function estimateLlmCost(tokens: LlmTokens, alias: LlmModelAlias): number {
  return estimateCostWithPricing(tokens, getLlmModelSpec(alias).pricing);
}
